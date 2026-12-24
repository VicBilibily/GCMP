/*---------------------------------------------------------------------------------------------
 *  Config Set Manager - 用量/余量调度
 *  从 index.ts 抽出：Config Usage 的排队/超时/序号管理，以及 CLI 余量刷新。
 *  通过 PanelContext 与 Panel 解耦；自身维护所有 requestSeq 与 timeout 状态。
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { ConfigSetStore } from '../../utils/config/configSetStore';
import { listSlots } from '../../utils/config/configSetCommands';
import { getKeyDisplayName } from '../../sync/gistSyncService';
import { t } from '../../utils/runtime/l10n';
import { buildCodexUsageSummary, buildCodexUsageTable, queryCodexUsage } from '../../quota/codexQuota';
import { formatChatGPTPlanType } from '../../quota/parsers/chatgptPlanType';
import { buildGrokUsageSummary, buildGrokUsageTable, queryGrokUsage } from '../../quota/grokQuota';
import {
    queryProviderQuota,
    isQuotaSupportedSlot,
    resolveQuotaSite,
    formatQuotaLastUpdated
} from '../../quota/providerQuota';
import type { PanelContext, ConfigUsageState } from './types';
import type { QuotaQueryResult } from '../../quota/types';
import { BalanceQueryManager } from '../../quota/compatible/balanceQueryManager';

/** 支持余量查询的 CLI 提供商（首屏占位 + 后台查询） */
const CLI_USAGE_PROVIDERS = new Set(['codex', 'grok']);

/** 火山方舟配额用独立的 Access Key 凭据（VolcengineQuotaCredentialManager），不要求配置 API Key */
const VOLCENGINE_QUOTA_SLOTS = new Set(['volcengine', 'volcengine-agent']);

/** 单次配额查询超时：前端提示与队列解除共用（挂起的请求会被跳过，不阻塞后续排队项） */
const QUOTA_QUERY_TIMEOUT_MS = 15000;
const KEY_READ_TIMEOUT = Symbol('keyReadTimeout');

/** 单个配置用量查询请求（排队调度用） */
interface UsageRequest {
    slot: string;
    id: string;
    apiKey: string;
    site: string | undefined;
    requestSeq: number;
}

type PreparedUsageRequest = UsageRequest | (Pick<UsageRequest, 'slot' | 'id' | 'requestSeq'> & { error: string });

/**
 * 用量/余量调度宿主
 * 负责：refreshCliUsage / handleLoadProviderUsage / handleRefreshConfigUsage，
 * 以及内部的超时、序号、状态构建等所有调度辅助。
 */
export class UsageHost {
    private providerUsageLoadSeq = 0;
    private configUsageTimeouts = new Map<string, () => void>();
    private configUsageRequestSeq = new Map<string, number>();

    constructor(private readonly ctx: PanelContext) {}

    /** 面板销毁时调用：作废所有未完成的请求与超时 */
    dispose(): void {
        this.providerUsageLoadSeq += 1;
        for (const cancel of this.configUsageTimeouts.values()) {
            cancel();
        }
        this.configUsageTimeouts.clear();
        this.configUsageRequestSeq.clear();
    }

    // ============= CLI 余量 =============

    async refreshCliUsage(provider: string): Promise<void> {
        if (!CLI_USAGE_PROVIDERS.has(provider)) {
            return;
        }
        this.ctx.post({ command: 'cliUsage', provider, usage: { loading: true } });
        try {
            if (provider === 'codex') {
                await this.refreshCodexUsage(provider);
            } else if (provider === 'grok') {
                await this.refreshGrokUsage(provider);
            }
        } catch (error) {
            if (!this.ctx.isAlive()) {
                return;
            }
            const errorMessage = error instanceof Error ? error.message : String(error);
            this.ctx.post({ command: 'cliUsage', provider, usage: { loading: false, error: errorMessage } });
        }
    }

    private async refreshCodexUsage(provider: string): Promise<void> {
        const result = await queryCodexUsage();
        if (!this.ctx.isAlive()) {
            return;
        }
        if (!result.success || !result.data) {
            this.ctx.post({
                command: 'cliUsage',
                provider,
                usage: { loading: false, error: result.error }
            });
            return;
        }
        const data = result.data;
        const table = buildCodexUsageTable(data);
        this.ctx.post({
            command: 'cliUsage',
            provider,
            usage: {
                loading: false,
                planType: formatChatGPTPlanType(data.planType),
                email: data.email,
                summary: buildCodexUsageSummary(data),
                table: { columns: table.columns, rows: table.rows },
                lastUpdated: data.lastUpdated
            }
        });
    }

    private async refreshGrokUsage(provider: string): Promise<void> {
        const lastUpdated = new Date().toLocaleString(
            vscode.env.language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US'
        );
        const result = await queryGrokUsage(lastUpdated);
        if (!this.ctx.isAlive()) {
            return;
        }
        if (!result.success || !result.data) {
            this.ctx.post({
                command: 'cliUsage',
                provider,
                usage: { loading: false, error: result.error }
            });
            return;
        }
        const data = result.data;
        const table = buildGrokUsageTable(data);
        this.ctx.post({
            command: 'cliUsage',
            provider,
            usage: {
                loading: false,
                planType: data.usage.subscriptionTier,
                summary: buildGrokUsageSummary(data),
                table: { columns: table.columns, rows: table.rows },
                lastUpdated: data.lastUpdated
            }
        });
    }

    // ============= Provider 用量（per-slot） =============

    async handleLoadProviderUsage(provider: string, isCustom: boolean): Promise<void> {
        const providerUsageLoadSeq = ++this.providerUsageLoadSeq;
        const slotInfos =
            isCustom ?
                [{ slot: provider, displayName: getKeyDisplayName(`${provider}.apiKey`), isMain: true }]
            :   listSlots(provider);

        const reads = slotInfos.flatMap(({ slot }) => {
            if (!isQuotaSupportedSlot(slot)) {
                return [];
            }
            const activeId = ConfigSetStore.getActiveId(slot);
            return ConfigSetStore.list(slot).map(async item => ({
                active: item.id === activeId,
                request: await this.prepareUsageRequest(slot, item.id, item.site)
            }));
        });
        const priorityRequests: UsageRequest[] = [];
        const normalRequests: UsageRequest[] = [];
        let queries = Promise.resolve();
        const enqueue = (rows: { active: boolean; request: PreparedUsageRequest }[]) => {
            const states: ConfigUsageState[] = [];
            for (const { active, request } of rows) {
                const { slot, id, requestSeq } = request;
                if (!this.isCurrentUsageRequest(this.getConfigUsageKey(slot, id), requestSeq, providerUsageLoadSeq)) {
                    continue;
                }
                if ('error' in request) {
                    states.push(this.createConfigUsageState(slot, id, { error: request.error, loading: false }));
                    continue;
                }
                states.push(this.createConfigUsageState(slot, id, { loading: false, queued: true }));
                (active ? priorityRequests : normalRequests).push(request);
                queries = queries.then(() => {
                    const next = priorityRequests.shift() ?? normalRequests.shift();
                    if (next) {
                        return this.runQueuedConfigUsage(next, providerUsageLoadSeq);
                    }
                });
            }
            this.postConfigUsages(states);
        };

        if (provider === 'stepfun' && !isCustom) {
            // 密钥分别就绪即可入队；网络查询仍逐卡串行，并优先选择已就绪的激活卡片。
            await Promise.all(reads.map(async read => enqueue([await read])));
        } else {
            enqueue(await Promise.all(reads));
        }
    }

    async handleRefreshConfigUsage(slot: string, id: string): Promise<void> {
        if (!isQuotaSupportedSlot(slot)) {
            return;
        }

        const item = ConfigSetStore.list(slot).find(entry => entry.id === id);
        if (!item) {
            return;
        }

        const request = await this.prepareUsageRequest(slot, id, item.site);
        if (!this.isCurrentUsageRequest(this.getConfigUsageKey(slot, id), request.requestSeq)) {
            return;
        }
        if ('error' in request) {
            this.postConfigUsages([this.createConfigUsageState(slot, id, { error: request.error, loading: false })]);
            return;
        }

        this.scheduleConfigUsageTimeout(slot, id, request.requestSeq);
        this.postConfigUsages([this.createConfigUsageState(slot, id, { loading: true })]);
        void this.queryAndPostConfigUsage(slot, id, request.apiKey, request.site, request.requestSeq);
    }

    // ============= 内部辅助 =============

    private getConfigUsageKey(slot: string, id: string): string {
        return `${slot}:${id}`;
    }

    private postConfigUsages(configUsages: ConfigUsageState[]): void {
        if (configUsages.length === 0) {
            return;
        }
        this.ctx.post({ command: 'configUsages', configUsages });
    }

    private createConfigUsageState(
        slot: string,
        id: string,
        options?: Omit<ConfigUsageState, 'slot' | 'id' | 'supported'>
    ): ConfigUsageState {
        return {
            slot,
            id,
            supported: true,
            metricType: options?.metricType,
            queued: options?.queued,
            loading: options?.loading ?? false,
            summary: options?.summary,
            tables: options?.tables,
            usageEntries: options?.usageEntries,
            details: options?.details,
            error: options?.error,
            lastUpdated: options?.lastUpdated
        };
    }

    private async prepareUsageRequest(slot: string, id: string, site?: string): Promise<PreparedUsageRequest> {
        // 以刷新发起顺序为准，不以 SecretStorage 返回的顺序为准。
        const key = this.getConfigUsageKey(slot, id);
        const requestSeq = (this.configUsageRequestSeq.get(key) ?? 0) + 1;
        this.configUsageRequestSeq.set(key, requestSeq);
        this.clearConfigUsageTimeout(key);
        const identity = { slot, id, requestSeq };
        let apiKey: string | undefined;
        try {
            const read = ConfigSetStore.getApiKey(slot, id);
            const value = slot === 'stepfun' ? await this.readKeyWithTimeout(read, key, requestSeq) : await read;
            if (value === KEY_READ_TIMEOUT) {
                return {
                    ...identity,
                    error: t(
                        'Reading the saved API key timed out. Please refresh and retry.',
                        '读取已保存的 API Key 超时，请刷新重试。'
                    )
                };
            }
            apiKey = value;
        } catch {
            return { ...identity, error: t('Unable to read the saved API key.', '无法读取已保存的 API Key。') };
        }
        if (!apiKey && !VOLCENGINE_QUOTA_SLOTS.has(slot) && BalanceQueryManager.requiresApiKey(slot)) {
            return {
                ...identity,
                error: t('This configuration does not have a saved API key.', '该配置当前没有可用的已保存 API Key。')
            };
        }
        return { ...identity, apiKey: apiKey ?? '', site: resolveQuotaSite(slot, site) };
    }

    private isCurrentUsageRequest(key: string, requestSeq: number, providerUsageLoadSeq?: number): boolean {
        return (
            this.ctx.isAlive() &&
            this.configUsageRequestSeq.get(key) === requestSeq &&
            (providerUsageLoadSeq === undefined || this.providerUsageLoadSeq === providerUsageLoadSeq)
        );
    }

    private async readKeyWithTimeout(
        read: Promise<string | undefined>,
        key: string,
        requestSeq: number
    ): Promise<string | undefined | typeof KEY_READ_TIMEOUT> {
        const timeout = new Promise<typeof KEY_READ_TIMEOUT>(resolve => {
            const expire = () => resolve(KEY_READ_TIMEOUT);
            const timer = setTimeout(expire, QUOTA_QUERY_TIMEOUT_MS);
            this.configUsageTimeouts.set(key, () => {
                clearTimeout(timer);
                expire();
            });
        });
        try {
            return await Promise.race([read, timeout]);
        } finally {
            if (this.configUsageRequestSeq.get(key) === requestSeq) {
                this.clearConfigUsageTimeout(key);
            }
        }
    }

    private clearConfigUsageTimeout(configUsageKey: string): void {
        this.configUsageTimeouts.get(configUsageKey)?.();
        this.configUsageTimeouts.delete(configUsageKey);
    }

    private scheduleConfigUsageTimeout(
        slot: string,
        id: string,
        requestSeq: number,
        providerUsageLoadSeq?: number
    ): void {
        const configUsageKey = this.getConfigUsageKey(slot, id);
        this.clearConfigUsageTimeout(configUsageKey);
        const timer = setTimeout(() => {
            this.configUsageTimeouts.delete(configUsageKey);
            if (!this.isCurrentUsageRequest(configUsageKey, requestSeq, providerUsageLoadSeq)) {
                return;
            }
            this.postConfigUsages([
                this.createConfigUsageState(slot, id, {
                    loading: false,
                    error: t('Query timed out. Please refresh and retry.', '查询超时，请手动刷新重试。')
                })
            ]);
        }, QUOTA_QUERY_TIMEOUT_MS);
        this.configUsageTimeouts.set(configUsageKey, () => clearTimeout(timer));
    }

    /**
     * 配额查询带超时保护：网络挂起时在超时后返回 undefined，解除顺序队列阻塞。
     * 超时提示由 scheduleConfigUsageTimeout 负责，这里不重复下发消息。
     */
    private async runQuotaQueryWithTimeout(
        slot: string,
        apiKey: string,
        site: string | undefined
    ): Promise<QuotaQueryResult | undefined> {
        let timeoutId: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<undefined>(resolve => {
            timeoutId = setTimeout(resolve, QUOTA_QUERY_TIMEOUT_MS, undefined);
        });
        try {
            return await Promise.race([
                queryProviderQuota(slot, apiKey, site, formatQuotaLastUpdated(new Date())),
                timeout
            ]);
        } finally {
            clearTimeout(timeoutId);
        }
    }

    private async queryAndPostConfigUsage(
        slot: string,
        id: string,
        apiKey: string,
        site: string | undefined,
        requestSeq: number,
        providerUsageLoadSeq?: number
    ): Promise<void> {
        const configUsageKey = this.getConfigUsageKey(slot, id);
        try {
            const result = await this.runQuotaQueryWithTimeout(slot, apiKey, site);
            if (!result) {
                // 查询挂起超时：超时提示已由 timer 下发，这里仅解除队列阻塞
                return;
            }
            if (!this.isCurrentUsageRequest(configUsageKey, requestSeq, providerUsageLoadSeq)) {
                return;
            }
            this.clearConfigUsageTimeout(configUsageKey);
            this.postConfigUsages([
                this.createConfigUsageState(slot, id, {
                    loading: false,
                    queued: false,
                    metricType: result.metricType,
                    summary: result.summary,
                    tables: result.tables,
                    usageEntries: result.quotaEntries,
                    details: result.details,
                    lastUpdated: result.lastUpdated
                })
            ]);
        } catch (error) {
            if (!this.isCurrentUsageRequest(configUsageKey, requestSeq, providerUsageLoadSeq)) {
                return;
            }
            this.clearConfigUsageTimeout(configUsageKey);
            const errorMessage = error instanceof Error ? error.message : String(error);
            this.postConfigUsages([
                this.createConfigUsageState(slot, id, {
                    loading: false,
                    queued: false,
                    error: errorMessage
                })
            ]);
        }
    }

    private async runQueuedConfigUsage(request: UsageRequest, providerUsageLoadSeq: number): Promise<void> {
        const { slot, id, requestSeq, apiKey, site } = request;
        if (!this.isCurrentUsageRequest(this.getConfigUsageKey(slot, id), requestSeq, providerUsageLoadSeq)) {
            return;
        }
        this.scheduleConfigUsageTimeout(slot, id, requestSeq, providerUsageLoadSeq);
        this.postConfigUsages([this.createConfigUsageState(slot, id, { loading: true, queued: false })]);
        await this.queryAndPostConfigUsage(slot, id, apiKey, site, requestSeq, providerUsageLoadSeq);
    }
}

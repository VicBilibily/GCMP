/*---------------------------------------------------------------------------------------------
 *  Config Set Manager - 状态构建与下发
 *  从 index.ts 抽出：构建提供商选项 / 各槽位状态 / CLI 提供商状态刷新。
 *  通过 PanelContext 与 Panel 解耦；自身维护 CLI 刷新序号防止过期回写。
 *--------------------------------------------------------------------------------------------*/

import {
    getSiteOptions,
    getVariantSlots,
    listEligibleProviders,
    listSlots,
    readCurrentSite,
    siteLabel
} from '../../utils/config/configSetCommands';
import { ApiKeyManager } from '../../utils/config/apiKeyManager';
import { ConfigSetItem, ConfigSetStore } from '../../utils/config/configSetStore';
import { getBalanceWeight } from '../../utils/config/balanceWeight';
import { ApiKeyFailoverManager } from '../../utils/config/failover/apiKeyFailoverManager';
import { getKeyDisplayName } from '../../sync/gistSyncService';
import { CompatibleModelManager } from '../../utils/config/compatibleModelManager';
import { Logger } from '../../utils/runtime/logger';
import { isQuotaSupportedSlot, getQuotaMetricDisplayType } from '../../quota/providerQuota';
import { buildCliProviders as buildCliProvidersFromCliHost } from './cliHost';
import type { PanelContext, ProviderOption, ProviderState, SlotInfo, SlotState } from './types';

async function findActiveConfig(
    slot: SlotInfo,
    items: ConfigSetItem[],
    currentSite: string | undefined,
    read: (value: Promise<string | undefined>) => Promise<string | undefined> = value => value,
    onPreferredMatch?: (id: string) => void
): Promise<string | undefined> {
    const preferred = ConfigSetStore.getActiveId(slot.slot);
    const current = read(ApiKeyManager.getApiKey(slot.slot));
    const [, matches] = await Promise.all([
        current,
        Promise.all(
            items.map(async item => {
                const [runtimeKey, savedKey] = await Promise.all([
                    current,
                    read(ConfigSetStore.getApiKey(slot.slot, item.id))
                ]);
                const matches =
                    !!runtimeKey &&
                    savedKey === runtimeKey &&
                    (!slot.siteProvider || (item.site ?? currentSite) === currentSite);
                if (matches && item.id === preferred) {
                    onPreferredMatch?.(item.id);
                }
                return matches ? item.id : undefined;
            })
        )
    ]);
    return matches.find(id => id !== undefined && id === preferred) ?? matches.find(id => id !== undefined);
}

/** 全部受管槽位（内置主/变体 + 自定义 provider，不含 CLI 认证槽位），顺序即面板管理的默认排序 */
export function collectManagedSlots(): Array<{ slot: string; displayName: string }> {
    const managed: Array<{ slot: string; displayName: string }> = [];
    for (const p of listEligibleProviders()) {
        for (const s of listSlots(p.provider)) {
            managed.push({ slot: s.slot, displayName: s.displayName });
        }
    }
    for (const provider of CompatibleModelManager.getCustomProviderIds()) {
        managed.push({ slot: provider, displayName: getKeyDisplayName(`${provider}.apiKey`) });
    }
    return managed;
}

/**
 * 状态构建与下发宿主
 * 负责：buildProviderOptions / buildStates / sendStates / refreshCliProviders。
 */
export class StateHost {
    private cliProvidersRequestSeq = 0;
    private statesRevision = 0;
    private stopInitialKeyCheck?: () => void;

    constructor(private readonly ctx: PanelContext) {}

    /** 使后续 refreshCliProviders 的过期回写失效（面板销毁时调用） */
    dispose(): void {
        this.cliProvidersRequestSeq += 1;
        this.statesRevision++;
        this.stopInitialKeyCheck?.();
    }

    buildProviderOptions(): ProviderOption[] {
        const builtin = listEligibleProviders().map(p => {
            const sites = getSiteOptions(p.provider);
            return {
                provider: p.provider,
                displayName: p.displayName,
                apiKeyTemplate: p.apiKeyTemplate,
                hasSite: !!sites,
                sites: sites ?? undefined,
                variantSlots: getVariantSlots(p.provider)
            };
        });

        const custom = CompatibleModelManager.getCustomProviderIds().map(provider => ({
            provider,
            displayName: getKeyDisplayName(`${provider}.apiKey`),
            apiKeyTemplate: 'sk-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
            hasSite: false,
            sites: undefined,
            variantSlots: []
        }));

        return [...builtin, ...custom];
    }

    async buildStates(afterInit?: (check: () => Promise<void>) => void): Promise<ProviderState[]> {
        const revision = ++this.statesRevision;
        this.stopInitialKeyCheck?.();
        const builtinProviders = listEligibleProviders().map(p => ({
            provider: p.provider,
            displayName: p.displayName,
            custom: false
        }));
        const customProviders = CompatibleModelManager.getCustomProviderIds().map(provider => ({
            provider,
            displayName: getKeyDisplayName(`${provider}.apiKey`),
            custom: true
        }));
        const states: ProviderState[] = [];
        for (const p of [...builtinProviders, ...customProviders]) {
            const slots =
                p.custom ? [{ slot: p.provider, displayName: p.displayName, isMain: true }] : listSlots(p.provider);
            const slotStates: SlotState[] = [];
            const providerCurrentSite = p.custom ? undefined : readCurrentSite(p.provider);
            for (const slotInfo of slots) {
                const currentSite = !p.custom && slotInfo.siteProvider ? providerCurrentSite : undefined;
                await ConfigSetStore.ensureMigrated(slotInfo.slot, currentSite);
                await ConfigSetStore.backfillMissingSite(slotInfo.slot, currentSite);
                const items = ConfigSetStore.list(slotInfo.slot);
                const deferActivation = !!afterInit && !p.custom && slotInfo.slot === 'stepfun' && items.length > 0;
                let effectiveActiveId: string | undefined;
                if (deferActivation) {
                    afterInit(() => this.confirmInitialActivation(slotInfo, items, currentSite, revision));
                } else {
                    effectiveActiveId = await findActiveConfig(slotInfo, items, currentSite);
                    await ApiKeyFailoverManager.disableIfUnavailable(slotInfo.slot);
                }
                const hasUsage = isQuotaSupportedSlot(slotInfo.slot);
                slotStates.push({
                    slot: slotInfo.slot,
                    displayName: slotInfo.displayName,
                    isMain: slotInfo.isMain,
                    hasSite: !p.custom && !!slotInfo.siteProvider,
                    switchMode: ConfigSetStore.getSwitchMode(slotInfo.slot),
                    hasUsage,
                    activationStatus: deferActivation ? 'checking' : undefined,
                    usageMetricType: hasUsage ? getQuotaMetricDisplayType(slotInfo.slot) : undefined,
                    currentSiteLabel:
                        !p.custom && slotInfo.siteProvider ? siteLabel(slotInfo.siteProvider, currentSite) : undefined,
                    rows: items.map(item => ({
                        id: item.id,
                        label: item.label,
                        site: item.site,
                        note: item.note,
                        balanceWeight: item.balanceWeight === undefined ? undefined : getBalanceWeight(item),
                        siteLabel:
                            !p.custom && slotInfo.siteProvider ?
                                siteLabel(slotInfo.siteProvider, item.site ?? currentSite)
                            :   undefined,
                        isActive: item.id === effectiveActiveId
                    }))
                });
            }
            states.push({
                provider: p.provider,
                displayName: p.displayName,
                isCustom: p.custom,
                slots: slotStates
            });
        }
        return states;
    }

    private async confirmInitialActivation(
        slot: SlotInfo,
        items: ConfigSetItem[],
        currentSite: string | undefined,
        revision: number
    ): Promise<void> {
        const isCurrent = () => this.ctx.isAlive() && revision === this.statesRevision;
        if (!isCurrent()) {
            return;
        }
        let complete = true;
        let stop!: () => void;
        const cutoff = new Promise<undefined>(resolve => {
            stop = () => {
                complete = false;
                resolve(undefined);
            };
        });
        const timer = setTimeout(stop, 15_000);
        this.stopInitialKeyCheck = stop;
        const read = (key: Promise<string | undefined>) =>
            Promise.race([
                cutoff,
                key.catch(() => {
                    complete = false;
                    return undefined;
                })
            ]);
        let published = false;
        const publish = (activeId?: string) => {
            if (!isCurrent()) {
                return;
            }
            this.ctx.post({
                command: 'slotActivation',
                slot: slot.slot,
                activeId,
                unknown: activeId === undefined && !complete,
                switchMode: ConfigSetStore.getSwitchMode(slot.slot)
            });
            published = true;
        };
        try {
            const activeId = await findActiveConfig(slot, items, currentSite, read, publish);
            if (!published) {
                publish(activeId);
            }
            // 不用缺失的读取结果判定自动切换不可用。
            if (complete && isCurrent() && (await ApiKeyFailoverManager.disableIfUnavailable(slot.slot))) {
                publish(activeId);
            }
        } catch (error) {
            complete = false;
            Logger.warn('[ConfigSetManager] Failed to confirm initial StepFun activation:', error);
            if (!published) {
                publish();
            }
        } finally {
            clearTimeout(timer);
            if (this.stopInitialKeyCheck === stop) {
                this.stopInitialKeyCheck = undefined;
            }
        }
    }

    async sendStates(): Promise<void> {
        const states = await this.buildStates();
        this.ctx.post({ command: 'states', states });
    }

    async refreshCliProviders(): Promise<void> {
        const requestSeq = ++this.cliProvidersRequestSeq;
        try {
            const cliProviders = await buildCliProvidersFromCliHost();
            if (!this.ctx.isAlive() || requestSeq !== this.cliProvidersRequestSeq) {
                return;
            }
            this.ctx.post({ command: 'cliProviders', cliProviders });
        } catch (error) {
            Logger.error('[ConfigSetManager] refresh CLI providers failed:', error);
        }
    }

    isCustomCompatibleProvider(provider: string): boolean {
        return CompatibleModelManager.getCustomProviderIds().includes(provider);
    }
}

/*---------------------------------------------------------------------------------------------
 *  Volcengine 火山方舟 Agent Plan 套餐用量与账户余额状态栏
 *  配额凭据是独立的 IAM Access Key（VolcengineQuotaCredentialManager 的 SecretStorage），
 *  不是 provider 的推理 API Key，因此覆盖 ProviderStatusBarItem 的 API Key 检查与查询流程。
 *---------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { t } from '../utils/runtime/l10n';
import { StatusLogger } from '../utils/runtime/statusLogger';
import { ProviderQuotaStatusBar } from './providerQuotaStatusBar';
import type { ProviderApiQueryResult } from './providerStatusBarItem';
import { volcengineStatusAdapter, type VolcengineStatusData } from '../quota/statusAdapters/volcengine';
import { VolcengineQuotaCredentialManager } from '../utils/config/volcengineQuotaCredential';
import { cacheAccountRequestBalance } from '../quota/requestBalance';

export class VolcengineQuotaStatusBar extends ProviderQuotaStatusBar<VolcengineStatusData> {
    constructor() {
        super({
            config: {
                id: 'gcmp.statusBar.volcengine',
                name: 'GCMP: Volcengine Agent Plan Usage',
                alignment: vscode.StatusBarAlignment.Right,
                priority: 87,
                refreshCommand: 'gcmp.volcengine.refreshUsage',
                apiKeyProvider: 'volcengine',
                keyDisplayName: 'Volcengine',
                cacheKeyPrefix: 'volcengine',
                logPrefix: 'Volcengine Status Bar',
                icon: '$(cloud)'
            },
            adapter: volcengineStatusAdapter,
            compactTooltip: true,
            title: () => t('Volcengine Agent Plan Usage', '火山方舟 Agent Plan 使用情况'),
            titleOf: data => (data.plan?.planType ? `Volcengine Agent Plan · ${data.plan.planType}` : undefined),
            lastUpdatedOf: data => data.lastUpdated
        });
    }

    protected override async shouldShowStatusBar(): Promise<boolean> {
        return await VolcengineQuotaCredentialManager.hasCredential();
    }

    /**
     * 配额凭据（AK/SK）与 provider 的推理 API Key 分开存放，不走 ApiKeyManager 的拿 Key 流程。
     * 查询期间凭据被改/删时按旧结果作废处理。
     */
    protected override async performApiQuery(): Promise<ProviderApiQueryResult<VolcengineStatusData>> {
        const generation = this.queryGeneration;
        const credential = await VolcengineQuotaCredentialManager.getCredential();
        if (!credential) {
            return {
                success: false,
                error: t(
                    'Volcengine quota Access Key is not configured. Run "GCMP: Set Volcengine Quota Access Key" to configure it.',
                    '未配置火山方舟配额的 Access Key，请运行「GCMP: 设置火山方舟配额 Access Key」'
                )
            };
        }

        try {
            const data = await this.adapter.query('');
            const queriedAt = Date.now();
            if (generation !== this.queryGeneration) {
                return { success: false };
            }
            const current = await VolcengineQuotaCredentialManager.getCredential();
            if (
                !current ||
                current.accessKeyId !== credential.accessKeyId ||
                current.secretAccessKey !== credential.secretAccessKey
            ) {
                this.onApiKeyChangeDetected();
                return { success: false };
            }
            const identity = VolcengineQuotaCredentialManager.credentialIdentity(credential);
            cacheAccountRequestBalance(
                'volcengine',
                volcengineStatusAdapter.requestBalance?.(data) ?? [],
                queriedAt,
                volcengineStatusAdapter.requestStatus?.(data)
            );
            return {
                success: true,
                data,
                keyHash: identity.slice(0, 16),
                requestBalanceKeyHash: undefined,
                queriedAt
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : t('Unknown error', '未知错误');
            StatusLogger.error(`[${this.config.logPrefix}] Query exception: ${message}`);
            return { success: false, error: t('Query failed: {0}', '查询失败: {0}', message) };
        }
    }
}

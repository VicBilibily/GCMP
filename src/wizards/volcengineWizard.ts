/*---------------------------------------------------------------------------------------------
 *  Volcengine (火山方舟) 配置向导
 *  提供交互式向导来配置 Coding Plan 密钥和 Agent Plan 专用密钥
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { Logger } from '../utils/runtime/logger';
import { t } from '../utils/runtime/l10n';
import { BaseWizard } from './baseWizard';
import { VolcengineQuotaCredentialManager } from '../utils/config/volcengineQuotaCredential';

export class VolcengineWizard extends BaseWizard {
    private static readonly PROVIDER_KEY = 'volcengine';
    private static readonly AGENT_PLAN_KEY = 'volcengine-agent';

    /**
     * 启动火山方舟配置向导
     */
    static async startWizard(displayName: string, apiKeyTemplate: string, tokenKeyTemplate?: string): Promise<void> {
        try {
            const choice = await vscode.window.showQuickPick(
                [
                    {
                        label: t('$(key) Set Coding Plan API key', '$(key) 设置 Coding Plan API 密钥'),
                        detail: t(
                            'Used for {0} Coding Plan models or pay-as-you-go models',
                            '用于 {0} Coding Plan 模型 或 按量计费 模型',
                            displayName
                        ),
                        value: 'coding'
                    },
                    {
                        label: t('$(key) Set Agent Plan API key', '$(key) 设置 Agent Plan 专用密钥'),
                        detail: t(
                            'Used for {0} Agent Plan models (dedicated API key)',
                            '用于 {0} Agent Plan 模型（专属API Key）',
                            displayName
                        ),
                        value: 'agentPlan'
                    },
                    {
                        label: t('$(check-all) Configure all items', '$(check-all) 依次配置全部项目'),
                        detail: t(
                            'Configure the Coding Plan key and Agent Plan key in order',
                            '按顺序配置 Coding Plan 密钥与 Agent Plan 专用密钥'
                        ),
                        value: 'all'
                    }
                ],
                {
                    title: t('{0} key configuration', '{0} 密钥配置', displayName),
                    placeHolder: t('Select what to configure', '请选择要配置的项目')
                }
            );

            if (!choice) {
                Logger.debug('User cancelled Volcengine config wizard');
                return;
            }

            if (choice.value === 'coding' || choice.value === 'all') {
                await this.setCodingPlanApiKey(displayName, apiKeyTemplate);
            }

            if (choice.value === 'agentPlan' || choice.value === 'all') {
                await this.setAgentPlanApiKey(displayName, tokenKeyTemplate || apiKeyTemplate);
            }
        } catch (error) {
            Logger.error(
                `Volcengine config wizard failed: ${error instanceof Error ? error.message : t('Unknown error', '未知错误')}`
            );
        }
    }

    /**
     * 设置 Coding Plan API 密钥
     */
    static async setCodingPlanApiKey(displayName: string, apiKeyTemplate: string): Promise<void> {
        await this.promptForApiKey({
            providerKey: this.PROVIDER_KEY,
            prompt: t(
                'Enter the Coding Plan API key for {0} (leave empty to clear)',
                '请输入 {0} 的 Coding Plan API Key（留空可清除）',
                displayName
            ),
            title: t('Set {0} Coding Plan API key', '设置 {0} Coding Plan API Key', displayName),
            placeHolder: apiKeyTemplate,
            successMessage: t('{0} Coding Plan API key set', '{0} Coding Plan API Key 已设置', displayName),
            clearMessage: t('{0} Coding Plan API key cleared', '{0} Coding Plan API Key 已清除', displayName),
            loggerName: displayName
        });
    }

    /**
     * 设置 Agent Plan 专用密钥
     */
    static async setAgentPlanApiKey(displayName: string, apiKeyTemplate: string): Promise<void> {
        await this.promptForApiKey({
            providerKey: this.AGENT_PLAN_KEY,
            prompt: t(
                'Enter the Agent Plan API key for {0} (leave empty to clear)',
                '请输入 {0} 的 Agent Plan 专用 API Key（留空可清除）',
                displayName
            ),
            title: t('Set {0} Agent Plan API key', '设置 {0} Agent Plan 专用 API Key', displayName),
            placeHolder: apiKeyTemplate,
            successMessage: t('{0} Agent Plan API key set', '{0} Agent Plan 专用 API Key 已设置', displayName),
            clearMessage: t('{0} Agent Plan API key cleared', '{0} Agent Plan 专用 API Key 已清除', displayName),
            loggerName: displayName
        });
    }

    /**
     * 设置火山方舟配额查询的 Access Key（IAM 访问密钥）。
     * 仅用于 GetPersonalPlan / GetAFPUsage / QueryBalanceAcct 的 V4 签名请求，与推理 API Key 分开存储。
     * 需要 IAM 用户具备 ArkReadOnlyAccess 与 BillingCenterReadOnlyAccess（或只读权限）。
     */
    static async setQuotaAccessKey(): Promise<void> {
        const accessKeyId = await vscode.window.showInputBox({
            title: t('Set Volcengine Quota Access Key', '设置火山方舟配额 Access Key'),
            prompt: t(
                'Enter the Access Key ID for Volcengine quota queries (leave empty to clear). It needs read-only Ark and Billing permissions; it is not the inference API key.',
                '请输入火山方舟配额查询的 Access Key ID（留空可清除）。需要 IAM 用户具备 Ark 与费用中心只读权限，它不是推理用的 API Key。'
            ),
            ignoreFocusOut: true
        });
        if (accessKeyId === undefined) {
            return;
        }
        if (accessKeyId.trim() === '') {
            await VolcengineQuotaCredentialManager.clearCredential();
            vscode.window.showInformationMessage(
                t('Volcengine quota Access Key cleared', '火山方舟配额 Access Key 已清除')
            );
            return;
        }
        const secretAccessKey = await vscode.window.showInputBox({
            title: t('Set Volcengine Quota Access Key', '设置火山方舟配额 Access Key'),
            prompt: t('Enter the Secret Access Key for Volcengine quota queries', '请输入火山方舟配额查询的 Secret Access Key'),
            password: true,
            ignoreFocusOut: true
        });
        if (secretAccessKey === undefined) {
            return;
        }
        if (secretAccessKey.trim() === '') {
            vscode.window.showWarningMessage(
                t('The Secret Access Key cannot be empty.', 'Secret Access Key 不能为空。')
            );
            return;
        }
        try {
            await VolcengineQuotaCredentialManager.setCredential(accessKeyId.trim(), secretAccessKey.trim());
            vscode.window.showInformationMessage(
                t('Volcengine quota Access Key saved', '火山方舟配额 Access Key 已保存')
            );
        } catch (error) {
            Logger.error(
                `Volcengine quota Access Key save failed: ${error instanceof Error ? error.message : 'Unknown error'}`
            );
            vscode.window.showErrorMessage(
                t(
                    'Failed to save Volcengine quota Access Key: {0}',
                    '保存火山方舟配额 Access Key 失败: {0}',
                    error instanceof Error ? error.message : 'Unknown error'
                )
            );
        }
    }
}

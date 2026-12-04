/*---------------------------------------------------------------------------------------------
 *  MiniMax 专用 Provider
 *  为 MiniMax 提供商提供多密钥管理和专属配置向导功能
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import {
    CancellationToken,
    LanguageModelChatInformation,
    LanguageModelChatMessage,
    LanguageModelChatProvider,
    PrepareLanguageModelChatModelOptions,
    ProvideLanguageModelChatResponseOptions,
    Progress
} from 'vscode';
import { configProviders } from './config';
import { GenericModelProvider } from './genericModelProvider';
import { ProviderConfig, ModelConfig } from '../types/sharedTypes';
import { Logger } from '../utils/runtime/logger';
import { ApiKeyManager } from '../utils/config/apiKeyManager';
import { ConfigManager } from '../utils/config/configManager';
import { isCancellationError } from '../utils/text/cancellationError';
import { MiniMaxWizard } from '../wizards/minimaxWizard';

/**
 * MiniMax 专用模型提供商类
 * 继承 GenericModelProvider，添加多密钥管理和配置向导功能
 */
export class MiniMaxProvider extends GenericModelProvider implements LanguageModelChatProvider {
    constructor(context: vscode.ExtensionContext, providerKey: string, providerConfig: ProviderConfig) {
        super(context, providerKey, providerConfig);
    }

    // 旧远端清单整条覆盖同 ID 的内置模型，补齐思考参数的默认配置。
    protected override applyProviderConfigOverrides(config: ProviderConfig): ProviderConfig {
        const models = config.models.map(model => {
            const builtin = configProviders.minimax.models.find(item => item.id === model.id);
            if (
                model.sdkMode !== 'anthropic' ||
                builtin?.extraBody?.thinking !== null ||
                (model.model || model.id) !== (builtin.model || builtin.id)
            ) {
                return model;
            }
            return {
                ...model,
                thinkingFormat: model.thinkingFormat ?? builtin.thinkingFormat,
                extraBody: { thinking: null, ...model.extraBody }
            };
        });
        return super.applyProviderConfigOverrides({ ...config, models });
    }

    /**
     * 静态工厂方法 - 创建并激活 MiniMax 提供商
     */
    static createAndActivate(
        context: vscode.ExtensionContext,
        providerKey: string,
        providerConfig: ProviderConfig
    ): { provider: MiniMaxProvider; disposables: vscode.Disposable[] } {
        Logger.trace(`${providerConfig.displayName} dedicated model extension activated`);
        // 创建提供商实例
        const provider = new MiniMaxProvider(context, providerKey, providerConfig);
        // 注册语言模型聊天提供商
        const providerDisposable = vscode.lm.registerLanguageModelChatProvider(`gcmp.${providerKey}`, provider);

        // Provider 注册后再迁移旧 Key；迁移成功时刷新模型列表，避免 Copilot 的 BYOK 激活门禁持续等待。
        void MiniMaxProvider.migrateCodingPlanKey(providerConfig.displayName).then(migrated => {
            if (migrated) {
                provider.invalidateAndNotify('minimax-token');
            }
        });

        // 注册设置普通 API 密钥命令
        const setApiKeyCommand = vscode.commands.registerCommand(`gcmp.${providerKey}.setApiKey`, async () => {
            await MiniMaxWizard.setNormalApiKey(providerConfig.displayName, providerConfig.apiKeyTemplate);
            // API 密钥变更后清除缓存
            await provider.modelInfoCache?.invalidateCache(providerKey);
            // 触发模型信息变更事件
            provider._onDidChangeLanguageModelChatInformation.fire();
        });

        // 注册设置 M Plan 专用密钥命令
        const setCodingKeyCommand = vscode.commands.registerCommand(
            `gcmp.${providerKey}.setTokenPlanApiKey`,
            async () => {
                await MiniMaxWizard.setCodingPlanApiKey(providerConfig.displayName, providerConfig.codingKeyTemplate);
                // API 密钥变更后清除缓存
                await provider.modelInfoCache?.invalidateCache('minimax-token');
                // 触发模型信息变更事件
                provider._onDidChangeLanguageModelChatInformation.fire();
            }
        );

        // 注册设置 M Plan 接入点命令
        const setCodingPlanEndpointCommand = vscode.commands.registerCommand(
            `gcmp.${providerKey}.setTokenPlanEndpoint`,
            async () => {
                Logger.info(`User manually opened ${providerConfig.displayName} M Plan endpoint selection`);
                await MiniMaxWizard.setCodingPlanEndpoint(providerConfig.displayName);
            }
        );

        // 注册配置向导命令
        const configWizardCommand = vscode.commands.registerCommand(`gcmp.${providerKey}.configWizard`, async () => {
            Logger.info(`Starting ${providerConfig.displayName} setup wizard`);
            await MiniMaxWizard.startWizard(
                providerConfig.displayName,
                providerConfig.apiKeyTemplate,
                providerConfig.codingKeyTemplate
            );
            provider.invalidateAndNotify();
        });

        const disposables = [
            providerDisposable,
            setApiKeyCommand,
            setCodingKeyCommand,
            setCodingPlanEndpointCommand,
            configWizardCommand
        ];
        disposables.forEach(disposable => context.subscriptions.push(disposable));
        return { provider, disposables };
    }

    /**
     * 迁移旧 Coding Plan Key 到现有套餐槽位
     * 检测旧的 'minimax-coding' 密钥，若存在且 'minimax-token' 不存在，则自动迁移
     */
    private static async migrateCodingPlanKey(displayName: string): Promise<boolean> {
        const OLD_KEY = 'minimax-coding';
        const NEW_KEY = 'minimax-token';

        try {
            const hasOldKey = await ApiKeyManager.hasValidApiKey(OLD_KEY);
            if (!hasOldKey) {
                return false;
            }

            const hasNewKey = await ApiKeyManager.hasValidApiKey(NEW_KEY);
            if (hasNewKey) {
                // 新旧 key 都存在，只清理旧 key
                await ApiKeyManager.deleteApiKey(OLD_KEY);
                Logger.info(`${displayName}: cleaned up old Coding Plan key (subscription key already exists)`);
                return false;
            }

            // 迁移旧 key 到新 key
            const oldKey = await ApiKeyManager.getApiKey(OLD_KEY);
            if (oldKey) {
                await ApiKeyManager.setApiKey(NEW_KEY, oldKey);
                await ApiKeyManager.deleteApiKey(OLD_KEY);
                Logger.info(
                    `${displayName}: migrated old Coding Plan key to the subscription slot (minimax-coding → minimax-token)`
                );
                return true;
            }
            return false;
        } catch (error) {
            Logger.warn(
                `${displayName}: key migration failed: ${error instanceof Error ? error.message : 'Unknown error'}`
            );
            return false;
        }
    }

    /**
     * 获取模型对应的密钥，确保存在有效密钥
     * @param modelConfig 模型配置
     * @returns 返回可用的 API 密钥
     */
    private async ensureApiKeyForModel(modelConfig: ModelConfig): Promise<string> {
        const providerKey = this.getProviderKeyForModel(modelConfig);
        const isTokenPlan = providerKey === 'minimax-token';
        const keyType = isTokenPlan ? 'M Plan' : 'standard';

        // 检查是否已有密钥
        const hasApiKey = await ApiKeyManager.hasValidApiKey(providerKey);
        if (hasApiKey) {
            const apiKey = await ApiKeyManager.getApiKey(providerKey);
            if (apiKey) {
                return apiKey;
            }
        }

        // 密钥不存在，直接进入设置流程（不弹窗确认）
        Logger.warn(`Model ${modelConfig.name} is missing the ${keyType} API key, entering setup flow`);

        if (isTokenPlan) {
            // M Plan 模型直接进入专用密钥设置
            await MiniMaxWizard.setCodingPlanApiKey(
                this.providerConfig.displayName,
                this.providerConfig.codingKeyTemplate
            );
        } else {
            // 普通模型直接进入普通密钥设置
            await MiniMaxWizard.setNormalApiKey(this.providerConfig.displayName, this.providerConfig.apiKeyTemplate);
        }

        // 重新检查密钥是否设置成功
        const apiKey = await ApiKeyManager.getApiKey(providerKey);
        if (apiKey) {
            Logger.info(`${keyType} API key configured successfully`);
            return apiKey;
        }

        // 用户未设置或设置失败
        throw new Error(`${this.providerConfig.displayName}: user did not configure the ${keyType} API key`);
    }

    /**
     * 重写：获取模型信息 - 添加密钥检查
     * 只要有任意密钥存在就返回所有模型，不进行过滤
     * 具体的密钥验证在实际使用时（provideLanguageModelChatResponse）进行
     */
    override async provideLanguageModelChatInformation(
        options: PrepareLanguageModelChatModelOptions,
        _token: CancellationToken
    ): Promise<LanguageModelChatInformation[]> {
        if (options.configuration) {
            // 如果请求中包含 configuration，不返回模型列表
            return [];
        }

        // 检查是否有任意密钥
        const hasNormalKey = await ApiKeyManager.hasValidApiKey(this.providerKey);
        const hasCodingKey = await ApiKeyManager.hasValidApiKey('minimax-token');
        const hasAnyKey = hasNormalKey || hasCodingKey;

        // 如果是静默模式且没有任何密钥，直接返回空列表
        if (options.silent && !hasAnyKey) {
            Logger.debug(
                `${this.providerConfig.displayName}: no keys detected in silent mode, returning empty model list`
            );
            return [];
        }

        // 非静默模式：启动配置向导
        if (!options.silent) {
            await MiniMaxWizard.startWizard(
                this.providerConfig.displayName,
                this.providerConfig.apiKeyTemplate,
                this.providerConfig.codingKeyTemplate
            );

            // 重新检查是否设置了密钥
            const normalKeyValid = await ApiKeyManager.hasValidApiKey(this.providerKey);
            const codingKeyValid = await ApiKeyManager.hasValidApiKey('minimax-token');

            // 如果用户仍未设置任何密钥，返回空列表
            if (!normalKeyValid && !codingKeyValid) {
                Logger.warn(
                    `${this.providerConfig.displayName}: user did not configure any keys, returning empty model list`
                );
                return [];
            }
        }

        // 根据已配置的 API Key 过滤模型
        const filteredModels = await this.filterModelsByAvailableKeys(this.providerConfig.models);
        Logger.trace(
            `${this.providerConfig.displayName}: ${filteredModels.length}/${this.providerConfig.models.length} models available after key filtering`
        );
        // 将配置中的模型转换为 VS Code 所需的格式
        return filteredModels.map(model => this.modelConfigToInfo(model));
    }

    /**
     * 重写：提供语言模型聊天响应 - 添加请求前密钥确保机制
     * 在处理请求前确保对应的密钥存在
     */
    async provideLanguageModelChatResponse(
        model: LanguageModelChatInformation,
        messages: Array<LanguageModelChatMessage>,
        options: ProvideLanguageModelChatResponseOptions,
        progress: Progress<vscode.LanguageModelResponsePart>,
        token: CancellationToken
    ): Promise<void> {
        options = this.createRequestOptions(messages, options);
        // 查找对应的模型配置
        const modelConfig = this.findModelConfigById(model);
        if (!modelConfig) {
            const errorMessage = `Model not found: ${model.id}`;
            Logger.error(errorMessage);
            throw new Error(errorMessage);
        }

        // 请求前：确保模型对应的密钥存在
        // 这会在没有密钥时弹出设置对话框
        const providerKey = this.getProviderKeyForModel(modelConfig);
        const apiKey = await this.ensureApiKeyForModel(modelConfig);

        if (!apiKey) {
            const keyType = providerKey === 'minimax-token' ? 'M Plan' : 'standard';
            throw new Error(`${this.providerConfig.displayName}: invalid ${keyType} API key`);
        }

        Logger.debug(
            `${this.providerConfig.displayName}: about to handle request using ${providerKey === 'minimax-token' ? 'M Plan' : 'standard'} key - model: ${modelConfig.name}`
        );

        const {
            requestKind,
            requestClassification,
            requestContinuity,
            totalInputTokens,
            maxInputTokens,
            estimatedIncrement,
            sessionId,
            subSessionId,
            balanceKey,
            sessionRecoverySource,
            sdkMode
        } = await this.prepareTrackedRequestContext(model, modelConfig, messages, options);

        let requestId = '';
        // 根据模型的 sdkMode 选择使用的 handler
        // 注：此处不调用 super.provideLanguageModelChatResponse，而是直接处理
        // 避免双重密钥检查，因为我们已经在 ensureApiKeyForModel 中检查过了
        let requestMetricStartTime: number | undefined;
        let wasThrottled = false;
        requestId = await this.recordEstimatedRequestTokens({
            providerKey: providerKey,
            displayName: this.providerConfig.displayName,
            model,
            modelConfig,
            estimatedInputTokens: totalInputTokens,
            estimatedIncrement,
            maxInputTokens,
            requestKind,
            requestClassification,
            requestContinuity,
            sessionId,
            subSessionId,
            sessionRecoverySource,
            options
        });

        const sdkName = this.getSdkDisplayName(sdkMode);
        Logger.info(
            `${this.providerConfig.displayName} Provider started handling request (${sdkName}): ${modelConfig.name}`
        );

        try {
            await this.executeModelRequest(
                model,
                modelConfig,
                messages,
                options,
                progress,
                requestId,
                sessionId,
                token,
                providerKey,
                undefined,
                totalInputTokens,
                attemptStartedAt => {
                    requestMetricStartTime = attemptStartedAt;
                },
                () => {
                    wasThrottled = true;
                },
                balanceKey
            );
        } catch (error) {
            if (isCancellationError(error)) {
                this.reportRequestCancelled(requestId, sessionId, requestMetricStartTime, wasThrottled);
                throw error;
            }
            const errorMessage = `Error: ${error instanceof Error ? error.message : 'Unknown error'}`;
            Logger.error(errorMessage);
            if (!this.hasRecordedFinalStatus(error)) {
                this.reportRequestFailure(requestId, sessionId, requestMetricStartTime, wasThrottled);
            }
            throw error;
        } finally {
            Logger.info(`✅ ${this.providerConfig.displayName}: ${model.name} request completed`);
        }
    }

    /**
     * 国际站切换：M Plan 接入点为 minimax.io 时将国内站域名替换为国际站域名
     */
    protected override resolveRequestBaseUrl(modelConfig: ModelConfig, siteOverride?: string): string | undefined {
        const baseUrl = super.resolveRequestBaseUrl(modelConfig, siteOverride);
        if (baseUrl && this.getProviderKeyForModel(modelConfig) === 'minimax-token') {
            if ((siteOverride ?? ConfigManager.getMinimaxEndpoint()) === 'minimax.io') {
                return baseUrl.replace('api.minimaxi.com', 'api.minimax.io');
            }
        }
        return baseUrl;
    }
}

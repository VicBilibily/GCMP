import { hash } from 'node:crypto';
import * as vscode from 'vscode';
import { DEVIN_SESSION, devinFetch, manageDevinLogin } from '../cli/auth/devinAuth';
import { DevinHandler } from '../handlers/devin/devinHandler';
import { DEVIN_SERVER, getDevinModels } from '../handlers/devin/protocol';
import { RateLimiter } from '../rateLimit/rateLimiter';
import type { RateLimitRefund } from '../rateLimit/rateLimitStore';
import type { ModelConfig, ProviderConfig } from '../types/sharedTypes';
import { TokenUsagesManager } from '../usages/usagesManager';
import { ConfigManager } from '../utils/config/configManager';
import { RetryManager } from '../utils/retry/retryManager';
import { GenericModelProvider } from './genericModelProvider';

export class DevinProvider extends GenericModelProvider {
    private readonly secrets: vscode.SecretStorage;
    private catalog?: { account: string; models: Promise<ModelConfig[]>; handler: DevinHandler };
    private login?: AbortController;
    private generation = 0;

    constructor(context: vscode.ExtensionContext) {
        super(context, 'devin', { displayName: 'Devin', baseUrl: DEVIN_SERVER, apiKeyTemplate: '', models: [] });
        this.secrets = context.secrets;
    }

    static override createAndActivate(context: vscode.ExtensionContext) {
        const provider = new DevinProvider(context);
        const disposables = [
            vscode.lm.registerLanguageModelChatProvider('gcmp.devin', provider),
            vscode.commands.registerCommand('gcmp.devin.configWizard', () => {
                provider.login?.abort();
                provider.login = new AbortController();
                return manageDevinLogin(context.secrets, provider.login.signal);
            }),
            context.secrets.onDidChange(event => {
                if (event.key === DEVIN_SESSION) {
                    provider.generation++;
                    provider.catalog = undefined;
                    provider.providerConfig.models = [];
                    provider.notifyModelInformationChanged();
                }
            })
        ];
        context.subscriptions.push(...disposables);
        return { provider, disposables };
    }

    override dispose() {
        this.login?.abort();
        this.catalog = undefined;
        this.generation++;
        return super.dispose();
    }

    // 模型和请求端点由 Devin 会话决定。
    protected override applyProviderConfigOverrides(config: ProviderConfig) {
        return config;
    }

    protected override getSdkDisplayName() {
        return 'Devin Connect';
    }

    override async provideLanguageModelChatInformation(
        options: vscode.PrepareLanguageModelChatModelOptions,
        token: vscode.CancellationToken
    ) {
        if (options.configuration || token.isCancellationRequested) {
            return [];
        }
        if (!options.silent) {
            await vscode.commands.executeCommand('gcmp.devin.configWizard');
        }
        const generation = this.generation;
        const session = await this.secrets.get(DEVIN_SESSION);
        if (!session || generation !== this.generation || token.isCancellationRequested) {
            return [];
        }
        const account = hash('sha256', session);
        if (this.catalog?.account !== account) {
            this.providerConfig.models = [];
            this.catalog = { account, models: getDevinModels(devinFetch(), session), handler: new DevinHandler() };
        }
        const catalog = this.catalog;
        try {
            const models = await catalog.models;
            if (catalog !== this.catalog || token.isCancellationRequested) {
                return [];
            }
            this.providerConfig.models = models;
            return models.map(model => ({ ...this.modelConfigToInfo(model), capabilities: model.capabilities }));
        } catch {
            if (this.catalog === catalog) {
                this.catalog = undefined;
            }
            return [];
        }
    }

    override provideLanguageModelChatResponse(
        model: vscode.LanguageModelChatInformation,
        messages: vscode.LanguageModelChatMessage[],
        options: vscode.ProvideLanguageModelChatResponseOptions,
        progress: vscode.Progress<vscode.LanguageModelResponsePart2>,
        token: vscode.CancellationToken
    ) {
        const history = this.catalog?.handler.restoreMarkers(messages) ?? messages;
        return super.provideLanguageModelChatResponse(model, history, options, progress, token);
    }

    protected override async ensureRequestCredential() {
        if (!this.catalog) {
            throw new vscode.CancellationError();
        }
    }

    protected override async executeModelRequest(
        _model: vscode.LanguageModelChatInformation,
        config: ModelConfig,
        messages: vscode.LanguageModelChatMessage[],
        options: vscode.ProvideLanguageModelChatResponseOptions,
        progress: vscode.Progress<vscode.LanguageModelResponsePart2>,
        requestId: string,
        sessionId: string,
        token: vscode.CancellationToken,
        providerKey: string,
        _requestStartTime: number,
        totalInputTokens: number,
        onAttemptStarted?: (time: number) => void,
        onThrottled?: () => void
    ) {
        const session = await this.secrets.get(DEVIN_SESSION);
        const catalog = this.catalog;
        if (
            !session ||
            catalog?.account !== hash('sha256', session) ||
            !this.providerConfig.models.includes(config) ||
            token.isCancellationRequested
        ) {
            throw new vscode.CancellationError();
        }
        const retry = new RetryManager(this.getRequestRetryConfig(providerKey));
        const models = ConfigManager.getProviderOverrides().devin?.models;
        const limit = Array.isArray(models) ? models.find(model => model.id === config.id)?.limit : undefined;
        let reported = false;
        let wasThrottled = false;
        let requestMetricStartTime: number | undefined;
        const report = (part: vscode.LanguageModelResponsePart2) => {
            reported = true;
            progress.report(part);
        };
        const controller = new AbortController();
        const attempt = async () => {
            const handle = await this.acquireRateLimit(
                providerKey,
                { ...config, limit },
                totalInputTokens,
                token,
                requestId,
                () => {
                    wasThrottled = true;
                    onThrottled?.();
                }
            );
            let refund: RateLimitRefund | undefined = handle?.costs;
            try {
                controller.signal.throwIfAborted();
                requestMetricStartTime = Date.now();
                onAttemptStarted?.(requestMetricStartTime);
                refund = { tokens: handle?.costs.tokens };
                const usage = await catalog.handler.chat(
                    session,
                    config,
                    messages,
                    options,
                    { report },
                    sessionId,
                    controller.signal
                );
                refund = undefined;
                return usage;
            } finally {
                if (handle) {
                    RateLimiter.release(handle, refund);
                }
            }
        };

        const subscription = token.onCancellationRequested(() => controller.abort());
        try {
            const rawUsage = await retry.executeWithRetry(
                attempt,
                error => !reported && !token.isCancellationRequested && this.shouldRetryRequest(error),
                this.providerConfig.displayName,
                { shouldCancel: () => token.isCancellationRequested }
            );
            if (requestId) {
                TokenUsagesManager.instance.updateActualTokens({
                    requestId,
                    sessionId,
                    rawUsage,
                    status: 'completed',
                    requestMetricStartTime,
                    wasThrottled
                });
            }
        } catch (error) {
            throw token.isCancellationRequested ? new vscode.CancellationError() : error;
        } finally {
            subscription.dispose();
        }
    }
}

import * as vscode from 'vscode';
import type { DevinModel } from '../handlers/devin/catalog';
import { DevinError } from '../handlers/devin/connect';
import type { ModelConfig, ProviderConfig } from '../types/sharedTypes';
import { DEVIN_SESSION_KEY, devinSessionHash } from '../cli/auth/devinAuth';
import { Logger } from '../utils/runtime/logger';
import { queryDevinModels, runDevinWizard } from '../wizards/devinWizard';
import { GenericModelProvider } from './genericModelProvider';

const CATALOG_TTL = 60 * 60 * 1000;

export class DevinProvider extends GenericModelProvider {
    private catalog?: { key: string; expires: number; models: ModelConfig[] };
    private pending?: { key: string; controller: AbortController };
    private wizard?: AbortController;
    private generation = 0;
    private readonly secrets: vscode.SecretStorage;

    constructor(context: vscode.ExtensionContext, key: string, config: ProviderConfig) {
        super(context, key, config);
        this.secrets = context.secrets;
    }

    protected override applyProviderConfigOverrides(config: ProviderConfig): ProviderConfig {
        // 基类配置监听器也走此入口。账号目录优先于内置/远程清单，不能通过覆盖切换到兼容 API。
        const models = this.catalog?.models ?? config.models;
        const prices = new Map(models.map(model => [model.id, model.tokenPricing]));
        // 先分离默认展示价格，只有显式覆盖才替换所有推理档位的计费价格。
        const override = super.applyProviderConfigOverrides({
            ...config,
            models: models.map(model => ({ ...model, tokenPricing: undefined }))
        });
        return {
            ...override,
            models: override.models
                .filter(model => prices.has(model.id))
                .map((model: DevinModel) => ({
                    ...model,
                    provider: undefined,
                    sdkMode: 'devin',
                    tokenPricing: model.tokenPricing ?? prices.get(model.id),
                    devinVariants: model.devinVariants?.map(variant => ({
                        ...variant,
                        tokenPricing: model.tokenPricing ?? variant.tokenPricing
                    }))
                }))
        };
    }

    protected override async ensureRequestCredential(): Promise<void> {
        if (!(await this.readRequestCredential())) {
            await vscode.commands.executeCommand('gcmp.devin.configWizard');
            if (!(await this.readRequestCredential())) {
                throw new vscode.CancellationError();
            }
        }
    }

    protected override async readRequestCredential(): Promise<string | undefined> {
        const generation = this.generation;
        const token = await this.secrets.get(DEVIN_SESSION_KEY);
        return generation === this.generation ? token : undefined;
    }

    static override createAndActivate(context: vscode.ExtensionContext, key: string, config: ProviderConfig) {
        const provider = new DevinProvider(context, key, config);
        const verified = (token: string, models: ModelConfig[]) => {
            provider.pending?.controller.abort();
            provider.pending = undefined;
            provider.setCatalog(devinSessionHash(token), models, CATALOG_TTL);
        };
        const openWizard = (action?: 'login' | 'token') => {
            provider.wizard?.abort();
            provider.wizard = new AbortController();
            return runDevinWizard(context.secrets, provider.wizard.signal, verified, action);
        };
        const disposables = [
            vscode.lm.registerLanguageModelChatProvider('gcmp.devin', provider),
            vscode.commands.registerCommand('gcmp.devin.configWizard', () => openWizard()),
            vscode.commands.registerCommand('gcmp.devin.login', () => openWizard('login')),
            vscode.commands.registerCommand('gcmp.devin.setApiKey', () => openWizard('token')),
            context.secrets.onDidChange(event => {
                if (event.key === DEVIN_SESSION_KEY) {
                    provider.invalidateAndNotify();
                }
            })
        ];
        context.subscriptions.push(...disposables);
        return { provider, disposables };
    }

    override dispose(): Promise<void> {
        this.generation++;
        this.pending?.controller.abort();
        this.wizard?.abort();
        return super.dispose();
    }

    override invalidateAndNotify(): void {
        this.generation++;
        this.pending?.controller.abort();
        this.pending = undefined;
        this.catalog = undefined;
        this.cachedProviderConfig = this.applyProviderConfigOverrides(this.baseProviderConfig);
        super.invalidateAndNotify();
    }

    // 通用远程清单只用于兜底，不覆盖当前账号的实时目录。
    override updateRemoteModels(models: ModelConfig[]): void {
        this.baseProviderConfig = { ...this.baseProviderConfig, models };
        if (!this.catalog) {
            this.cachedProviderConfig = this.applyProviderConfigOverrides(this.baseProviderConfig);
            this.notifyModelInformationChanged();
        }
    }

    private setCatalog(key: string, models: ModelConfig[], ttl: number): void {
        this.catalog = { key, models, expires: Date.now() + ttl };
        this.cachedProviderConfig = this.applyProviderConfigOverrides(this.baseProviderConfig);
        this.notifyModelInformationChanged();
    }

    private async refreshCatalog(token: string, key: string, controller: AbortController): Promise<void> {
        try {
            const models = await queryDevinModels(token, controller.signal);
            if (!controller.signal.aborted) {
                this.setCatalog(key, models, CATALOG_TTL);
            }
        } catch (error) {
            if (!controller.signal.aborted) {
                const denied = error instanceof DevinError && (error.status === 401 || error.status === 403);
                Logger.warn(
                    denied ? '[Devin] Sign in again to load models.' : '[Devin] Could not refresh the model catalog.'
                );
                this.setCatalog(key, denied ? [] : (this.catalog?.models ?? this.baseProviderConfig.models), 60_000);
            }
        } finally {
            if (this.pending?.controller === controller) {
                this.pending = undefined;
            }
        }
    }

    override async provideLanguageModelChatInformation(
        options: vscode.PrepareLanguageModelChatModelOptions,
        cancellation: vscode.CancellationToken
    ): Promise<vscode.LanguageModelChatInformation[]> {
        if (options.configuration || cancellation.isCancellationRequested) {
            return [];
        }
        if (!options.silent) {
            await vscode.commands.executeCommand('gcmp.devin.configWizard');
        }
        const token = await this.readRequestCredential();
        if (!token || cancellation.isCancellationRequested) {
            return [];
        }
        const key = devinSessionHash(token);
        if ((this.catalog && this.catalog.key !== key) || (this.pending && this.pending.key !== key)) {
            this.invalidateAndNotify();
        }
        if (!this.pending && (!this.catalog || this.catalog.expires <= Date.now())) {
            this.pending = { key, controller: new AbortController() };
            // 启动时先返回内置模型，不阻塞其他提供商的模型发现。
            void this.refreshCatalog(token, key, this.pending.controller);
        }
        return this.providerConfig.models.map(model => this.modelConfigToInfo(model));
    }
}

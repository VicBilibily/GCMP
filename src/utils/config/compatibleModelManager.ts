/*---------------------------------------------------------------------------------------------
 *  自定义模型管理器
 *  用于管理独立兼容提供商的自定义模型
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { Logger } from '../runtime/logger';
import { ApiKeyManager } from './apiKeyManager';
import { StatusBarManager } from '../../status';
import { KnownProviders } from './knownProviders';
import { configProviders } from '../../providers/config';
import { t } from '../runtime/l10n';
import { sanitizeConfigForLogging } from '../net/proxyAgent';
import { ModelEditor } from '../../ui/modelEditor';
import type {
    AnthropicPromptCacheTtl,
    ModelConfig,
    ModelTokenPricingInput,
    NativeToolConfig,
    RateLimitConfig,
    CustomHeaders,
    WebSearchToolConfig
} from '../../types/sharedTypes';
import { normalizeCompatibleServiceTiers } from '../model/compatibleServiceTier';

/**
 * 后退按钮点击事件
 */
interface BackButtonClick {
    back: true;
}

/**
 * 判断是否为后退按钮点击
 */
function isBackButtonClick(value: unknown): value is BackButtonClick {
    return typeof value === 'object' && (value as BackButtonClick)?.back === true;
}

/**
 * 自定义模型配置接口
 */
export interface CompatibleModelConfig {
    /** 模型ID */
    id: string;
    /** 模型名称 */
    name: string;
    /** 提供商标识符 */
    provider: string;
    /** 模型描述 */
    tooltip?: string;
    /** API基础URL */
    baseUrl?: string;
    /**
     * 自定义 API 端点路径（可选）
     * 用于替换默认附加到 baseUrl 后的路径（如 /chat/completions、/responses）。
     * - 相对路径（如 /custom/path）：与 baseUrl 拼接使用
     * - 完整 URL（如 https://api.example.com/custom）：直接作为请求地址
     * 仅对 openai、openai-sse、openai-responses 模式生效。
     */
    endpoint?: string;
    /**
     * 自定义模型列表端点路径（可选）
     * 用于在“获取模型”时替换默认附加到 baseUrl 后的 /models 路径。
     * - 相对路径（如 /models、/v4/models）：与 baseUrl 拼接使用
     * - 完整 URL（如 https://api.example.com/v4/models）：直接作为请求地址
     */
    modelsEndpoint?: string;
    /** API请求时使用的模型名称（可选） */
    model?: string;
    /**
     * 模型的 family 标识（可选）
     * 用于确定模型使用的编辑工具模式
     * 如果未设置，将根据 sdkMode 自动推断默认值：
     * - anthropic → claude-sonnet-4.6
     * - openai/openai-sse: id/model 包含 gpt → gpt-5.2，否则 → claude-sonnet-4.6
     * - openai-responses → gpt-5.2
     */
    family?: string;
    /** 最大输入token数 */
    maxInputTokens: number;
    /** 最大输出token数 */
    maxOutputTokens: number;
    /** SDK模式 */
    sdkMode?: 'anthropic' | 'openai' | 'openai-sse' | 'openai-responses' | 'gemini-sse';
    /** 模型能力 */
    capabilities: {
        /** 工具调用 */
        toolCalling: boolean;
        /** 图像输入 */
        imageInput: boolean;
    };
    /** 自定义HTTP头部（可选） */
    customHeader?: CustomHeaders;
    /** 代理服务器地址（可选） */
    proxy?: string;
    /** 额外的请求体参数（可选） */
    extraBody?: Record<string, unknown>;
    /**
     * 是否在 Responses API 中使用 instructions 参数（默认false）
     *  - 当设置为 true 时，使用 instructions 参数传递系统指令
     *  - 当设置为 false 时，使用用户消息传递系统消息指令
     */
    useInstructions?: boolean;
    useRoleDeveloper?: boolean;
    useWebSocket?: boolean;
    /**
     * Anthropic 提示缓存 TTL（可选，仅 sdkMode=anthropic 生效）
     * - 省略：不写 ttl，走 Anthropic 默认 5 分钟
     * - '5m' / '1h'：全部块级 cache_control 断点统一携带该 ttl（1h 写入约 2 倍基础输入价）
     * extraBody 顶层 cache_control 会被剥离，请改用本字段。
     */
    cacheTtl?: AnthropicPromptCacheTtl;
    /** 是否启用模型的联网搜索原生工具（anthropic / openai-responses 均支持）。支持布尔值或详细配置对象 */
    webSearchTool?: boolean | WebSearchToolConfig;
    /** 额外原生工具箱（如 web_extractor）。仅 openai-responses 生效；anthropic 仅取 web_search 项 */
    nativeTools?: NativeToolConfig[];
    /**
     * 深度思考模式选项列表（可选）
     * 用于 UI 配置选择，决定用户可选择的思考模式范围：
     * - disabled: 强制关闭深度思考能力
     * - enabled: 强制开启深度思考能力
     * - auto: 模型自行判断是否需要进行深度思考
     * - adaptive: 模型根据上下文自适应调整深度思考模式
     */
    thinking?: ('disabled' | 'enabled' | 'auto' | 'adaptive')[];
    /**
     * 思考模式参数的传递格式（可选）
     * - boolean: 使用布尔值格式 { enable_thinking: true/false }
     * - boolean-none: 仅当 reasoningEffort 为 none 时传递布尔值 { enable_thinking: false }，否则忽略思考参数
     * - object: 使用对象格式 { thinking: { type: 'enabled' | 'disabled' } }
     * - object-none: 仅当 reasoningEffort 为 none 时传递 object 格式，否则忽略思考参数
     * - effort-none: 当 reasoningEffort 为 none 时直接传递 { reasoning_effort: 'none' }，忽略思考参数
     * - effort-only: 忽略 UI 的 thinking 选项，不映射推理档位。
     *   Anthropic 将启用档位写入 output_config.effort，不自动开启 thinking；none/minimal 仍关闭思考。
     * 默认值为 'boolean'，仅对 openai/openai-sse 模式生效
     */
    thinkingFormat?: 'boolean' | 'boolean-none' | 'object' | 'object-none' | 'effort-none' | 'effort-only';
    /**
     * reasoning 参数格式（可选）
     * - flat: 使用平铺格式 { reasoning_effort: '...' }（默认行为）
     * - nested: 使用 OpenAI 新版嵌套格式 { reasoning: { effort: '...' } }
     * 默认值为 'flat'，仅对 openai/openai-sse 模式生效
     */
    reasoningFormat?: 'flat' | 'nested';
    /**
     * 思维链长度调节选项列表（可选）
     * 用于 UI 配置选择，平衡不同场景对效果、时延、成本的需求：
     * - none/minimal: 关闭思考，直接回答
     * - low: 轻量思考，侧重快速响应
     * - medium: 均衡模式，兼顾速度与深度
     * - high: 深度分析，处理复杂问题
     * - xhigh: 最大推理深度，速度较慢
     * - max: 绝对最高能力，对 token 消耗没有限制
     */
    reasoningEffort?: ('none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max')[];
    /**
     * 默认推理强度（可选）
     * 指定时将作为 reasoningEffort 的默认值，优先级高于"medium 优先 / 数组首项"规则。
     * 该值必须包含在 reasoningEffort 数组中（若数组非空）。
     */
    reasoningDefault?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    /**
     * 上下文窗口调节选项列表（可选）
     * 用于 UI 配置选择，按顺序决定可选的上下文窗口大小及默认值。
     */
    contextSize?: number[];
    /**
     * 服务等级选项列表（可选）
     * 数组首项作为模型选择器中的默认值；选中值按原样透传给接口，
     * 支持三方端点的私有枚举（如 MiniMax anthropic 端点的 default/priority）。
     */
    serviceTier?: string[];
    /**
     * Token 定价（USD / 每百万 token），用于客户端成本估算和模型选择器展示。
     */
    tokenPricing?: ModelTokenPricingInput;
    /** 模型级别的限流配置（可选），设置后该模型使用独立限流桶 */
    limit?: RateLimitConfig;
    /** 是否由向导创建（内部标记，不持久化） */
    _isFromWizard?: boolean;
}

/**
 * 自定义模型管理器类
 */
export class CompatibleModelManager {
    private static models: CompatibleModelConfig[] = [];
    private static configListener: vscode.Disposable | null = null;
    private static _onDidChangeModels = new vscode.EventEmitter<void>();
    static readonly onDidChangeModels = CompatibleModelManager._onDidChangeModels.event;
    private static isSaving = false; // 标记是否正在保存，避免触发配置监听器

    static getSdkModeLabel(sdkMode: ModelConfig['sdkMode']): string {
        switch (sdkMode) {
            case 'anthropic':
                return 'Anthropic';
            case 'openai':
            case 'openai-sse':
            case 'openai-responses':
            default:
                return 'OpenAI';
            case 'gemini-sse':
                return 'Gemini';
            case 'devin':
                return 'Devin';
        }
    }

    /**
     * 初始化模型管理器
     */
    static initialize(): void {
        this.loadModels();
        this.setupConfigListener();
        Logger.debug('Compatible model manager initialized');
    }

    /**
     * 清理资源
     */
    static dispose(): void {
        if (this.configListener) {
            this.configListener.dispose();
            this.configListener = null;
        }
        this._onDidChangeModels.dispose();
        Logger.trace('Compatible model manager disposed');
    }

    /**
     * 设置配置文件变化监听器
     */
    private static setupConfigListener(): void {
        // 清理旧的监听器
        if (this.configListener) {
            this.configListener.dispose();
        }
        // 监听 gcmp 配置变化
        this.configListener = vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration('gcmp.compatibleModels')) {
                // 如果正在保存，忽略配置变化（避免重新加载覆盖内存中的数据）
                if (this.isSaving) {
                    Logger.debug('Saving config, skipping reload');
                    return;
                }
                Logger.info('Custom model config changed, reloading...');
                this.loadModels();
                this._onDidChangeModels.fire();
            }
        });
    }

    /**
     * 从配置中加载模型
     */
    private static loadModels(): void {
        try {
            const config = vscode.workspace.getConfiguration('gcmp');
            const modelsData = config.get<CompatibleModelConfig[]>('compatibleModels', []);
            this.models = (modelsData || [])
                .filter(model => model != null && typeof model === 'object' && model.id && model.name && model.provider)
                .map(model => ({
                    ...model,
                    serviceTier: normalizeCompatibleServiceTiers(model.serviceTier)
                })); // 过滤掉无效模型，并归一化 serviceTier 配置（透传，不做值映射）
            Logger.debug(`Loaded ${this.models.length} custom models`);
        } catch (error) {
            Logger.error('Failed to load custom models:', error);
            this.models = [];
        }
    }

    /**
     * 保存模型到配置
     */
    private static async saveModels(): Promise<void> {
        try {
            this.isSaving = true; // 设置保存标记
            const config = vscode.workspace.getConfiguration('gcmp');
            // 保存时移除内部标记字段和值为 undefined 或 null 的字段
            const modelsToSave = this.models
                .filter(model => model != null && typeof model === 'object')
                .map(model => {
                    // eslint-disable-next-line @typescript-eslint/no-unused-vars
                    const { _isFromWizard, ...rest } = model;
                    // 移除值为 undefined 或 null 的字段（用户清空的字段）
                    const cleaned: Record<string, unknown> = {};
                    for (const [key, value] of Object.entries(rest)) {
                        // 过滤掉 undefined 和 null 值
                        if (value !== undefined && value !== null) {
                            cleaned[key] = value;
                        }
                    }
                    return cleaned;
                });

            Logger.debug(
                'Preparing to save models, cleaned data:',
                JSON.stringify(sanitizeConfigForLogging(modelsToSave), null, 2)
            );

            await config.update('compatibleModels', modelsToSave, vscode.ConfigurationTarget.Global);
            Logger.debug('Custom models saved to config');

            // 保存成功后立即从配置文件重新加载，确保内存与配置文件同步
            // 这样可以确保被清空的字段（undefined/null）从内存中也被移除
            this.loadModels();

            // 手动触发模型变化事件，通知所有监听器（如 CompatibleProvider）
            this._onDidChangeModels.fire();
            Logger.debug('Model change event fired');
        } catch (error) {
            Logger.error('Failed to save custom models:', error);
            throw error;
        } finally {
            // 延迟重置标记，确保配置变化事件已触发
            setTimeout(() => {
                this.isSaving = false;
            }, 100);
        }
    }

    /**
     * 获取所有模型
     */
    static getModels(): CompatibleModelConfig[] {
        return this.models;
    }

    /**
     * 获取当前模型中使用到的自定义提供商标识（去重）
     * 排除内置提供商和 'compatible'，用于密钥同步等场景
     */
    static getCustomProviderIds(): string[] {
        const builtinProviders = Object.keys(configProviders);
        const knownProviders = Object.keys(KnownProviders);
        const allProviders = this.models
            .map(model => model.provider)
            .filter(provider => provider && provider.trim() !== '');
        return [...new Set(allProviders)].filter(
            provider =>
                provider !== 'compatible' && !builtinProviders.includes(provider) && !knownProviders.includes(provider)
        );
    }

    /**
     * 从配置文件获取指定模型的原始数据（未经处理）
     * @param modelId 模型ID
     * @returns 原始模型配置，或 undefined
     */
    private static getRawModelFromConfig(modelId: string): CompatibleModelConfig | undefined {
        try {
            const config = vscode.workspace.getConfiguration('gcmp');
            const modelsData = config.get<CompatibleModelConfig[]>('compatibleModels', []);
            const rawModel = modelsData.find(model => model && model.id === modelId);

            // 返回原始数据，不做任何处理（包括不添加默认 tooltip）
            return rawModel;
        } catch (error) {
            Logger.error('Failed to read raw model data from config:', error);
            return undefined;
        }
    }
    /**
     * 添加模型
     */
    static async addModel(model: CompatibleModelConfig): Promise<void> {
        // 检查模型是否为空
        if (!model) {
            throw new Error(t('Model configuration cannot be empty', '模型配置不能为空'));
        }

        // 检查必需字段
        if (!model.id || !model.name || !model.provider) {
            throw new Error(
                t(
                    'Model configuration is missing required fields (id, name, provider)',
                    '模型配置缺少必需字段 (id, name, provider)'
                )
            );
        }

        // 检查模型ID是否已存在
        if (this.models.some(m => m.id === model.id)) {
            throw new Error(t('Model ID "{0}" already exists', '模型 ID "{0}" 已存在', model.id));
        }

        // 确保模型对象是有效的
        if (typeof model !== 'object') {
            throw new Error(t('Model configuration must be a valid object', '模型配置必须是有效的对象'));
        }

        // 确保capabilities对象存在
        if (!model.capabilities || typeof model.capabilities !== 'object') {
            model.capabilities = {
                toolCalling: false,
                imageInput: false
            };
        }

        this.models.push(model);
        await this.saveModels();
        Logger.info(`Added custom model: ${model.name} (${model.provider}, ${model.sdkMode})`);

        StatusBarManager.compatible?.checkAndShowStatus();
    }

    /**
     * 更新模型
     */
    static async updateModel(id: string, updates: Partial<CompatibleModelConfig>): Promise<void> {
        // 检查更新数据是否为空
        if (!updates) {
            throw new Error(t('Update data cannot be empty', '更新数据不能为空'));
        }

        const index = this.models.findIndex(m => m.id === id);
        if (index === -1) {
            throw new Error(t('Model ID "{0}" was not found', '未找到模型 ID "{0}"', id));
        }

        // 确保现有模型不为空
        if (!this.models[index]) {
            throw new Error(
                t('Model data is corrupted; cannot update model ID "{0}"', '模型数据损坏，无法更新模型 ID "{0}"', id)
            );
        }

        this.models[index] = { ...this.models[index], ...updates };
        await this.saveModels();
        Logger.info(`Updated custom model: ${id}`);

        StatusBarManager.compatible?.checkAndShowStatus();
    }

    /**
     * 删除模型
     */
    static async removeModel(id: string): Promise<void> {
        const index = this.models.findIndex(m => m.id === id);
        if (index === -1) {
            throw new Error(t('Model ID "{0}" was not found', '未找到模型 ID "{0}"', id));
        }
        const removedModel = this.models[index];

        // 确保要删除的模型不为空
        if (!removedModel) {
            throw new Error(
                t('Model data is corrupted; cannot delete model ID "{0}"', '模型数据损坏，无法删除模型 ID "{0}"', id)
            );
        }

        this.models.splice(index, 1);
        await this.saveModels();
        Logger.info(`Removed custom model: ${removedModel.name}`);

        await StatusBarManager.compatible?.checkAndShowStatus();
    }

    /**
     * 配置模型或更新 API 密钥（主入口）
     */
    static async configureModelOrUpdateAPIKey(): Promise<void> {
        // 如果没有自定义模型，直接进入新增流程
        if (this.models.length === 0) {
            Logger.info('No custom models, entering add flow directly');
            await this.configureModels();
            return;
        }

        interface BYOKQuickPickItem extends vscode.QuickPickItem {
            action: 'apiKey' | 'configureModels';
        }
        const options: BYOKQuickPickItem[] = [
            {
                label: t('$(key) Manage API keys', '$(key) 管理 API 密钥'),
                detail: t('Update or configure API keys for providers or models', '更新或配置提供商或模型的 API 密钥'),
                action: 'apiKey'
            },
            {
                label: t('$(settings-gear) Configure models', '$(settings-gear) 配置模型'),
                detail: t('Add, edit, or delete model configurations', '添加、编辑或删除模型配置'),
                action: 'configureModels'
            }
        ];

        const quickPick = vscode.window.createQuickPick<BYOKQuickPickItem>();
        quickPick.title = t('Manage OpenAI / Anthropic compatible models', '管理 OpenAI / Anthropic Compatible 模型');
        quickPick.placeholder = t('Select an action', '选择一个操作');
        quickPick.items = options;
        quickPick.ignoreFocusOut = true;

        const selected = await new Promise<BYOKQuickPickItem | undefined>(resolve => {
            quickPick.onDidAccept(() => {
                const selectedItem = quickPick.selectedItems[0];
                resolve(selectedItem);
                quickPick.hide();
            });
            quickPick.onDidHide(() => {
                resolve(undefined);
            });
            quickPick.show();
        });

        if (selected?.action === 'apiKey') {
            await this.promptAndSetApiKey();
        } else if (selected?.action === 'configureModels') {
            await this.configureModels();
        }
        this._onDidChangeModels.fire();
    }

    /**
     * 提示并设置 API 密钥 - 按提供商为单位设置
     */
    private static async promptAndSetApiKey(): Promise<void> {
        try {
            // 获取所有已配置的提供商
            const providers = await this.getUniqueProviders();
            if (providers.length === 0) {
                vscode.window.showWarningMessage(
                    t('No custom model configurations yet. Add a model first.', '暂无自定义模型配置，请先添加模型')
                );
                return;
            }
            // 如果只有一个提供商，直接设置该提供商的 API 密钥
            if (providers.length === 1) {
                await this.setApiKeyForProvider(providers[0]);
                return;
            }

            // 获取历史自定义提供商
            const historicalProviders = await this.getHistoricalCustomProviders();

            const customProviders: string[] = [];
            const knownProviders: string[] = [];
            const builtinProviders: string[] = [];

            providers.forEach(provider => {
                if (historicalProviders.includes(provider)) {
                    customProviders.push(provider);
                } else if (provider in KnownProviders) {
                    knownProviders.push(provider);
                } else if (provider in configProviders) {
                    builtinProviders.push(provider);
                } else {
                    // 默认归类为自定义提供商
                    customProviders.push(provider);
                }
            });

            // 按自定义、已知、内置的顺序创建选择项，并添加分隔线
            const providerChoices = [];

            // 自定义提供商
            if (customProviders.length > 0) {
                providerChoices.push(...customProviders.map(provider => ({ label: provider })));
            }

            // 已知提供商（添加分隔线）
            if (knownProviders.length > 0) {
                if (customProviders.length > 0) {
                    providerChoices.push({
                        label: t('Known providers', '已知提供商'),
                        kind: vscode.QuickPickItemKind.Separator
                    });
                }
                providerChoices.push(
                    ...knownProviders.map(provider => ({
                        label: provider,
                        description: KnownProviders[provider]?.displayName
                    }))
                );
            }

            // 内置提供商（添加分隔线）
            if (builtinProviders.length > 0) {
                if (customProviders.length > 0 || knownProviders.length > 0) {
                    providerChoices.push({
                        label: t('Built-in providers', '内置提供商'),
                        kind: vscode.QuickPickItemKind.Separator
                    });
                }
                providerChoices.push(
                    ...builtinProviders.map(provider => ({
                        label: provider,
                        description: configProviders[provider as keyof typeof configProviders]?.displayName
                    }))
                );
            }

            // 如果有多个提供商，让用户选择
            const selected = await vscode.window.showQuickPick(providerChoices, {
                placeHolder: t('Select a provider to configure its API key', '选择要设置 API 密钥的提供商')
            });
            if (!selected) {
                return;
            }
            await this.setApiKeyForProvider(selected.label);
        } catch (error) {
            Logger.error('Failed to set API key:', error);
            vscode.window.showErrorMessage(
                t(
                    'Failed to set the API key: {0}',
                    '设置 API 密钥失败: {0}',
                    error instanceof Error ? error.message : t('Unknown error', '未知错误')
                )
            );
        }
    }

    /**
     * 获取所有唯一的提供商列表
     */
    private static async getUniqueProviders(): Promise<string[]> {
        const providers = new Set<string>();
        // 从现有模型中获取所有提供商
        for (const model of this.models) {
            if (model.provider && model.provider.trim()) {
                providers.add(model.provider.trim());
            } else {
                // 如果模型没有指定提供商，使用 'compatible' 作为默认值
                providers.add('compatible');
            }
        }
        return Array.from(providers).sort();
    }

    /**
     * 获取提供商显示名称
     */
    private static getProviderDisplayName(provider: string): string {
        const knownProvider = KnownProviders[provider];
        if (knownProvider?.displayName) {
            return knownProvider.displayName;
        }

        const builtinProvider = configProviders[provider as keyof typeof configProviders];
        if (builtinProvider?.displayName) {
            return builtinProvider.displayName;
        }

        return provider;
    }

    /**
     * 为指定提供商设置 API 密钥
     */
    private static async setApiKeyForProvider(provider: string): Promise<void> {
        const displayName = this.getProviderDisplayName(provider);
        const apiKey = await vscode.window.showInputBox({
            prompt: t(
                'Enter the API key for "{0}" (leave empty to clear it)',
                '请输入 "{0}" 的 API 密钥（留空则清除密钥）',
                displayName
            ),
            title: t('Set {0} API key', '设置 {0} API Key', displayName),
            placeHolder: 'sk-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
            password: true,
            ignoreFocusOut: true
        });
        if (apiKey === undefined) {
            return;
        }

        if (apiKey.trim().length === 0) {
            // 清空密钥
            await ApiKeyManager.deleteApiKey(provider);
            Logger.info(`Cleared API key for provider "${provider}"`);
        } else {
            // 保存密钥
            await ApiKeyManager.setApiKey(provider, apiKey.trim());
            Logger.info(`Set API key for provider "${provider}"`);
        }
    } /**
     * 配置模型 - 主要配置流程
     */
    private static async configureModels(): Promise<void> {
        while (true) {
            interface ModelQuickPickItem extends vscode.QuickPickItem {
                modelId?: string;
                action?: 'add' | 'edit';
            }
            const items: ModelQuickPickItem[] = [];
            // 添加现有模型
            for (const model of this.models) {
                const details: string[] = [
                    `$(arrow-up) ${model.maxInputTokens} $(arrow-down) ${model.maxOutputTokens}`,
                    `$(chip) ${this.getSdkModeLabel(model.sdkMode)}`
                ];
                if (model.capabilities.toolCalling) {
                    details.push(t('$(plug) Tool calling', '$(plug) 工具调用'));
                }
                if (model.capabilities.imageInput) {
                    details.push(t('$(circuit-board) Image input', '$(circuit-board) 图像理解'));
                }
                items.push({
                    label: model.name,
                    description: model.id,
                    detail: details.join('\t'),
                    modelId: model.id,
                    action: 'edit'
                });
            }
            // 如果没有模型，直接使用可视化编辑器添加
            if (items.length === 0) {
                const newModel = await this.showVisualModelEditorForCreate();
                if (newModel) {
                    await this.addModel(newModel);
                }
                return;
            }

            // 添加分隔符和操作
            if (items.length > 0) {
                const separator = { label: '', kind: vscode.QuickPickItemKind.Separator };
                items.push(separator as ModelQuickPickItem);
            }
            items.push({
                label: t('$(add) Add new model', '$(add) 添加新模型'),
                detail: t('Create a new custom model configuration', '创建新的自定义模型配置'),
                action: 'add'
            });

            const quickPick = vscode.window.createQuickPick<ModelQuickPickItem>();
            quickPick.title = t('Custom model configuration', '自定义模型配置');
            quickPick.placeholder = t('Select a model to edit or add a new model', '选择一个模型进行编辑或添加新模型');
            quickPick.items = items;
            quickPick.ignoreFocusOut = true;

            const selected = await new Promise<ModelQuickPickItem | BackButtonClick | undefined>(resolve => {
                const disposables: vscode.Disposable[] = [];
                disposables.push(
                    quickPick.onDidAccept(() => {
                        const selectedItem = quickPick.selectedItems[0];
                        resolve(selectedItem);
                        quickPick.hide();
                    })
                );
                disposables.push(
                    quickPick.onDidHide(() => {
                        resolve(undefined);
                        disposables.forEach(d => d.dispose());
                    })
                );
                quickPick.show();
            });

            if (!selected || isBackButtonClick(selected)) {
                return;
            }

            if (selected.action === 'add') {
                const newModel = await this.showVisualModelEditorForCreate();
                if (newModel) {
                    await this.addModel(newModel);
                }
            } else if (selected.action === 'edit' && selected.modelId) {
                const model = this.models.find(m => m.id === selected.modelId);
                if (model) {
                    const result = await this._editModel(selected.modelId, model);
                    if (result) {
                        if (result.action === 'update' && result.config) {
                            await this.updateModel(result.id, result.config);
                        } else if (result.action === 'delete') {
                            await this.removeModel(result.id);
                        }
                    }
                }
            }
        }
    }

    private static async _editModel(
        modelId: string,
        currentConfig: CompatibleModelConfig
    ): Promise<{ action: 'update' | 'delete'; id: string; config?: Partial<CompatibleModelConfig> } | undefined> {
        // 从配置文件读取原始数据（未经处理的）
        const rawConfig = this.getRawModelFromConfig(modelId);
        // 如果无法读取原始数据，使用内存中的数据作为后备
        const configToEdit = rawConfig || currentConfig;

        // 直接显示可视化表单编辑器
        const updatedConfig = await this.showVisualModelEditor(configToEdit);
        if (updatedConfig) {
            return { action: 'update', id: modelId, config: updatedConfig };
        }
        return undefined;
    }

    /**
     * 显示可视化模型编辑器（创建模式）
     * @returns 新模型配置，或 undefined 如果取消
     */
    private static async showVisualModelEditorForCreate(): Promise<CompatibleModelConfig | undefined> {
        // 创建默认的新模型配置
        const defaultModel: CompatibleModelConfig = {
            id: '', // 将在表单中由用户填写
            name: '', // 将在表单中由用户填写
            provider: '', // 将在表单中由用户选择填写
            sdkMode: 'openai',
            maxInputTokens: 128000,
            maxOutputTokens: 4096,
            capabilities: {
                toolCalling: true,
                imageInput: false
            }
        };

        return this.showVisualModelEditor(defaultModel, true);
    }

    /**
     * 显示可视化模型编辑器
     * @param model 要编辑的模型配置
     * @param isCreateMode 是否为创建模式
     * @returns 更新后的模型配置，或 undefined 如果取消
     */
    private static async showVisualModelEditor(
        model: CompatibleModelConfig,
        isCreateMode: boolean = false
    ): Promise<CompatibleModelConfig | undefined> {
        const result = await ModelEditor.show(model, isCreateMode);

        // 检查是否为删除操作
        if (result && '_deleteModel' in result && result._deleteModel) {
            // 执行删除操作
            try {
                await this.removeModel(result.modelId);
                vscode.window.showInformationMessage(t('Model deleted', '模型已删除'));
            } catch (error) {
                vscode.window.showErrorMessage(
                    t(
                        'Failed to delete the model: {0}',
                        '删除模型失败: {0}',
                        error instanceof Error ? error.message : t('Unknown error', '未知错误')
                    )
                );
            }
            return undefined;
        }

        // 如果用户填写了 API Key，保存到密钥管理器
        if (result && 'apiKey' in result && result.apiKey && result.provider) {
            try {
                await ApiKeyManager.setApiKey(result.provider, result.apiKey);
                Logger.info(`Saved API key for provider ${result.provider} to the key manager`);
                // 从模型配置中移除 apiKey，因为已经保存到密钥管理器
                delete result.apiKey;
            } catch (error) {
                Logger.error('Failed to save API key:', error);
                vscode.window.showErrorMessage(
                    t(
                        'Failed to save the API key: {0}',
                        '保存 API 密钥失败: {0}',
                        error instanceof Error ? error.message : t('Unknown error', '未知错误')
                    )
                );
            }
        }

        return result as CompatibleModelConfig | undefined;
    }

    /**
     * 获取历史自定义提供商列表
     */
    private static async getHistoricalCustomProviders(): Promise<string[]> {
        try {
            // 使用顶部已静态导入的 configProviders 获取内置提供商列表
            const builtinProviders = Object.keys(configProviders);
            const knownProviders = Object.keys(KnownProviders);
            // 从现有模型中获取所有唯一的提供商标识
            const allProviders = this.models
                .map(model => model.provider)
                .filter(provider => provider && provider.trim() !== '');
            // 去重并排除内置提供商和 'compatible'
            const customProviders = [...new Set(allProviders)].filter(
                provider =>
                    provider !== 'compatible' &&
                    !builtinProviders.includes(provider) &&
                    !knownProviders.includes(provider)
            );
            return customProviders;
        } catch (error) {
            Logger.error('Failed to get historical custom providers:', error);
            return [];
        }
    }
}

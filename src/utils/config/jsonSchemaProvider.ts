/*---------------------------------------------------------------------------------------------
 *  JSON Schema 提供者
 *  动态生成 GCMP 配置的 JSON Schema，为 settings.json 提供智能提示
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { ProviderConfig } from '../../types/sharedTypes';
import { ConfigManager } from './configManager';
import { Logger } from '../runtime/logger';
import { t } from '../runtime/l10n';
import type { JSONSchema7 } from 'json-schema';
import { KnownProviders } from './knownProviders';
import { CompatibleModelManager } from './compatibleModelManager';
import {
    ANTHROPIC_COMPATIBLE_SERVICE_TIERS,
    GEMINI_COMPATIBLE_SERVICE_TIERS,
    OPENAI_COMPATIBLE_SERVICE_TIERS
} from '../model/compatibleServiceTier';

const PROXY_ENDPOINT_PATTERN =
    '^(?:(?:[A-Za-z][A-Za-z\\d+.-]*://)?(?:[^:@/\\s]*(?::[^@/\\s]*)?@)?(?:\\[[0-9A-Fa-f:.]+\\]|[^:/\\s?#]+)(?::0*(?:[1-9]\\d{0,3}|[1-5]\\d{4}|6[0-4]\\d{3}|65[0-4]\\d{2}|655[0-2]\\d|6553[0-5]))?(?:[/?#][^\\s]*)?)$';

/**
 * 扩展的 JSON Schema 接口，支持 VS Code 特有的 enumDescriptions 属性
 */
declare module 'json-schema' {
    interface JSONSchema7 {
        enumDescriptions?: string[];
        deprecationMessage?: string;
        errorMessage?: string;
        markdownDescription?: string;
    }
}

/**
 * JSON Schema 提供者类
 * 动态生成 GCMP 配置的 JSON Schema，为 settings.json 提供智能提示
 */
export class JsonSchemaProvider {
    private static readonly SCHEMA_URI = 'gcmp-settings://root/schema.json';
    private static readonly SCHEMA_VSCODE_URI = vscode.Uri.parse(JsonSchemaProvider.SCHEMA_URI);
    private static fsProviderDisposable: vscode.Disposable | null = null;
    private static onDidChangeFileEmitter: vscode.EventEmitter<vscode.FileChangeEvent[]> | null = null;
    private static eventDisposables: vscode.Disposable[] = [];

    // 仅用于 FileSystemProvider.stat 的文件元信息：避免每次 stat 都 Date.now() 抖动
    private static schemaCtime = Date.now();
    private static schemaMtime = Date.now();

    /** Copilot 原生模型中支持 imageToText 的模型列表 */
    private static copilotVisionModels: Array<Pick<vscode.LanguageModelChat, 'id' | 'name'>> = [];

    /**
     * 刷新 Copilot 原生模型列表缓存，确保其在 provider 枚举中可选时已就绪。
     */
    static async refreshCopilotModelsIfNeeded(): Promise<void> {
        try {
            const allModels = await vscode.lm.selectChatModels({ vendor: 'copilot' });
            this.copilotVisionModels = allModels
                .filter(m => m.capabilities?.supportsImageToText)
                .map(m => ({ id: m.id, name: m.name }))
                .sort((a, b) => a.id.localeCompare(b.id));
            Logger.debug(
                `[JsonSchemaProvider] Copilot vision models cached: ${this.copilotVisionModels.length} models`
            );
        } catch (error) {
            Logger.warn('[JsonSchemaProvider] Failed to refresh copilot models:', error);
            this.copilotVisionModels = [];
        }
    }

    private static isSchemaUri(uri: vscode.Uri): boolean {
        return uri.scheme === 'gcmp-settings' && uri.authority === 'root' && uri.path === '/schema.json';
    }
    private static throwReadOnly(): never {
        throw vscode.FileSystemError.NoPermissions('gcmp-settings is read-only');
    }

    private static getUseInstructionsDescription(): string {
        return t(
            'Whether to use the instructions parameter in the Responses API (optional)\n- false: pass system messages via user messages (default)\n- true: pass system messages via the instructions parameter\n- useRoleDeveloper=true takes precedence',
            '是否在 Responses API 中使用 instructions 参数（可选）\n- false: 使用用户消息传递系统消息（默认）\n- true: 使用 instructions 参数传递系统消息\n- useRoleDeveloper=true 时优先使用 developer 消息'
        );
    }

    private static getUseRoleDeveloperDescription(): string {
        return t(
            'Pass system instructions as the first developer message in input (openai-responses only). Takes precedence over useInstructions. Default: false; when disabled, useInstructions controls placement. The model must support the developer role.',
            '将系统指令作为 input 的首条 developer 消息传递（仅 openai-responses 生效），优先于 useInstructions。默认 false；关闭时由 useInstructions 控制传递方式。模型须支持 developer 角色。'
        );
    }

    /** cacheTtl 完整定义（仅 sdkMode=anthropic 生效，#370） */
    private static getCacheTtlSchema(): Record<string, unknown> {
        return {
            type: 'string',
            enum: ['5m', '1h'],
            enumDescriptions: [
                t(
                    '5-minute cache (explicit). Same tier as omitted default',
                    '5 分钟缓存（显式）。与省略时的默认档位相同'
                ),
                t(
                    '1-hour cache. Cache writes cost about 2x base input price',
                    '1 小时缓存。缓存写入按基础输入价约 2 倍计费'
                )
            ],
            description: t(
                'Prompt cache TTL for Anthropic block-level cache_control breakpoints (anthropic SDK mode only). Omit to keep the Anthropic default (5m). extraBody.cache_control is ignored; use this field.',
                'Anthropic 块级 cache_control 断点的提示缓存 TTL（仅 anthropic SDK 模式生效）。省略则保持 Anthropic 默认（5m）。extraBody.cache_control 会被忽略，请改用本字段。'
            )
        };
    }

    private static getAnthropicWebSearchDescription(): string {
        return t(
            'Whether to enable the native web_search tool for the model. Supported in anthropic mode (Anthropic web_search_20250305) and openai-responses mode (Responses API web_search).',
            '是否启用模型的联网搜索原生工具。支持 anthropic 模式（Anthropic web_search_20250305）和 openai-responses 模式（Responses API web_search）。'
        );
    }

    private static getAnthropicWebSearchEnabledDescription(): string {
        return t(
            'Whether to enable the native web_search tool. When enabled, web_search is exposed to the model automatically. Supported in anthropic and openai-responses modes.',
            '是否启用联网搜索原生工具。启用后会自动向模型暴露 web_search。支持 anthropic 和 openai-responses 模式。'
        );
    }

    /**
     * nativeToolConfig 单项 schema（与 providerConfig.schema.json/$defs/nativeToolConfig 一致）
     */
    private static getNativeToolConfigSchema(): Record<string, unknown> {
        return {
            type: 'object',
            required: ['type'],
            description: t(
                'Native tool configuration item. Only type is required; additional provider-specific options are allowed.',
                '原生工具配置项。仅 type 为必填，允许传入 provider 特有的额外选项。'
            ),
            properties: {
                type: {
                    type: 'string',
                    minLength: 1,
                    description: t(
                        'Native tool type (e.g. web_search, web_extractor)',
                        '原生工具类型（如 web_search、web_extractor）'
                    )
                },
                maxUses: {
                    type: 'integer',
                    minimum: 1,
                    description: t(
                        'Max search count, default 5 (anthropic + web_search only)',
                        '最大搜索次数，默认 5（仅 anthropic 模式、web_search 生效）'
                    )
                },
                allowedDomains: {
                    type: 'array',
                    items: { type: 'string', minLength: 1 },
                    uniqueItems: true,
                    description: t('Domain allowlist (web_search only)', '域名白名单（仅 web_search 生效）')
                },
                blockedDomains: {
                    type: 'array',
                    items: { type: 'string', minLength: 1 },
                    uniqueItems: true,
                    description: t('Domain blocklist (web_search only)', '域名黑名单（仅 web_search 生效）')
                },
                userLocation: {
                    type: 'object',
                    properties: {
                        city: { type: 'string', minLength: 1 },
                        region: { type: 'string', minLength: 1 },
                        country: { type: 'string', minLength: 1 },
                        timezone: { type: 'string', minLength: 1 }
                    },
                    description: t('User approximate location (web_search only)', '用户近似位置（仅 web_search 生效）')
                }
            }
        };
    }

    /**
     * nativeTools 数组 schema（root properties 用）
     */
    private static getNativeToolsArraySchema(): Record<string, unknown> {
        return {
            type: 'array',
            description: t(
                'Additional native tools (e.g. web_extractor). Stacked with webSearchTool; if web_search is present in nativeTools, nativeTools takes precedence. Only openai-responses effective; anthropic only uses web_search items.',
                '额外原生工具箱（如 web_extractor）。与 webSearchTool 叠加注入；若含 web_search 则以 nativeTools 为准。仅 openai-responses 生效；anthropic 仅取 web_search 项。'
            ),
            items: this.getNativeToolConfigSchema()
        };
    }

    /**
     * nativeTools 数组 schema（then-branch 用，描述更具体）
     */
    private static getNativeToolsArraySchemaEnabled(): Record<string, unknown> {
        return {
            type: 'array',
            description: t(
                'Additional native tools. openai-responses injects web_extractor; anthropic only uses web_search items. Stacked with webSearchTool; if web_search is present, nativeTools takes precedence.',
                '额外原生工具箱。openai-responses 模式注入 web_extractor 等内置工具；anthropic 模式仅取其中的 web_search 项。与 webSearchTool 叠加，若含 web_search 则以 nativeTools 为准。'
            ),
            items: this.getNativeToolConfigSchema()
        };
    }

    private static getThinkingDescription(): string {
        return t(
            'Thinking configuration that controls whether the model outputs chain-of-thought content',
            '深度思考配置，控制模型是否输出思维链内容'
        );
    }

    private static getThinkingFormatDescription(includeModeNote: boolean = false): string {
        return includeModeNote ?
                t(
                    'Transmission format for thinking-mode parameters (other values only for openai/openai-sse; effort-only also supports openai-responses and anthropic)',
                    '思考模式参数的传递格式（其他值仅对 openai/openai-sse 生效；effort-only 也支持 openai-responses 和 anthropic）'
                )
            :   t(
                    'Transmission format for thinking-mode parameters, used to match the API format requirements of different models',
                    '思考模式参数的传递格式，用于兼容不同模型的API格式要求'
                );
    }

    private static getReasoningEffortDescription(): string {
        return t(
            'Adjusts chain-of-thought depth to balance quality, latency, and cost across scenarios',
            '调节思维链长度，平衡不同场景对效果、时延、成本的需求'
        );
    }

    private static getCompatibleServiceTierSchema(protocol: 'all' | 'openai' | 'anthropic' | 'gemini'): JSONSchema7 {
        // compatible 通道对服务等级采取透传策略：常见值仅作自动补全建议，
        // 三方端点的私有枚举值（如 MiniMax 的 default/priority、网关自定义值）允许自由填写。
        const anthropicSuggestions = [...ANTHROPIC_COMPATIBLE_SERVICE_TIERS, 'default', 'priority'];
        const suggestions =
            protocol === 'openai' ? [...OPENAI_COMPATIBLE_SERVICE_TIERS]
            : protocol === 'anthropic' ? anthropicSuggestions
            : protocol === 'gemini' ? [...GEMINI_COMPATIBLE_SERVICE_TIERS]
            : [
                    ...new Set([
                        ...OPENAI_COMPATIBLE_SERVICE_TIERS,
                        ...anthropicSuggestions,
                        ...GEMINI_COMPATIBLE_SERVICE_TIERS
                    ])
                ];
        const descriptions: Record<string, string> = {
            default: t(
                'Default service tier (OpenAI and some third-party Anthropic endpoints such as MiniMax).',
                '默认服务等级（OpenAI 及 MiniMax 等部分三方 Anthropic 端点）'
            ),
            auto: t('Let the API select the service tier automatically.', '由 API 自动选择服务等级'),
            flex: t('Flex processing tier (OpenAI or Gemini).', 'Flex 处理等级（OpenAI 或 Gemini）'),
            priority: t(
                'Priority processing tier (OpenAI, Gemini, and some third-party Anthropic endpoints such as MiniMax).',
                '优先处理等级（OpenAI、Gemini 及 MiniMax 等部分三方 Anthropic 端点）'
            ),
            fast: t(
                'Fast mode (OpenAI) — the new name of priority. GPT-6 and newer models echo service_tier=fast.',
                'Fast 模式（OpenAI）——priority 的新名称，GPT-6 及更新模型按 fast 回执'
            ),
            ultrafast: t(
                'Ultrafast mode (OpenAI) — the fastest tier, offered by GPT-6 Astra and GPT-6.1 Sol.',
                'Ultrafast 超高速模式（OpenAI）——最快等级，仅 GPT-6 Astra 与 GPT-6.1 Sol 提供'
            ),
            standard_only: t('Use only the Anthropic standard service tier.', '仅使用 Anthropic 标准服务等级'),
            unspecified: t('Use the Gemini API default service tier.', '使用 Gemini API 默认服务等级'),
            standard: t('Use the Gemini standard service tier.', '使用 Gemini 标准服务等级')
        };

        return {
            type: 'array',
            minItems: 1,
            uniqueItems: true,
            items: {
                anyOf: [
                    {
                        type: 'string',
                        enum: suggestions,
                        enumDescriptions: suggestions.map(value => descriptions[value])
                    },
                    { type: 'string' }
                ]
            },
            description: t(
                'Service tiers sent to the endpoint as-is. Common values are suggested; custom values supported by the endpoint are also allowed. The first item is the default in the model picker; omit this field to disable service tier selection.',
                '按声明原样透传给接口的服务等级。常见值已列出供选择，也可填写端点支持的自定义值。数组首项是模型选择器默认值；省略该字段可禁用服务等级选择。'
            )
        };
    }

    private static getToolCallingDescription(): string {
        return t('Whether tool calling is supported', '是否支持工具调用');
    }

    private static getImageInputDescription(): string {
        return t('Whether image input is supported', '是否支持图像输入');
    }

    private static getProviderCustomHeaderDescription(): string {
        return t(
            'Custom HTTP header configuration at the provider level, supporting ${APIKEY} placeholder replacement',
            '提供商级别的自定义HTTP头部，支持 ${APIKEY} 和 ${SESSIONID} 占位符替换'
        );
    }

    private static getModelCustomHeaderDescription(): string {
        return t(
            'Custom HTTP headers for the model, supporting ${APIKEY} placeholder replacement',
            '模型自定义HTTP头部，支持 ${APIKEY} 和 ${SESSIONID} 占位符替换'
        );
    }

    private static getProxyValueSchema(allowEmpty: boolean): JSONSchema7 {
        return {
            type: 'string',
            anyOf: [...(allowEmpty ? [{ const: '' }] : []), { const: 'noproxy' }, { pattern: PROXY_ENDPOINT_PATTERN }]
        };
    }

    private static getSynchronizedProxySchema(level: 'provider' | 'model'): JSONSchema7 {
        const isProvider = level === 'provider';
        const settingPath =
            isProvider ? 'gcmp.providerOverrides.<provider>.proxy' : 'gcmp.providerOverrides.<provider>.models[].proxy';
        const precedingPaths = `matching gcmp.machineOverrides.<provider>.models[], modelConfig.proxy, gcmp.machineOverrides.<provider>.proxy${isProvider ? ', and matching gcmp.providerOverrides.<provider>.models[]' : ''}`;
        const precedingPathsZh = `匹配的 gcmp.machineOverrides.<provider>.models[]、modelConfig.proxy、gcmp.machineOverrides.<provider>.proxy${isProvider ? ' 和 gcmp.providerOverrides.<provider>.models[]' : ''}`;
        return {
            ...this.getProxyValueSchema(true),
            description: t(
                `${settingPath} is a synchronized ${level}-level proxy fallback evaluated after ${precedingPaths}. Credentials in the URL are masked in logs. Protocol is optional for host:port values such as 127.0.0.1:7890. Use "noproxy" to bypass configured and system proxies.`,
                `${settingPath} 是会参与设置同步的${isProvider ? '提供商' : '模型'}级代理回退，其优先级低于${precedingPathsZh}。URL 中的凭据将在日志中脱敏；127.0.0.1:7890 等 host:port 可省略协议。填写“noproxy”可绕过已配置代理和系统代理。`
            )
        };
    }

    private static getCustomHeaderDescription(): string {
        return t(
            'Custom HTTP header configuration, supporting ${APIKEY} placeholder replacement',
            '自定义HTTP头部配置，支持 ${APIKEY} 和 ${SESSIONID} 占位符替换'
        );
    }

    private static getHttpHeaderValueDescription(): string {
        return t('HTTP header value; null removes the same built-in header', 'HTTP头部值；null 表示删除同名内置头部');
    }

    private static getCustomHeaderValueSchema(): JSONSchema7 {
        return {
            anyOf: [{ type: 'string' }, { type: 'null' }],
            description: this.getHttpHeaderValueDescription()
        };
    }

    private static getExtraBodyDescription(optional: boolean = false): string {
        return optional ?
                t('Extra request body parameters (optional)', '额外的请求体参数（可选）')
            :   t(
                    'Extra request body parameters merged into the API request body',
                    '额外的请求体参数，将在API请求中合并到请求体中'
                );
    }

    private static getExtraBodyValueDescription(): string {
        return t('Value for an extra request body parameter', '额外的请求体参数值');
    }

    /**
     * 构建 tokenPricing 字段的 JSON Schema。
     *
     * 顶层支持三种形式：
     * - 对象：canonical 形式，包含 pricing / tiers 等
     * - 双币映射：{ USD: [...], RMB: [...] }
     * - 数组：简写形式 [input, output, cacheRead?, cacheWrite?]（2~4 项）
     *
     * 运行时会通过 normalizeTokenPricing() 统一归一化为对象。
     */
    private static getTokenPricingSchema(): JSONSchema7 {
        const pricingArraySchema: JSONSchema7 = {
            type: 'array',
            description: t(
                'Shorthand token pricing as [inputPrice, outputPrice, cacheReadPrice?, cacheWritePrice?] (USD per million tokens). Supports 2 to 4 numeric elements.',
                'Token 定价简写形式：[inputPrice, outputPrice, cacheReadPrice?, cacheWritePrice?]（USD/百万 token）。支持 2~4 项数字。'
            ),
            minItems: 2,
            maxItems: 4,
            items: {
                type: 'number',
                minimum: 0
            }
        };

        const dualCurrencyPricingSchema: JSONSchema7 = {
            type: 'object',
            description: t(
                'Dual-currency pricing map: USD is used as the main price, RMB is kept for auxiliary display.',
                '双币映射：USD 为主价格，RMB 为辅助显示价格。'
            ),
            additionalProperties: false,
            anyOf: [{ required: ['USD'] }, { required: ['RMB'] }],
            properties: {
                USD: {
                    type: 'array',
                    description: t(
                        'USD price array: [inputPrice, outputPrice, cacheReadPrice?, cacheWritePrice?].',
                        'USD 价格数组：[inputPrice, outputPrice, cacheReadPrice?, cacheWritePrice?]。'
                    ),
                    minItems: 2,
                    maxItems: 4,
                    items: { type: 'number', minimum: 0 }
                },
                RMB: {
                    type: 'array',
                    description: t(
                        'RMB price array: [inputPrice, outputPrice, cacheReadPrice?, cacheWritePrice?].',
                        'RMB 价格数组：[inputPrice, outputPrice, cacheReadPrice?, cacheWritePrice?]。'
                    ),
                    minItems: 2,
                    maxItems: 4,
                    items: { type: 'number', minimum: 0 }
                }
            }
        };

        const tierPricingSchema: JSONSchema7 = {
            description: t(
                'Pricing for this tier: array shorthand (USD), dual-currency map, or numeric multiplier relative to the top-level static single-tier pricing.',
                '该 tier 的定价输入：数组简写（USD）、双币映射，或数值倍率（相对顶层静态单档）。'
            ),
            oneOf: [
                {
                    type: 'array',
                    description: t(
                        'Original array shorthand input for this tier (USD). Format: [inputPrice, outputPrice, cacheReadPrice?, cacheWritePrice?].',
                        '该 tier 的原始数组简写输入（USD）。格式：[inputPrice, outputPrice, cacheReadPrice?, cacheWritePrice?]。'
                    ),
                    minItems: 2,
                    maxItems: 4,
                    items: { type: 'number', minimum: 0 }
                },
                {
                    type: 'object',
                    description: t(
                        'Dual-currency pricing for this tier: USD is the main price and RMB is for auxiliary display.',
                        '该 tier 的双币映射：USD 为主价格，RMB 为辅助显示价格。'
                    ),
                    additionalProperties: false,
                    anyOf: [{ required: ['USD'] }, { required: ['RMB'] }],
                    properties: {
                        USD: {
                            type: 'array',
                            description: t(
                                'USD price array: [inputPrice, outputPrice, cacheReadPrice?, cacheWritePrice?].',
                                'USD 价格数组：[inputPrice, outputPrice, cacheReadPrice?, cacheWritePrice?]。'
                            ),
                            minItems: 2,
                            maxItems: 4,
                            items: { type: 'number', minimum: 0 }
                        },
                        RMB: {
                            type: 'array',
                            description: t(
                                'RMB price array: [inputPrice, outputPrice, cacheReadPrice?, cacheWritePrice?].',
                                'RMB 价格数组：[inputPrice, outputPrice, cacheReadPrice?, cacheWritePrice?]。'
                            ),
                            minItems: 2,
                            maxItems: 4,
                            items: { type: 'number', minimum: 0 }
                        }
                    }
                },
                {
                    type: 'number',
                    minimum: 0,
                    description: t(
                        'Multiplier relative to the top-level static single-tier pricing. 1 means the same as top-level pricing, 1.5 means all prices are multiplied by 1.5.',
                        '该 tier 相对顶层静态单档的倍率。1 表示与顶层价格相同，1.5 表示各价格乘以 1.5。'
                    )
                }
            ]
        };

        const tierObjectSchema: JSONSchema7 = {
            type: 'object',
            additionalProperties: false,
            required: ['pricing'],
            anyOf: [{ required: ['cron'] }, { required: ['serviceTier'] }, { required: ['contextSizeMin'] }],
            properties: {
                pricing: tierPricingSchema,
                cron: {
                    type: 'string',
                    pattern: '^(?:[0-9*][0-9*/,\\-]*)(?:\\s+(?:[0-9*][0-9*/,\\-]*)){4}$',
                    description: t(
                        'Cron expression (5 fields: minute hour day-of-month month day-of-week) defining when this tier is active. Defaults to all-time ("* * * * *") if omitted. Use range/wildcard to express a time window, e.g. "* 9-23 * * 1-5" = weekdays 9:00-23:59',
                        'Cron 表达式（5 字段：分 时 日 月 周），定义该档位生效时段。缺省为全时段（"* * * * *"）。用范围/通配表达时间窗口，如 "* 9-23 * * 1-5" = 工作日 9:00-23:59'
                    )
                },
                timezone: {
                    type: 'string',
                    description: t(
                        'IANA timezone (e.g. "Asia/Shanghai"). Defaults to Beijing time (UTC+8), since peak/off-peak pricing targets Chinese provider billing rules',
                        'IANA 时区（如 "Asia/Shanghai"）。缺省为北京时间（UTC+8），因为峰谷定价主要面向国内服务商的计费规则'
                    )
                },
                serviceTier: {
                    type: 'string',
                    description: t(
                        'Optional service tier match condition (e.g. "priority"). When set, this tier only applies when the user selects the matching service tier in the chat UI. When omitted, the tier matches by time only. Used for "per-service-tier billing" scenarios',
                        '可选的服务等级匹配条件（如 "priority"）。设置后，仅当用户在 Chat UI 选择了匹配的 serviceTier 时此 tier 才生效；缺省则仅按时间匹配。用于"按服务等级计费"场景'
                    )
                },
                contextSizeMin: {
                    type: 'number',
                    minimum: 0,
                    description: t(
                        'Optional minimum input token count. When set, this tier only applies when the actual input tokens consumed reach this value (checked against usage, not pre-allocated window). Used for "context-window tiered billing" scenarios',
                        '可选的最小 input token 数。设置后，仅当实际消耗的 input token 数达到此值时该 tier 才生效（与 usage 对比，而非预分配窗口）。用于"按上下文大小阶梯计费"场景'
                    )
                }
            }
        };

        const canonicalObjectSchema: JSONSchema7 = {
            type: 'object',
            description: t(
                'Canonical token pricing object for client-side cost estimation and model picker display. Object form is normalized as { pricing, tiers? } and all prices are expressed through pricing arrays or dual-currency maps.',
                'canonical tokenPricing 对象形式，用于客户端成本估算和模型选择器展示。对象形式统一为 { pricing, tiers? }，所有价格均通过 pricing 数组或双币映射表达。'
            ),
            additionalProperties: false,
            required: ['pricing'],
            properties: {
                pricing: {
                    description: t(
                        'Original array shorthand input or dual-currency map. Array format: [inputPrice, outputPrice, cacheReadPrice?, cacheWritePrice?] (USD). Dual-currency format: { USD: [...], RMB: [...] }.',
                        '原始数组简写输入或双币映射。数组格式：[inputPrice, outputPrice, cacheReadPrice?, cacheWritePrice?]（USD）。双币映射格式：{ "USD": [...], "RMB": [...] }。'
                    ),
                    oneOf: [pricingArraySchema, dualCurrencyPricingSchema]
                },
                tiers: {
                    type: 'array',
                    description: t(
                        'Peak/off-peak pricing tiers. The first matching tier takes effect. If no tier matches, the static single-tier prices above are used. Each tier must include at least one matching condition (cron/serviceTier/contextSizeMin). Tier prices must be defined entirely through pricing.',
                        '峰谷分档定价。首个命中条件的 tier 生效。若无 tier 命中，回退到上方的静态单档。每个 tier 必须包含至少一个匹配条件（cron/serviceTier/contextSizeMin）。tier 价格必须全部通过 pricing 定义。'
                    ),
                    items: tierObjectSchema
                }
            }
        };

        const dualCurrencyTopLevelSchema: JSONSchema7 = {
            ...dualCurrencyPricingSchema,
            description: t(
                'Dual-currency shorthand: { USD: [...], RMB: [...] }. USD is used as the main price and RMB is kept for auxiliary display.',
                '双币映射简写：{ "USD": [...], "RMB": [...] }。USD 为主价格，RMB 为辅助显示。'
            )
        };

        const arraySchema: JSONSchema7 = {
            ...pricingArraySchema,
            description: t(
                'Shorthand token pricing as [inputPrice, outputPrice, cacheReadPrice?, cacheWritePrice?] (USD per million tokens). Supports 2 to 4 numeric elements. Equivalent to the object form without tiers.',
                'Token 定价简写形式：[inputPrice, outputPrice, cacheReadPrice?, cacheWritePrice?]（USD/百万 token）。支持 2~4 项数字。等价于不含 tiers 的对象形式。'
            )
        };

        return {
            oneOf: [canonicalObjectSchema, dualCurrencyTopLevelSchema, arraySchema]
        };
    }

    private static getIncludeThinkingDescription(): string {
        return t(
            'Whether to include thinking content (deprecated; this parameter has been removed)',
            '是否包含思考内容（已弃用，此参数已移除）'
        );
    }

    private static getIncludeThinkingDeprecationMessage(): string {
        return t(
            'includeThinking has been deprecated and is no longer supported',
            'includeThinking 已被弃用，此参数不再被支持'
        );
    }

    private static getOutputThinkingDescription(): string {
        return t(
            'Whether to output thinking content (deprecated; this parameter has been removed)',
            '是否输出思考内容（已弃用，此参数已移除）'
        );
    }

    private static getOutputThinkingDeprecationMessage(): string {
        return t(
            'outputThinking has been deprecated and is no longer supported',
            'outputThinking 已被弃用，此参数不再被支持'
        );
    }

    private static getSdkModeEnumDescriptions(): string[] {
        return [
            t(
                'OpenAI SDK standard mode, using the official OpenAI SDK for request/response handling',
                'OpenAI SDK 标准模式，使用官方 OpenAI SDK 进行请求响应处理'
            ),
            t(
                "OpenAI SSE compatible mode, using the extension's built-in SSE parser for streaming responses",
                'OpenAI SSE 兼容模式，使用插件内实现的SSE解析逻辑进行流式响应处理'
            ),
            t(
                'OpenAI Responses API mode, using the Responses API for request/response handling',
                'OpenAI Responses API 模式，使用 Responses API 进行请求响应处理'
            ),
            t(
                'Anthropic SDK standard mode, using the official Anthropic SDK for request/response handling',
                'Anthropic SDK 标准模式，使用官方 Anthropic SDK 进行请求响应处理'
            ),
            t(
                'Gemini SSE mode, using the Gemini GenerateContent streaming API',
                'Gemini SSE 模式，使用 Gemini GenerateContent 流式 API'
            )
        ];
    }

    private static getThinkingEnumDescriptions(): string[] {
        return [
            t(
                'Force thinking off; the model does not output chain-of-thought content',
                '强制关闭深度思考能力，模型不输出思维链内容'
            ),
            t(
                'Force thinking on; the model always outputs chain-of-thought content',
                '强制开启深度思考能力，模型强制输出思维链内容'
            ),
            t('Let the model decide whether deep thinking is needed', '模型自行判断是否需要进行深度思考'),
            t('Adapt the thinking mode automatically based on the context', '模型根据上下文自适应调整深度思考模式')
        ];
    }

    private static getThinkingFormatEnumDescriptions(): string[] {
        return [
            t('Boolean format: { enable_thinking: true/false }', '使用布尔值格式: { enable_thinking: true/false }'),
            t(
                "Boolean format (none only): only pass { enable_thinking: false } when reasoningEffort is 'none'",
                '仅当 reasoningEffort 为 none 时传递布尔值 { enable_thinking: false }，其余情况忽略'
            ),
            t(
                "Object format: { thinking: { type: 'enabled' | 'disabled' } }",
                "使用对象格式: { thinking: { type: 'enabled' | 'disabled' } }"
            ),
            t(
                "Object format (none only): only pass { thinking: { type: 'disabled' } } when reasoningEffort is 'none'",
                '仅当 reasoningEffort 为 none 时传递 object 格式的禁用思考参数，其余情况忽略'
            ),
            t(
                "Effort format (none only): pass { reasoning_effort: 'none' } directly when reasoningEffort is 'none'",
                "当 reasoningEffort 为 none 时直接传递 { reasoning_effort: 'none' }，忽略思考参数"
            ),
            this.getEffortOnlyDescription()
        ];
    }

    private static getEffortOnlyDescription(): string {
        return t(
            'Effort-only: ignore the thinking selection and pass active reasoning levels through as-is without enabling thinking. In Anthropic mode, none/minimal still disable thinking.',
            '忽略 thinking 选项，原样传递启用档位，不自动开启 thinking；Anthropic 模式下 none/minimal 仍关闭思考。'
        );
    }

    private static getReasoningFormatEnumDescriptions(): string[] {
        return [
            t('Flat format: { reasoning_effort: "..." } (default)', '平铺格式: { reasoning_effort: "..." }（默认）'),
            t(
                "Nested format: { reasoning: { effort: '...' } } — OpenAI new nested format",
                "嵌套格式: { reasoning: { effort: '...' } } — OpenAI 新版嵌套格式"
            )
        ];
    }

    private static getReasoningEffortEnumDescriptions(): string[] {
        return [
            t('Turn thinking off and answer directly', '关闭思考，直接回答'),
            t('Turn thinking off and answer directly', '关闭思考，直接回答'),
            t('Lightweight thinking with a focus on fast responses', '轻量思考，侧重快速响应'),
            t('Balanced mode that combines speed and depth', '均衡模式，兼顾速度与深度'),
            t('Deep analysis for complex problems', '深度分析，处理复杂问题'),
            t('Maximum reasoning depth with slower response speed', '最大推理深度，速度较慢'),
            t('Absolute highest capability with no token budget limit', '绝对最高能力，对 token 消耗没有限制')
        ];
    }

    /**
     * 初始化 JSON Schema 提供者
     */
    static initialize(): void {
        if (this.fsProviderDisposable) {
            this.fsProviderDisposable.dispose();
        }

        this.schemaCtime = Date.now();
        this.schemaMtime = Date.now();

        // 清理之前注册的事件监听
        this.eventDisposables.forEach(d => d.dispose());
        this.eventDisposables = [];

        // 重建文件变更通知 emitter
        if (this.onDidChangeFileEmitter) {
            this.onDidChangeFileEmitter.dispose();
        }
        this.onDidChangeFileEmitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();

        // 注册只读文件系统提供者：让 JSON 语言服务用“文件读取”的方式获取 schema
        const provider: vscode.FileSystemProvider = {
            onDidChangeFile: this.onDidChangeFileEmitter.event,
            watch: () => new vscode.Disposable(() => undefined),
            stat: (uri: vscode.Uri) => {
                if (!this.isSchemaUri(uri)) {
                    throw vscode.FileSystemError.FileNotFound(uri);
                }
                return {
                    type: vscode.FileType.File,
                    ctime: this.schemaCtime,
                    mtime: this.schemaMtime,
                    // schema 实际是动态内容；这里给一个非 0 的 size，避免被误判为空文件
                    size: 1
                };
            },
            readDirectory: (uri: vscode.Uri) => {
                // 仅支持 root 目录
                if (
                    uri.scheme !== 'gcmp-settings' ||
                    uri.authority !== 'root' ||
                    (uri.path !== '/' && uri.path !== '')
                ) {
                    throw vscode.FileSystemError.FileNotFound(uri);
                }
                return [['schema.json', vscode.FileType.File]];
            },
            createDirectory: () => this.throwReadOnly(),
            readFile: (uri: vscode.Uri) => {
                if (!this.isSchemaUri(uri)) {
                    throw vscode.FileSystemError.FileNotFound(uri);
                }
                const schema = this.getSettingsSchema();
                const text = JSON.stringify(schema, null, 2);
                return Buffer.from(text, 'utf8');
            },
            writeFile: () => this.throwReadOnly(),
            delete: () => this.throwReadOnly(),
            rename: () => this.throwReadOnly()
        };

        this.fsProviderDisposable = vscode.workspace.registerFileSystemProvider('gcmp-settings', provider, {
            isReadonly: true,
            isCaseSensitive: true
        });

        // 监听配置变化，及时更新 schema
        this.eventDisposables.push(
            vscode.workspace.onDidChangeConfiguration(async e => {
                if (e.affectsConfiguration('gcmp')) {
                    // 先刷新 copilot 模型缓存，再更新 schema
                    await this.refreshCopilotModelsIfNeeded();
                    this.invalidateCache();
                }
            })
        );

        Logger.debug('Dynamic JSON Schema provider initialized');

        // 初始化时检查，若已配置 copilot 则刷新模型缓存后更新 schema
        this.refreshCopilotModelsIfNeeded()
            .then(() => {
                this.updateSchema();
            })
            .catch(() => {});
    }

    /**
     * 使缓存失效，触发 schema 更新
     */
    private static invalidateCache(): void {
        this.updateSchema();
    }

    /**
     * 更新 Schema
     */
    private static updateSchema(): void {
        try {
            // 配置变更是小概率事件：直接通知 VS Code 重新获取 schema 内容
            this.schemaMtime = Date.now();
            this.onDidChangeFileEmitter?.fire([
                {
                    type: vscode.FileChangeType.Changed,
                    uri: this.SCHEMA_VSCODE_URI
                }
            ]);
            Logger.info('JSON schema updated');
        } catch (error) {
            Logger.error('Failed to update JSON schema:', error);
        }
    }

    /**
     * 获取 family 字段的基础 JSON Schema
     * 用于模型配置中的 family 字段定义
     */
    private static getFamilySchema(): JSONSchema7 {
        return {
            type: 'string',
            description: t(
                'Model family identifier used to determine the editing tool mode.\nIf it is not set, the default is inferred from sdkMode:\n- anthropic → claude-sonnet-4.6\n- openai/openai-sse/openai-responses → claude-sonnet-4.6\n- gemini-sse → gemini-3-pro',
                '模型的 family 标识，用于确定编辑工具模式。\n如果未设置，将根据 sdkMode 自动推断默认值：\n- anthropic → claude-sonnet-4.6\n- openai/openai-sse/openai-responses → claude-sonnet-4.6\n- gemini-sse → gemini-3-pro'
            ),
            enum: ['claude-sonnet-4.6', 'gpt-5.2', 'gemini-3-pro'],
            enumDescriptions: [
                t(
                    'Claude-style editing tool (replace_string_in_file) - efficient, precise single replacements with multi-file support',
                    'Claude 风格编辑工具 (replace_string_in_file) - 高效精确的单次替换，支持多文件替换'
                ),
                t(
                    'GPT-5-style editing tool (apply_patch) - batch diff application with support for complex refactors',
                    'GPT-5 风格编辑工具 (apply_patch) - 批量差异应用，支持复杂重构'
                )
            ]
        };
    }

    /**
     * 获取 GCMP 配置的完整 JSON Schema
     * 为 settings.json 提供智能提示和验证
     */
    static getSettingsSchema(): JSONSchema7 {
        const providerConfigs = ConfigManager.getConfigProvider();
        const patternProperties: Record<string, JSONSchema7> = {};
        const providerKeyPattern = (key: string) => `^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
        const allProviderEntries: Record<string, string> = {}; // key -> displayName

        // 1. 内置提供商
        for (const [providerKey, config] of Object.entries(providerConfigs)) {
            allProviderEntries[providerKey] = config.displayName || providerKey;
            patternProperties[providerKeyPattern(providerKey)] = this.createProviderSchema(providerKey, config);
        }
        // Devin 的模型和端点由登录会话决定，只开放请求调度和代理设置。
        allProviderEntries.devin = 'Devin';
        patternProperties['^devin$'] = {
            type: 'object',
            additionalProperties: false,
            properties: {
                proxy: this.getSynchronizedProxySchema('provider'),
                retry: this.getProviderRetryOverrideSchema(),
                limit: this.getRateLimitSchema(),
                models: {
                    type: 'array',
                    items: {
                        type: 'object',
                        required: ['id'],
                        additionalProperties: false,
                        properties: {
                            id: { type: 'string', minLength: 1 },
                            proxy: this.getSynchronizedProxySchema('model'),
                            limit: this.getRateLimitSchema()
                        }
                    }
                }
            }
        };

        // 2. 已知提供商（aihubmix, openrouter, siliconflow 等）
        for (const [providerKey, knownConfig] of Object.entries(KnownProviders)) {
            if (!allProviderEntries[providerKey]) {
                allProviderEntries[providerKey] = knownConfig.displayName || providerKey;
                patternProperties[providerKeyPattern(providerKey)] = this.createSimpleProviderSchema(
                    knownConfig.displayName || providerKey
                );
            }
        }

        // 3. 自定义模型中的历史提供商
        // 自定义 provider 保持原始大小写，与 compatibleModelManager 运行时行为一致
        const compatibleModels = CompatibleModelManager.getModels();
        const customProvidersFromModels = new Set<string>();
        for (const model of compatibleModels) {
            const p = (model.provider || '').trim();
            const pLower = p.toLowerCase();
            if (
                p &&
                pLower !== 'compatible' &&
                !allProviderEntries[p] &&
                !this.CLI_RESERVED_PROVIDERS.includes(pLower)
            ) {
                customProvidersFromModels.add(p);
            }
        }
        for (const providerKey of Array.from(customProvidersFromModels).sort()) {
            allProviderEntries[providerKey] = t('Custom provider: {0}', '自定义提供商：{0}', providerKey);
            patternProperties[providerKeyPattern(providerKey)] = this.createCustomProviderSchema(providerKey);
        }

        // 4. Compatible 提供商自身
        if (!allProviderEntries['compatible']) {
            allProviderEntries['compatible'] = t('Compatible', '兼容');
            patternProperties['^compatible$'] = this.createSimpleProviderSchema('Compatible');
        }

        const proxyProviderEntries = { ...allProviderEntries };
        for (const [rootProviderKey, config] of Object.entries(providerConfigs)) {
            for (const model of config.models) {
                const providerKey = model.provider?.trim();
                if (providerKey && !proxyProviderEntries[providerKey]) {
                    proxyProviderEntries[providerKey] = `${config.displayName || rootProviderKey} (${providerKey})`;
                }
            }
        }

        // 生成 propertyNames（带顺序：内置 → 已知 → 自定义）
        const providerKeysOrdered = Object.keys(allProviderEntries);
        const propertyNames: JSONSchema7 = {
            type: 'string',
            description: t('Provider configuration key', '提供商配置键名'),
            enum: providerKeysOrdered,
            enumDescriptions: providerKeysOrdered.map(k => allProviderEntries[k])
        };
        const proxyProviderKeysOrdered = Object.keys(proxyProviderEntries);
        const proxyPropertyNames: JSONSchema7 = {
            type: 'string',
            description: t(
                'Case-sensitive proxy provider key; it must exactly match the model or built-in provider ID.',
                '区分大小写的代理提供商键名；必须与模型或内置 Provider ID 完全一致。'
            ),
            enum: proxyProviderKeysOrdered,
            enumDescriptions: proxyProviderKeysOrdered.map(k => proxyProviderEntries[k])
        };

        // 获取兼容模型可用的提供商 ID。
        const { providerIds } = this.getAllAvailableProviders();

        return {
            $schema: 'http://json-schema.org/draft-07/schema#',
            $id: this.SCHEMA_URI,
            title: 'GCMP Configuration Schema',
            description: t(
                'Schema for GCMP configuration with dynamic model ID suggestions',
                '带动态模型 ID 提示的 GCMP 配置 Schema'
            ),
            // type: 'object', // 不声明预期对象，部分用户使用个性化配置存储其他结构内容
            properties: {
                'gcmp.providerOverrides': {
                    type: 'object',
                    description: t(
                        'Provider configuration overrides. Lets you override provider-level baseUrl and model configuration, add new models, or override parameters for existing models.',
                        '提供商配置覆盖。允许覆盖提供商的baseUrl和模型配置，支持添加新模型或覆盖现有模型的参数。'
                    ),
                    patternProperties,
                    propertyNames
                },
                'gcmp.machineOverrides': {
                    type: 'object',
                    description: t(
                        'Machine-specific overrides keyed by case-sensitive provider ID. Each key must exactly match the model or built-in provider ID. Currently supports an optional provider proxy or model-specific proxies. These values are not synchronized across machines.',
                        '按区分大小写的 Provider ID 配置机器专属覆盖，键名必须与模型或内置 Provider ID 完全一致。目前支持配置 Provider 级代理或模型级代理，且不会在机器间同步。'
                    ),
                    propertyNames: proxyPropertyNames,
                    additionalProperties: {
                        type: 'object',
                        minProperties: 1,
                        properties: {
                            proxy: {
                                ...this.getProxyValueSchema(true),
                                description: t(
                                    'Provider-level proxy URL for this machine. Use "noproxy" to bypass configured and system proxies.',
                                    '当前机器的 Provider 级代理地址。填写“noproxy”可绕过已配置代理和系统代理。'
                                )
                            },
                            models: {
                                type: 'array',
                                minItems: 1,
                                description: t(
                                    'Model-specific proxy overrides for this machine.',
                                    '当前机器的模型级代理覆盖。'
                                ),
                                items: {
                                    type: 'object',
                                    properties: {
                                        id: {
                                            type: 'string',
                                            minLength: 1,
                                            description: t('Model ID', '模型 ID')
                                        },
                                        proxy: {
                                            ...this.getProxyValueSchema(false),
                                            description: t(
                                                'Model-level proxy URL for this machine. Use "noproxy" to bypass configured and system proxies.',
                                                '当前机器的模型级代理地址。填写“noproxy”可绕过已配置代理和系统代理。'
                                            )
                                        }
                                    },
                                    required: ['id', 'proxy'],
                                    additionalProperties: false
                                }
                            }
                        },
                        additionalProperties: false
                    }
                },
                'gcmp.compatibleModels': {
                    type: 'array',
                    description: t(
                        'Custom model configuration for the Compatible Provider.',
                        'Compatible Provider 的自定义模型配置。'
                    ),
                    default: [],
                    items: {
                        type: 'object',
                        properties: {
                            id: {
                                type: 'string',
                                description: t('Model ID', '模型ID'),
                                minLength: 1
                            },
                            name: {
                                type: 'string',
                                description: t('Model display name', '模型显示名称'),
                                minLength: 1
                            },
                            tooltip: {
                                type: 'string',
                                description: t('Model description', '模型描述')
                            },
                            provider: {
                                description: t(
                                    'Model provider identifier. Select an existing provider ID from the dropdown, or enter a new ID to create a custom provider.',
                                    '模型提供商标识符。从下拉列表选择现有提供商ID，或输入新ID创建自定义提供商。'
                                ),
                                allOf: [
                                    {
                                        anyOf: [
                                            {
                                                type: 'string',
                                                enum: providerIds,
                                                description: t('Select an existing provider ID', '选择现有提供商ID')
                                            },
                                            {
                                                type: 'string',
                                                minLength: 3,
                                                maxLength: 100,
                                                pattern: '^[a-zA-Z0-9_-]+$',
                                                description: t(
                                                    'Create a new custom provider ID (letters, numbers, underscores, and hyphens are allowed)',
                                                    '新增自定义提供商ID（允许字母、数字、下划线、连字符）'
                                                )
                                            }
                                        ]
                                    },
                                    {
                                        not: {
                                            anyOf: [{ const: 'codex' }, { const: 'grok' }]
                                        },
                                        errorMessage: t(
                                            '"codex" and "grok" are CLI-only providers and cannot be used in custom models',
                                            '"codex" 和 "grok" 为 CLI 专用提供商，不可在自定义模型中使用'
                                        )
                                    }
                                ]
                            },
                            sdkMode: {
                                type: 'string',
                                enum: ['openai', 'openai-sse', 'openai-responses', 'anthropic', 'gemini-sse'],
                                enumDescriptions: this.getSdkModeEnumDescriptions(),
                                description: t('SDK mode defaults to openai.', 'SDK模式默认为 openai。'),
                                default: 'openai'
                            },
                            baseUrl: {
                                type: 'string',
                                description: t('API base URL', 'API基础URL'),
                                format: 'uri'
                            },
                            modelsEndpoint: {
                                type: 'string',
                                description: t(
                                    'Custom models endpoint path (optional).\nUsed to replace the default /models path appended to baseUrl when fetching the model list.\n- Relative path (for example /v4/models): concatenated with baseUrl\n- Full URL (for example https://api.example.com/v4/models): used directly as the request URL',
                                    '自定义模型列表端点路径（可选）。\n用于在"获取模型"时替换默认附加到 baseUrl 后的 /models 路径。\n- 相对路径（如 /v4/models）：与 baseUrl 拼接使用\n- 完整 URL（如 https://api.example.com/v4/models）：直接作为请求地址'
                                )
                            },
                            model: {
                                type: 'string',
                                description: t(
                                    'Model name used in API requests (optional; defaults to the model ID)',
                                    'API请求时使用的模型名称（可选，默认使用模型ID）'
                                )
                            },
                            maxInputTokens: {
                                type: 'number',
                                description: t(
                                    'Maximum number of input tokens (input + output = context)',
                                    '最大输入Token数（input + output = context）'
                                ),
                                minimum: 128
                            },
                            maxOutputTokens: {
                                type: 'number',
                                description: t('Maximum number of output tokens', '最大输出token数量'),
                                minimum: 8
                            },
                            useInstructions: {
                                type: 'boolean',
                                description: this.getUseInstructionsDescription(),
                                default: false
                            },
                            useRoleDeveloper: {
                                type: 'boolean',
                                description: this.getUseRoleDeveloperDescription(),
                                default: false
                            },
                            useWebSocket: {
                                type: 'boolean',
                                description: t('Use WebSocket (experimental)', '使用 WebSocket（实验性）'),
                                default: false
                            },
                            cacheTtl: this.getCacheTtlSchema(),
                            webSearchTool: {
                                oneOf: [
                                    {
                                        type: 'boolean',
                                        description: this.getAnthropicWebSearchDescription(),
                                        default: false
                                    },
                                    {
                                        type: 'object',
                                        description: t(
                                            'Detailed configuration for the web_search tool',
                                            'web_search 工具的详细配置'
                                        ),
                                        properties: {
                                            maxUses: { type: 'integer', minimum: 1, default: 5 },
                                            allowedDomains: {
                                                type: 'array',
                                                items: { type: 'string', minLength: 1 },
                                                uniqueItems: true
                                            },
                                            blockedDomains: {
                                                type: 'array',
                                                items: { type: 'string', minLength: 1 },
                                                uniqueItems: true
                                            },
                                            userLocation: {
                                                type: 'object',
                                                properties: {
                                                    city: { type: 'string', minLength: 1 },
                                                    region: { type: 'string', minLength: 1 },
                                                    country: { type: 'string', minLength: 1 },
                                                    timezone: { type: 'string', minLength: 1 }
                                                },
                                                additionalProperties: false
                                            }
                                        },
                                        additionalProperties: false
                                    }
                                ],
                                description: this.getAnthropicWebSearchDescription()
                            },
                            nativeTools: this.getNativeToolsArraySchema(),
                            family: this.getFamilySchema(),
                            thinking: {
                                type: 'array',
                                items: {
                                    type: 'string',
                                    enum: ['disabled', 'enabled', 'auto', 'adaptive'],
                                    enumDescriptions: this.getThinkingEnumDescriptions()
                                },
                                description: this.getThinkingDescription()
                            },
                            thinkingFormat: {
                                type: 'string',
                                enum: [
                                    'boolean',
                                    'boolean-none',
                                    'object',
                                    'object-none',
                                    'effort-none',
                                    'effort-only'
                                ],
                                enumDescriptions: this.getThinkingFormatEnumDescriptions(),
                                default: 'boolean',
                                description: this.getThinkingFormatDescription(true)
                            },
                            reasoningFormat: {
                                type: 'string',
                                enum: ['flat', 'nested'],
                                enumDescriptions: this.getReasoningFormatEnumDescriptions(),
                                default: 'flat',
                                description: t(
                                    'Format of the reasoning parameter in API requests (only effective for openai/openai-sse)',
                                    'API请求中 reasoning 参数的格式（仅 openai/openai-sse 模式生效）'
                                )
                            },
                            reasoningEffort: {
                                type: 'array',
                                items: {
                                    type: 'string',
                                    enum: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
                                    enumDescriptions: this.getReasoningEffortEnumDescriptions()
                                },
                                description: this.getReasoningEffortDescription()
                            },
                            reasoningDefault: {
                                type: 'string',
                                enum: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
                                enumDescriptions: this.getReasoningEffortEnumDescriptions(),
                                description: t(
                                    'Default reasoning effort. When specified, it overrides the "medium-first / first-item" rule as the default value of reasoningEffort. The value should be included in the reasoningEffort array.',
                                    '默认推理强度。指定时将覆盖“medium 优先 / 数组首项”规则，作为 reasoningEffort 的默认值。该值应包含在 reasoningEffort 数组中。'
                                )
                            },
                            contextSize: {
                                type: 'array',
                                items: {
                                    type: 'integer',
                                    minimum: 1,
                                    description: t(
                                        'Optional context window size (in tokens)',
                                        '单个可选上下文窗口大小（token）'
                                    )
                                },
                                uniqueItems: true,
                                description: t(
                                    'List of context window size options, determining the selectable values and default in the model picker in order. Commonly used for 200K / 400K / full window switching.',
                                    '上下文窗口调节选项列表，按顺序决定模型 picker 的可选值和默认值，常用于 200K / 400K / 满窗口切换'
                                )
                            },
                            serviceTier: this.getCompatibleServiceTierSchema('all'),
                            capabilities: {
                                type: 'object',
                                properties: {
                                    toolCalling: {
                                        type: 'boolean',
                                        description: this.getToolCallingDescription()
                                    },
                                    imageInput: {
                                        type: 'boolean',
                                        description: this.getImageInputDescription()
                                    }
                                },
                                required: ['toolCalling', 'imageInput']
                            },
                            customHeader: {
                                type: 'object',
                                description: this.getCustomHeaderDescription(),
                                additionalProperties: {
                                    ...this.getCustomHeaderValueSchema()
                                }
                            },
                            proxy: {
                                ...this.getProxyValueSchema(true),
                                description: t(
                                    'Proxy server URL for API requests (optional). Credentials in the URL will be masked in logs. Protocol is optional for host:port values such as 127.0.0.1:7890. Use "noproxy" to bypass both configured and system proxies.',
                                    'API 请求的代理服务器地址（可选）。URL 中的凭据将在日志中被脱敏。像 127.0.0.1:7890 这样的 host:port 可省略协议。填写“noproxy”可显式绕过已配置代理和系统代理。'
                                )
                            },
                            extraBody: {
                                type: 'object',
                                description: this.getExtraBodyDescription(),
                                additionalProperties: {
                                    description: this.getExtraBodyValueDescription()
                                }
                            },
                            tokenPricing: this.getTokenPricingSchema(),
                            limit: this.getRateLimitSchema(),
                            includeThinking: {
                                type: 'boolean',
                                description: this.getIncludeThinkingDescription(),
                                deprecationMessage: this.getIncludeThinkingDeprecationMessage()
                            },
                            outputThinking: {
                                type: 'boolean',
                                description: this.getOutputThinkingDescription(),
                                deprecationMessage: this.getOutputThinkingDeprecationMessage()
                            }
                        },
                        required: ['id', 'name', 'provider', 'maxInputTokens', 'maxOutputTokens', 'capabilities'],
                        allOf: [
                            {
                                if: {
                                    properties: { sdkMode: { const: 'anthropic' } },
                                    required: ['sdkMode']
                                },
                                then: {
                                    properties: {
                                        serviceTier: this.getCompatibleServiceTierSchema('anthropic')
                                    }
                                },
                                else: {
                                    if: {
                                        properties: { sdkMode: { const: 'gemini-sse' } },
                                        required: ['sdkMode']
                                    },
                                    then: {
                                        required: ['baseUrl'],
                                        properties: {
                                            serviceTier: this.getCompatibleServiceTierSchema('gemini')
                                        }
                                    },
                                    else: {
                                        properties: {
                                            serviceTier: this.getCompatibleServiceTierSchema('openai')
                                        }
                                    }
                                }
                            },
                            {
                                // cacheTtl 仅对 anthropic 生效，其余模式已配置时标红警告
                                if: {
                                    properties: { sdkMode: { const: 'anthropic' } },
                                    required: ['sdkMode']
                                },
                                then: {
                                    properties: {
                                        cacheTtl: this.getCacheTtlSchema()
                                    }
                                },
                                else: {
                                    properties: {
                                        cacheTtl: {
                                            deprecationMessage: t(
                                                'cacheTtl is only effective for anthropic SDK mode',
                                                'cacheTtl 仅对 anthropic SDK 模式生效'
                                            )
                                        }
                                    }
                                }
                            },
                            {
                                // endpoint 仅对 openai / openai-sse / openai-responses 生效
                                // anthropic 不提示，且已配置时标红警告
                                if: {
                                    anyOf: [
                                        { not: { required: ['sdkMode'] } },
                                        {
                                            properties: {
                                                sdkMode: { enum: ['openai', 'openai-sse', 'openai-responses'] }
                                            },
                                            required: ['sdkMode']
                                        }
                                    ]
                                },
                                then: {
                                    properties: {
                                        endpoint: {
                                            type: 'string',
                                            description: t(
                                                'Custom API endpoint path (optional).\nUsed to replace the default path appended to baseUrl (such as /chat/completions or /responses).\n- Relative path (for example /custom/path): concatenated with baseUrl\n- Full URL: used directly as the request URL\nOnly effective for openai, openai-sse, and openai-responses modes',
                                                '自定义 API 端点路径（可选）。\n用于替换默认附加到 baseUrl 后的路径（如 /chat/completions、/responses）。\n- 相对路径（如 /custom/path）：与 baseUrl 拼接使用\n- 完整 URL：直接填写完整的地址作为请求地址\n仅对 openai、openai-sse、openai-responses 模式生效'
                                            )
                                        }
                                    }
                                },
                                else: {
                                    properties: {
                                        endpoint: {
                                            deprecationMessage: t(
                                                'endpoint is only effective for openai, openai-sse, and openai-responses modes',
                                                'endpoint 仅对 openai、openai-sse、openai-responses 模式生效'
                                            )
                                        }
                                    }
                                }
                            },
                            {
                                // useInstructions 仅对 openai-responses 生效
                                if: {
                                    properties: {
                                        sdkMode: { const: 'openai-responses' }
                                    },
                                    required: ['sdkMode']
                                },
                                then: {
                                    properties: {
                                        useWebSocket: { type: 'boolean', default: false },
                                        useInstructions: {
                                            type: 'boolean',
                                            description: this.getUseInstructionsDescription(),
                                            default: false
                                        },
                                        useRoleDeveloper: {
                                            type: 'boolean',
                                            description: this.getUseRoleDeveloperDescription(),
                                            default: false
                                        }
                                    }
                                },
                                else: {
                                    properties: {
                                        useWebSocket: false,
                                        useInstructions: {
                                            deprecationMessage: t(
                                                'useInstructions is only effective for openai-responses mode',
                                                'useInstructions 仅对 openai-responses 模式生效'
                                            )
                                        },
                                        useRoleDeveloper: {
                                            deprecationMessage: t(
                                                'useRoleDeveloper is only effective for openai-responses mode',
                                                'useRoleDeveloper 仅对 openai-responses 模式生效'
                                            )
                                        }
                                    }
                                }
                            },
                            {
                                // webSearchTool 对 anthropic 和 openai-responses 均生效
                                if: {
                                    anyOf: [
                                        { properties: { sdkMode: { const: 'anthropic' } }, required: ['sdkMode'] },
                                        {
                                            properties: { sdkMode: { const: 'openai-responses' } },
                                            required: ['sdkMode']
                                        }
                                    ]
                                },
                                then: {
                                    properties: {
                                        webSearchTool: {
                                            oneOf: [
                                                {
                                                    type: 'boolean',
                                                    description: this.getAnthropicWebSearchEnabledDescription(),
                                                    default: false
                                                },
                                                {
                                                    type: 'object',
                                                    properties: {
                                                        maxUses: { type: 'integer', minimum: 1, default: 5 },
                                                        allowedDomains: {
                                                            type: 'array',
                                                            items: { type: 'string', minLength: 1 },
                                                            uniqueItems: true
                                                        },
                                                        blockedDomains: {
                                                            type: 'array',
                                                            items: { type: 'string', minLength: 1 },
                                                            uniqueItems: true
                                                        },
                                                        userLocation: {
                                                            type: 'object',
                                                            properties: {
                                                                city: { type: 'string', minLength: 1 },
                                                                region: { type: 'string', minLength: 1 },
                                                                country: { type: 'string', minLength: 1 },
                                                                timezone: { type: 'string', minLength: 1 }
                                                            },
                                                            additionalProperties: false
                                                        }
                                                    },
                                                    additionalProperties: false
                                                }
                                            ]
                                        },
                                        nativeTools: this.getNativeToolsArraySchemaEnabled()
                                    }
                                },
                                else: {
                                    properties: {
                                        webSearchTool: {
                                            deprecationMessage: t(
                                                'webSearchTool is only effective for anthropic and openai-responses modes',
                                                'webSearchTool 仅对 anthropic 和 openai-responses 模式生效'
                                            )
                                        },
                                        nativeTools: {
                                            deprecationMessage: t(
                                                'nativeTools is only effective for anthropic and openai-responses modes',
                                                'nativeTools 仅对 anthropic 和 openai-responses 模式生效'
                                            )
                                        }
                                    }
                                }
                            },
                            {
                                // thinkingFormat / reasoningFormat 其他值仅对 openai/openai-sse 生效（effort-only 对所有模式生效）
                                if: {
                                    anyOf: [
                                        { not: { required: ['sdkMode'] } },
                                        {
                                            properties: {
                                                sdkMode: { enum: ['openai', 'openai-sse'] }
                                            },
                                            required: ['sdkMode']
                                        }
                                    ]
                                },
                                then: {
                                    properties: {
                                        thinkingFormat: {
                                            type: 'string',
                                            enum: [
                                                'boolean',
                                                'boolean-none',
                                                'object',
                                                'object-none',
                                                'effort-none',
                                                'effort-only'
                                            ],
                                            enumDescriptions: this.getThinkingFormatEnumDescriptions(),
                                            default: 'boolean',
                                            description: this.getThinkingFormatDescription()
                                        },
                                        reasoningFormat: {
                                            type: 'string',
                                            enum: ['flat', 'nested'],
                                            enumDescriptions: this.getReasoningFormatEnumDescriptions(),
                                            default: 'flat',
                                            description: t(
                                                'Format of the reasoning parameter in API requests',
                                                'API请求中 reasoning 参数的格式'
                                            )
                                        }
                                    }
                                },
                                else: {
                                    if: {
                                        anyOf: [
                                            {
                                                properties: { sdkMode: { const: 'openai-responses' } },
                                                required: ['sdkMode']
                                            },
                                            {
                                                properties: { sdkMode: { const: 'anthropic' } },
                                                required: ['sdkMode']
                                            }
                                        ]
                                    },
                                    then: {
                                        properties: {
                                            thinkingFormat: {
                                                type: 'string',
                                                enum: ['effort-only'],
                                                enumDescriptions: [this.getEffortOnlyDescription()],
                                                description: this.getThinkingFormatDescription()
                                            }
                                        }
                                    },
                                    else: {
                                        properties: {
                                            thinkingFormat: {
                                                deprecationMessage: t(
                                                    'thinkingFormat is only effective for openai/openai-sse modes (effort-only works in all modes)',
                                                    'thinkingFormat 仅对 openai/openai-sse 模式生效（effort-only 对所有模式生效）'
                                                )
                                            },
                                            reasoningFormat: {
                                                deprecationMessage: t(
                                                    'reasoningFormat is only effective for openai and openai-sse modes',
                                                    'reasoningFormat 仅对 openai 和 openai-sse 模式生效'
                                                )
                                            }
                                        }
                                    }
                                }
                            },
                            {
                                if: {
                                    properties: {
                                        sdkMode: { const: 'gemini-sse' }
                                    },
                                    required: ['sdkMode']
                                },
                                then: {
                                    properties: {
                                        family: {
                                            type: 'string',
                                            description: t(
                                                'Model family identifier. Default for gemini-sse mode: gemini-3-pro',
                                                '模型的 family 标识。gemini-sse 模式默认: gemini-3-pro'
                                            ),
                                            default: 'gemini-3-pro',
                                            enum: ['gemini-3-pro'],
                                            enumDescriptions: [
                                                t('Gemini-style editing tool family', 'Gemini 风格编辑工具系列')
                                            ]
                                        }
                                    }
                                }
                            },
                            {
                                // family 条件建议：根据 sdkMode 推荐默认值
                                // anthropic 模式推荐 claude-sonnet-4.6
                                if: {
                                    properties: {
                                        sdkMode: { const: 'anthropic' }
                                    },
                                    required: ['sdkMode']
                                },
                                then: {
                                    properties: {
                                        family: {
                                            type: 'string',
                                            description: t(
                                                'Model family identifier. Default for anthropic mode: claude-sonnet-4.6\nClaude-style editing tool (replace_string_in_file) - efficient, precise single replacements',
                                                '模型的 family 标识。anthropic 模式默认: claude-sonnet-4.6\nClaude 风格编辑工具 (replace_string_in_file) - 高效精确的单次替换'
                                            ),
                                            default: 'claude-sonnet-4.6',
                                            enum: ['claude-sonnet-4.6', 'gpt-5.2'],
                                            enumDescriptions: [
                                                t(
                                                    'Claude-style editing tool (replace_string_in_file) - recommended',
                                                    'Claude 风格编辑工具 (replace_string_in_file) - 推荐'
                                                ),
                                                t(
                                                    'GPT-5-style editing tool (apply_patch)',
                                                    'GPT-5 风格编辑工具 (apply_patch)'
                                                )
                                            ]
                                        }
                                    }
                                }
                            },
                            {
                                // openai/openai-sse/openai-responses 模式（默认）
                                if: {
                                    anyOf: [
                                        { not: { required: ['sdkMode'] } },
                                        {
                                            properties: {
                                                sdkMode: { enum: ['openai', 'openai-sse', 'openai-responses'] }
                                            },
                                            required: ['sdkMode']
                                        }
                                    ]
                                },
                                then: {
                                    properties: {
                                        family: {
                                            type: 'string',
                                            description: t(
                                                'Model family identifier.\nDefault for openai/openai-sse/openai-responses modes: claude-sonnet-4.6\nClaude-style editing tool (replace_string_in_file) - efficient, precise single replacements',
                                                '模型的 family 标识。\nopenai/openai-sse/openai-responses 模式默认: claude-sonnet-4.6\nClaude 风格编辑工具 (replace_string_in_file) - 高效精确的单次替换'
                                            ),
                                            enum: ['claude-sonnet-4.6', 'gpt-5.2'],
                                            enumDescriptions: [
                                                t(
                                                    'Claude-style editing tool (replace_string_in_file) - recommended',
                                                    'Claude 风格编辑工具 (replace_string_in_file) - 推荐'
                                                ),
                                                t(
                                                    'GPT-5-style editing tool (apply_patch) - batch diff application',
                                                    'GPT-5 风格编辑工具 (apply_patch) - 批量差异应用'
                                                )
                                            ]
                                        }
                                    }
                                }
                            }
                        ]
                    }
                },
                // Commit 模型选择：保存 provider + model
                'gcmp.commit.model': this.getCommitModelSchema(),
                // Vision 模型选择：保存 provider + model
                'gcmp.vision.model': this.getVisionModelSchema()
            },
            additionalProperties: true,
            definitions: {
                usageComputedField: this.createUsageComputedFieldSchema()
            }
        };
    }

    /**
     * 为特定提供商创建 JSON Schema
     */
    private static createProviderSchema(providerKey: string, config: ProviderConfig): JSONSchema7 {
        const modelIds = config.models?.map(model => model.id) || [];
        const responsesModelIds =
            config.models?.filter(model => model.sdkMode === 'openai-responses').map(model => model.id) || [];
        const anthropicModelIds =
            config.models?.filter(model => model.sdkMode === 'anthropic').map(model => model.id) || [];
        const anthropicCacheTtlCondition: JSONSchema7 =
            anthropicModelIds.length > 0 ?
                {
                    anyOf: [
                        {
                            properties: { sdkMode: { const: 'anthropic' } },
                            required: ['sdkMode']
                        },
                        {
                            allOf: [
                                { not: { required: ['sdkMode'] } },
                                {
                                    properties: { id: { enum: anthropicModelIds } },
                                    required: ['id']
                                }
                            ]
                        }
                    ]
                }
            :   {
                    properties: { sdkMode: { const: 'anthropic' } },
                    required: ['sdkMode']
                };

        const responsesModeCondition: JSONSchema7 =
            responsesModelIds.length > 0 ?
                {
                    anyOf: [
                        {
                            properties: { sdkMode: { const: 'openai-responses' } },
                            required: ['sdkMode']
                        },
                        {
                            allOf: [
                                { not: { required: ['sdkMode'] } },
                                {
                                    properties: { id: { enum: responsesModelIds } },
                                    required: ['id']
                                }
                            ]
                        }
                    ]
                }
            :   {
                    properties: { sdkMode: { const: 'openai-responses' } },
                    required: ['sdkMode']
                };

        // 创建 id 属性的 schema，支持选择现有模型ID或输入自定义ID
        const idProperty: JSONSchema7 = {
            anyOf: [
                {
                    type: 'string',
                    enum: modelIds,
                    description: t('Override an existing model ID', '覆盖现有模型ID')
                },
                {
                    type: 'string',
                    minLength: 3,
                    maxLength: 100,
                    pattern: '^[a-zA-Z0-9._-]+$',
                    description: t(
                        'Create a new custom model ID (letters, numbers, underscores, hyphens, and dots are allowed)',
                        '新增自定义模型ID（允许字母、数字、下划线、连字符和点号）'
                    )
                }
            ],
            description: t(
                'Select an existing model ID from the dropdown, or enter a new ID to create a custom configuration',
                '从下拉列表选择现有模型ID，或输入新ID创建自定义配置'
            )
        };

        const modelProperty: JSONSchema7 = {
            type: 'string',
            minLength: 1,
            description: t(
                'Override the model name or endpoint ID used in API requests',
                '覆盖API请求时使用的模型名称或端点ID'
            )
        };

        return {
            type: 'object',
            description: t('{0} configuration override', '{0} 配置覆盖', config.displayName || providerKey),
            properties: {
                baseUrl: {
                    type: 'string',
                    description: t('Override the provider-level API base URL', '覆盖提供商级别的API基础URL'),
                    format: 'uri'
                },
                customHeader: {
                    type: 'object',
                    description: this.getProviderCustomHeaderDescription(),
                    additionalProperties: {
                        ...this.getCustomHeaderValueSchema()
                    }
                },
                proxy: this.getSynchronizedProxySchema('provider'),
                balanceWarning: this.getBalanceWarningThresholdSchema(),
                retry: this.getProviderRetryOverrideSchema(),
                ...this.getKnownSubProviderRetryOverrideProperties(providerKey),
                limit: this.getRateLimitSchema(),
                ...this.getKnownSubProviderRateLimitProperties(providerKey),
                models: {
                    type: 'array',
                    description: t('Model override configuration list', '模型覆盖配置列表'),
                    minItems: 1,
                    items: {
                        type: 'object',
                        properties: {
                            id: idProperty,
                            model: modelProperty,
                            name: {
                                type: 'string',
                                minLength: 1,
                                description: t(
                                    'Friendly name shown in the model picker.\r\nOnly applies to custom model IDs and does not override the names of built-in models.',
                                    '在模型选择器中显示的友好名称。\r\n对于自定义模型ID有效，不会覆盖预置模型的名称。'
                                )
                            },
                            tooltip: {
                                type: 'string',
                                minLength: 1,
                                description: t(
                                    'Detailed description shown in hover tooltips.\r\nOnly applies to custom model IDs and does not override the descriptions of built-in models.',
                                    '作为悬停工具提示显示的详细描述。\r\n对于自定义模型ID有效，不会覆盖预置模型的描述。'
                                )
                            },
                            maxInputTokens: {
                                type: 'number',
                                minimum: 1,
                                maximum: 2000000,
                                description: t(
                                    'Override the maximum number of input tokens (input + output = context)',
                                    '覆盖最大输入Token数（input + output = context）'
                                )
                            },
                            maxOutputTokens: {
                                type: 'number',
                                minimum: 1,
                                description: t(
                                    'Override the maximum number of output tokens. Overrides are not capped by a built-in schema upper bound.',
                                    '覆盖最大输出token数量。Override 不受内置 schema 的固定上限约束。'
                                )
                            },
                            sdkMode: {
                                type: 'string',
                                enum: ['openai', 'openai-sse', 'openai-responses', 'anthropic', 'gemini-sse'],
                                enumDescriptions: [
                                    t('OpenAI SDK standard mode', 'OpenAI SDK 标准模式'),
                                    t(
                                        'OpenAI SSE compatible mode (custom streaming handler)',
                                        'OpenAI SSE 兼容模式（自定义流式处理）'
                                    ),
                                    t('OpenAI Responses API mode', 'OpenAI Responses API 模式'),
                                    t('Anthropic SDK standard mode', 'Anthropic SDK 标准模式'),
                                    t(
                                        'Gemini GenerateContent SSE compatible mode',
                                        'Gemini GenerateContent SSE 兼容模式'
                                    )
                                ],
                                description: t(
                                    'Override the SDK mode; defaults to openai',
                                    '覆盖SDK模式，默认为 openai'
                                )
                            },
                            baseUrl: {
                                type: 'string',
                                description: t('Override the model-level API base URL', '覆盖模型级别的API基础URL'),
                                format: 'uri'
                            },
                            capabilities: {
                                type: 'object',
                                description: t('Model capability configuration', '模型能力配置'),
                                properties: {
                                    toolCalling: {
                                        type: 'boolean',
                                        description: this.getToolCallingDescription()
                                    },
                                    imageInput: {
                                        type: 'boolean',
                                        description: this.getImageInputDescription()
                                    }
                                },
                                required: ['toolCalling', 'imageInput'],
                                additionalProperties: false
                            },
                            customHeader: {
                                type: 'object',
                                description: this.getModelCustomHeaderDescription(),
                                additionalProperties: {
                                    ...this.getCustomHeaderValueSchema()
                                }
                            },
                            proxy: this.getSynchronizedProxySchema('model'),
                            extraBody: {
                                type: 'object',
                                description: this.getExtraBodyDescription(true),
                                additionalProperties: {
                                    description: this.getExtraBodyValueDescription()
                                }
                            },
                            tokenPricing: this.getTokenPricingSchema(),
                            limit: this.getRateLimitSchema(),
                            useInstructions: {
                                type: 'boolean',
                                description: this.getUseInstructionsDescription(),
                                default: false
                            },
                            useRoleDeveloper: {
                                type: 'boolean',
                                description: this.getUseRoleDeveloperDescription(),
                                default: false
                            },
                            useWebSocket: {
                                type: 'boolean',
                                description: t('Use WebSocket (experimental)', '使用 WebSocket（实验性）'),
                                default: false
                            },
                            cacheTtl: this.getCacheTtlSchema(),
                            webSearchTool: {
                                oneOf: [
                                    {
                                        type: 'boolean',
                                        description: this.getAnthropicWebSearchDescription(),
                                        default: false
                                    },
                                    {
                                        type: 'object',
                                        description: t(
                                            'Detailed configuration for the web_search tool',
                                            'web_search 工具的详细配置'
                                        ),
                                        properties: {
                                            maxUses: { type: 'integer', minimum: 1, default: 5 },
                                            allowedDomains: {
                                                type: 'array',
                                                items: { type: 'string', minLength: 1 },
                                                uniqueItems: true
                                            },
                                            blockedDomains: {
                                                type: 'array',
                                                items: { type: 'string', minLength: 1 },
                                                uniqueItems: true
                                            },
                                            userLocation: {
                                                type: 'object',
                                                properties: {
                                                    city: { type: 'string', minLength: 1 },
                                                    region: { type: 'string', minLength: 1 },
                                                    country: { type: 'string', minLength: 1 },
                                                    timezone: { type: 'string', minLength: 1 }
                                                },
                                                additionalProperties: false
                                            }
                                        },
                                        additionalProperties: false
                                    }
                                ],
                                description: this.getAnthropicWebSearchDescription()
                            },
                            nativeTools: this.getNativeToolsArraySchema(),
                            family: this.getFamilySchema(),
                            thinking: {
                                type: 'array',
                                items: {
                                    type: 'string',
                                    enum: ['disabled', 'enabled', 'auto', 'adaptive'],
                                    enumDescriptions: this.getThinkingEnumDescriptions()
                                },
                                description: this.getThinkingDescription()
                            },
                            thinkingFormat: {
                                type: 'string',
                                enum: [
                                    'boolean',
                                    'boolean-none',
                                    'object',
                                    'object-none',
                                    'effort-none',
                                    'effort-only'
                                ],
                                enumDescriptions: this.getThinkingFormatEnumDescriptions(),
                                default: 'boolean',
                                description: this.getThinkingFormatDescription(true)
                            },
                            reasoningFormat: {
                                type: 'string',
                                enum: ['flat', 'nested'],
                                enumDescriptions: this.getReasoningFormatEnumDescriptions(),
                                default: 'flat',
                                description: t(
                                    'Format of the reasoning parameter in API requests (only effective for openai/openai-sse)',
                                    'API请求中 reasoning 参数的格式（仅 openai/openai-sse 模式生效）'
                                )
                            },
                            reasoningEffort: {
                                type: 'array',
                                items: {
                                    type: 'string',
                                    enum: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
                                    enumDescriptions: this.getReasoningEffortEnumDescriptions()
                                },
                                description: this.getReasoningEffortDescription()
                            },
                            reasoningDefault: {
                                type: 'string',
                                enum: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
                                enumDescriptions: this.getReasoningEffortEnumDescriptions(),
                                description: t(
                                    'Default reasoning effort. When specified, it overrides the "medium-first / first-item" rule as the default value of reasoningEffort. The value should be included in the reasoningEffort array.',
                                    '默认推理强度。指定时将覆盖“medium 优先 / 数组首项”规则，作为 reasoningEffort 的默认值。该值应包含在 reasoningEffort 数组中。'
                                )
                            },
                            contextSize: {
                                type: 'array',
                                items: {
                                    type: 'integer',
                                    minimum: 1,
                                    description: t(
                                        'Optional context window size (in tokens)',
                                        '单个可选上下文窗口大小（token）'
                                    )
                                },
                                uniqueItems: true,
                                description: t(
                                    'List of context window size options, determining the selectable values and default in the model picker in order. Commonly used for 200K / 400K / full window switching.',
                                    '上下文窗口调节选项列表，按顺序决定模型 picker 的可选值和默认值，常用于 200K / 400K / 满窗口切换'
                                )
                            },
                            includeThinking: {
                                type: 'boolean',
                                description: this.getIncludeThinkingDescription(),
                                deprecationMessage: this.getIncludeThinkingDeprecationMessage()
                            },
                            outputThinking: {
                                type: 'boolean',
                                description: this.getOutputThinkingDescription(),
                                deprecationMessage: this.getOutputThinkingDeprecationMessage()
                            }
                        },
                        required: ['id'],
                        allOf: [
                            {
                                if: {
                                    anyOf: [
                                        { properties: { sdkMode: { const: 'anthropic' } }, required: ['sdkMode'] },
                                        {
                                            properties: { sdkMode: { const: 'openai-responses' } },
                                            required: ['sdkMode']
                                        }
                                    ]
                                },
                                then: {
                                    properties: {
                                        webSearchTool: {
                                            oneOf: [
                                                {
                                                    type: 'boolean',
                                                    description: this.getAnthropicWebSearchEnabledDescription(),
                                                    default: false
                                                },
                                                {
                                                    type: 'object',
                                                    properties: {
                                                        maxUses: { type: 'integer', minimum: 1, default: 5 },
                                                        allowedDomains: {
                                                            type: 'array',
                                                            items: { type: 'string', minLength: 1 },
                                                            uniqueItems: true
                                                        },
                                                        blockedDomains: {
                                                            type: 'array',
                                                            items: { type: 'string', minLength: 1 },
                                                            uniqueItems: true
                                                        },
                                                        userLocation: {
                                                            type: 'object',
                                                            properties: {
                                                                city: { type: 'string', minLength: 1 },
                                                                region: { type: 'string', minLength: 1 },
                                                                country: { type: 'string', minLength: 1 },
                                                                timezone: { type: 'string', minLength: 1 }
                                                            },
                                                            additionalProperties: false
                                                        }
                                                    },
                                                    additionalProperties: false
                                                }
                                            ]
                                        },
                                        nativeTools: this.getNativeToolsArraySchemaEnabled()
                                    }
                                },
                                else: {
                                    properties: {
                                        webSearchTool: {
                                            deprecationMessage: t(
                                                'webSearchTool is only effective for anthropic and openai-responses modes',
                                                'webSearchTool 仅对 anthropic 和 openai-responses 模式生效'
                                            )
                                        },
                                        nativeTools: {
                                            deprecationMessage: t(
                                                'nativeTools is only effective for anthropic and openai-responses modes',
                                                'nativeTools 仅对 anthropic 和 openai-responses 模式生效'
                                            )
                                        }
                                    }
                                }
                            },
                            {
                                if: responsesModeCondition,
                                then: {
                                    properties: {
                                        useInstructions: {
                                            type: 'boolean',
                                            description: this.getUseInstructionsDescription(),
                                            default: false
                                        },
                                        useRoleDeveloper: {
                                            type: 'boolean',
                                            description: this.getUseRoleDeveloperDescription(),
                                            default: false
                                        }
                                    }
                                },
                                else: {
                                    properties: {
                                        useWebSocket: false,
                                        useInstructions: {
                                            deprecationMessage: t(
                                                'useInstructions is only effective for openai-responses mode',
                                                'useInstructions 仅对 openai-responses 模式生效'
                                            )
                                        },
                                        useRoleDeveloper: {
                                            deprecationMessage: t(
                                                'useRoleDeveloper is only effective for openai-responses mode',
                                                'useRoleDeveloper 仅对 openai-responses 模式生效'
                                            )
                                        }
                                    }
                                }
                            },
                            {
                                // cacheTtl 仅对 anthropic 生效，其余模式已配置时标红警告
                                if: anthropicCacheTtlCondition,
                                then: {
                                    properties: {
                                        cacheTtl: this.getCacheTtlSchema()
                                    }
                                },
                                else: {
                                    properties: {
                                        cacheTtl: {
                                            deprecationMessage: t(
                                                'cacheTtl is only effective for anthropic SDK mode',
                                                'cacheTtl 仅对 anthropic SDK 模式生效'
                                            )
                                        }
                                    }
                                }
                            },
                            {
                                if: {
                                    anyOf: [
                                        { not: { required: ['sdkMode'] } },
                                        {
                                            properties: {
                                                sdkMode: { enum: ['openai', 'openai-sse'] }
                                            },
                                            required: ['sdkMode']
                                        }
                                    ]
                                },
                                then: {
                                    properties: {
                                        thinkingFormat: {
                                            type: 'string',
                                            enum: [
                                                'boolean',
                                                'boolean-none',
                                                'object',
                                                'object-none',
                                                'effort-none',
                                                'effort-only'
                                            ],
                                            enumDescriptions: this.getThinkingFormatEnumDescriptions(),
                                            default: 'boolean',
                                            description: this.getThinkingFormatDescription()
                                        },
                                        reasoningFormat: {
                                            type: 'string',
                                            enum: ['flat', 'nested'],
                                            enumDescriptions: this.getReasoningFormatEnumDescriptions(),
                                            default: 'flat',
                                            description: t(
                                                'Format of the reasoning parameter in API requests',
                                                'API请求中 reasoning 参数的格式'
                                            )
                                        }
                                    }
                                },
                                else: {
                                    if: {
                                        anyOf: [
                                            {
                                                properties: { sdkMode: { const: 'openai-responses' } },
                                                required: ['sdkMode']
                                            },
                                            {
                                                properties: { sdkMode: { const: 'anthropic' } },
                                                required: ['sdkMode']
                                            }
                                        ]
                                    },
                                    then: {
                                        properties: {
                                            thinkingFormat: {
                                                type: 'string',
                                                enum: ['effort-only'],
                                                enumDescriptions: [this.getEffortOnlyDescription()],
                                                description: this.getThinkingFormatDescription()
                                            }
                                        }
                                    },
                                    else: {
                                        properties: {
                                            thinkingFormat: {
                                                deprecationMessage: t(
                                                    'thinkingFormat is only effective for openai/openai-sse modes (effort-only works in all modes)',
                                                    'thinkingFormat 仅对 openai/openai-sse 模式生效（effort-only 对所有模式生效）'
                                                )
                                            },
                                            reasoningFormat: {
                                                deprecationMessage: t(
                                                    'reasoningFormat is only effective for openai and openai-sse modes',
                                                    'reasoningFormat 仅对 openai 和 openai-sse 模式生效'
                                                )
                                            }
                                        }
                                    }
                                }
                            },
                            {
                                if: {
                                    properties: {
                                        sdkMode: { const: 'gemini-sse' }
                                    },
                                    required: ['sdkMode']
                                },
                                then: {
                                    required: ['baseUrl'],
                                    properties: {
                                        family: {
                                            type: 'string',
                                            description: t(
                                                'Model family identifier. Default for gemini-sse mode: gemini-3-pro',
                                                '模型的 family 标识。gemini-sse 模式默认: gemini-3-pro'
                                            ),
                                            enum: ['gemini-3-pro'],
                                            enumDescriptions: [
                                                t('Gemini-style editing tool family', 'Gemini 风格编辑工具系列')
                                            ]
                                        }
                                    }
                                }
                            },
                            {
                                // family 条件建议：根据 sdkMode 推荐默认值
                                // anthropic 模式推荐 claude-sonnet-4.6
                                if: {
                                    properties: {
                                        sdkMode: { const: 'anthropic' }
                                    },
                                    required: ['sdkMode']
                                },
                                then: {
                                    properties: {
                                        family: {
                                            type: 'string',
                                            description: t(
                                                'Model family identifier. Default for anthropic mode: claude-sonnet-4.6\nClaude-style editing tool (replace_string_in_file) - efficient, precise single replacements',
                                                '模型的 family 标识。anthropic 模式默认: claude-sonnet-4.6\nClaude 风格编辑工具 (replace_string_in_file) - 高效精确的单次替换'
                                            ),
                                            default: 'claude-sonnet-4.6',
                                            enum: ['claude-sonnet-4.6', 'gpt-5.2'],
                                            enumDescriptions: [
                                                t(
                                                    'Claude-style editing tool (replace_string_in_file) - recommended',
                                                    'Claude 风格编辑工具 (replace_string_in_file) - 推荐'
                                                ),
                                                t(
                                                    'GPT-5-style editing tool (apply_patch)',
                                                    'GPT-5 风格编辑工具 (apply_patch)'
                                                )
                                            ]
                                        }
                                    }
                                }
                            },
                            {
                                // openai/openai-sse/openai-responses 模式（默认）
                                if: {
                                    anyOf: [
                                        { not: { required: ['sdkMode'] } },
                                        {
                                            properties: {
                                                sdkMode: { enum: ['openai', 'openai-sse', 'openai-responses'] }
                                            },
                                            required: ['sdkMode']
                                        }
                                    ]
                                },
                                then: {
                                    properties: {
                                        family: {
                                            type: 'string',
                                            description: t(
                                                'Model family identifier.\nDefault for openai/openai-sse/openai-responses modes: claude-sonnet-4.6\nClaude-style editing tool (replace_string_in_file) - efficient, precise single replacements',
                                                '模型的 family 标识。\nopenai/openai-sse/openai-responses 模式默认: claude-sonnet-4.6\nClaude 风格编辑工具 (replace_string_in_file) - 高效精确的单次替换'
                                            ),
                                            enum: ['claude-sonnet-4.6', 'gpt-5.2'],
                                            enumDescriptions: [
                                                t(
                                                    'Claude-style editing tool (replace_string_in_file) - recommended',
                                                    'Claude 风格编辑工具 (replace_string_in_file) - 推荐'
                                                ),
                                                t(
                                                    'GPT-5-style editing tool (apply_patch) - batch diff application',
                                                    'GPT-5 风格编辑工具 (apply_patch) - 批量差异应用'
                                                )
                                            ]
                                        }
                                    }
                                }
                            }
                        ],
                        additionalProperties: false
                    }
                }
            },
            patternProperties: {
                ...this.getSubProviderRetryPatternProperties(),
                ...this.getSubProviderRateLimitPatternProperties()
            },
            additionalProperties: false
        };
    }

    /**
     * 构造 provider 级别 retry override 的 JSON Schema。
     *
     * 与全局 `gcmp.retry.maxAttempts`（1-10 上限）不同，此处的 maxAttempts 不受上限约束：
     *   - -1 → 无限重试（仅由可重试错误判断决定退出）
     *   -  0 → 禁止重试
     *   -  正整数 → 重试次数上限（允许大于 10，以应对自建网关等场景）
     *
     * 所有字段可选，缺省时按 provider 级合并规则回退到预置/全局/内置默认值。
     */
    private static getProviderRetryOverrideSchema(): JSONSchema7 {
        const providerRetryMaxAttemptsSchema: JSONSchema7 = {
            anyOf: [{ const: -1 }, { const: 0 }, { type: 'integer', minimum: 1 }],
            description: t(
                'Maximum retry attempts. -1 = unlimited retries (exit only when an error is not retryable), 0 = disable retries, positive integer = retry count cap. Unlike the global `gcmp.retry.maxAttempts` (1-10), this value is NOT capped at 10.',
                '最大重试次数。-1 = 无限重试（仅在遇到不可重试错误时退出）、0 = 禁止重试、正整数 = 重试次数上限。与全局 `gcmp.retry.maxAttempts`（1-10）不同，此处不受 10 上限约束。'
            )
        };

        const properties: Record<string, JSONSchema7> = {
            enabled: {
                type: 'boolean',
                description: t(
                    'Whether retries are enabled for this provider. When omitted, it falls back to the provider-level merged result (explicit global `gcmp.retry.enabled` only overrides presets when the user explicitly sets it).',
                    '是否对该提供商启用重试。缺省时回退到 provider 级合并结果（仅当用户显式设置全局 `gcmp.retry.enabled` 时，才会覆盖预置值）。'
                )
            },
            maxAttempts: providerRetryMaxAttemptsSchema,
            initialDelayMs: {
                type: 'integer',
                minimum: 1,
                description: t(
                    'Initial retry delay in milliseconds. Defaults to the built-in default (1000ms) when omitted.',
                    '初始重试延迟（毫秒）。缺省时回退到内置默认值 1000ms。'
                )
            },
            maxDelayMs: {
                type: 'integer',
                minimum: 1,
                description: t(
                    'Maximum retry delay cap in milliseconds. Defaults to the built-in default (15000ms) when omitted.',
                    '最大重试延迟上限（毫秒）。缺省时回退到内置默认值 15000ms。'
                )
            }
        };

        return {
            type: 'object',
            description: t(
                'Provider-level retry configuration override (optional). When set, it overrides the global `gcmp.retry.*` settings for this provider. Unlike the global setting, maxAttempts here is NOT capped at 1-10: use -1 for unlimited retries, 0 to disable retries, or any positive integer (values > 10 are allowed for self-hosted gateways).',
                '提供商级别的重试配置覆盖（可选）。设置后将覆盖该提供商的全局 `gcmp.retry.*` 行为。与全局设置不同，此处的 maxAttempts 不受 1-10 上限约束：-1 表示无限重试、0 表示禁止重试、正整数表示重试次数上限（允许大于 10，以适应自建网关等场景）。'
            ),
            properties,
            additionalProperties: false
        };
    }

    private static getSubProviderRetryOverrideSchema(): JSONSchema7 {
        const subProviderRetryMaxAttemptsSchema: JSONSchema7 = {
            anyOf: [{ const: -1 }, { const: 0 }, { type: 'integer', minimum: 1 }],
            description: t(
                'Maximum retry attempts for this sub-provider. -1 = unlimited, 0 = disabled, positive integer = cap.',
                '该子 provider 的最大重试次数。-1 = 无限、0 = 禁用、正整数 = 上限。'
            )
        };

        return {
            type: 'object',
            description: t(
                'Sub-provider level retry configuration override. Apply a specific retry strategy to a sub-provider (e.g. "retry.xfyun-coding"). Fields follow the same semantics as the top-level retry config.',
                '子 provider 级别的重试配置覆盖。为特定子 provider（如 "retry.xfyun-coding"）应用独立的重试策略，字段语义与顶层重试配置一致。'
            ),
            properties: {
                enabled: {
                    type: 'boolean',
                    description: t(
                        'Whether retries are enabled for this sub-provider.',
                        '是否对该子 provider 启用重试。'
                    )
                },
                maxAttempts: subProviderRetryMaxAttemptsSchema,
                initialDelayMs: {
                    type: 'integer',
                    minimum: 1,
                    description: t(
                        'Initial retry delay (ms) for this sub-provider.',
                        '该子 provider 的初始重试延迟（毫秒）。'
                    )
                },
                maxDelayMs: {
                    type: 'integer',
                    minimum: 1,
                    description: t(
                        'Maximum retry delay cap (ms) for this sub-provider.',
                        '该子 provider 的最大重试延迟上限（毫秒）。'
                    )
                }
            },
            additionalProperties: false
        };
    }

    private static getKnownSubProviderRetryOverrideProperties(providerKey?: string): Record<string, JSONSchema7> {
        if (!providerKey) {
            return {};
        }

        const providerConfig = ConfigManager.getConfigProvider()[providerKey];
        if (!providerConfig) {
            return {};
        }

        const properties: Record<string, JSONSchema7> = {};
        const subProviders = new Set<string>();
        for (const model of providerConfig.models) {
            if (model.provider && model.provider !== providerKey) {
                subProviders.add(model.provider);
            }
        }

        for (const subProvider of Array.from(subProviders).sort()) {
            properties[`retry.${subProvider}`] = {
                ...this.getSubProviderRetryOverrideSchema(),
                description: t(
                    'Retry configuration override for sub-provider "{0}". Apply a specific retry strategy to this sub-provider. Fields follow the same semantics as the top-level retry config.',
                    '子 provider "{0}" 的重试配置覆盖。为该子 provider 应用独立的重试策略，字段语义与顶层重试配置一致。',
                    subProvider
                )
            };
        }

        return properties;
    }

    private static getSubProviderRetryPatternProperties(): Record<string, JSONSchema7> {
        return {
            '^retry\\..+': this.getSubProviderRetryOverrideSchema()
        };
    }

    /**
     * 构造限流配置的 JSON Schema（provider / 子 provider / model 级共用）。
     * 所有维度可选，0 或缺省表示该维度不限；任一维度触顶即自主延迟。
     */
    private static getRateLimitSchema(): JSONSchema7 {
        const rateProp = (enDesc: string, zhDesc: string): JSONSchema7 => ({
            type: 'integer',
            minimum: 0,
            description: t(enDesc, zhDesc)
        });
        return {
            type: 'object',
            minProperties: 1,
            description: t(
                'Rate limit configuration. All dimensions optional; 0 or omitted means unlimited for that dimension. Any dimension reached first causes self-throttling (pacing).',
                '限流配置。所有维度可选，0 或缺省表示该维度不限；任一维度先触顶即自主延迟（匀速 pacing）。'
            ),
            properties: {
                rpm: rateProp('Requests per minute cap.', '每分钟请求数上限。'),
                rps: rateProp('Requests per second cap.', '每秒请求数上限。'),
                tpm: rateProp('Tokens per minute cap (estimated input).', '每分钟 token 数上限（按输入估算）。'),
                parallel: rateProp(
                    'Max in-flight requests. Excess requests queue in FIFO order until a slot frees.',
                    '最大并发在途请求数。超限请求按 FIFO 排队等待槽位释放（等待最久的依次放行，不超时放行）。'
                )
            },
            additionalProperties: false
        };
    }

    private static getSubProviderRateLimitPatternProperties(): Record<string, JSONSchema7> {
        return {
            '^limit\\..+': {
                ...this.getRateLimitSchema(),
                description: t(
                    'Rate limit override for a sub-provider (e.g. "limit.xfyun-coding"). Fields follow the same semantics as the top-level limit config.',
                    '子 provider 级别的限流覆盖（如 "limit.xfyun-coding"），字段语义与顶层 limit 配置一致。'
                )
            }
        };
    }

    private static getKnownSubProviderRateLimitProperties(providerKey?: string): Record<string, JSONSchema7> {
        if (!providerKey) {
            return {};
        }
        const providerConfig = ConfigManager.getConfigProvider()[providerKey];
        if (!providerConfig) {
            return {};
        }
        const subProviders = new Set<string>();
        for (const model of providerConfig.models) {
            if (model.provider && model.provider !== providerKey) {
                subProviders.add(model.provider);
            }
        }
        const properties: Record<string, JSONSchema7> = {};
        for (const subProvider of Array.from(subProviders).sort()) {
            properties[`limit.${subProvider}`] = {
                ...this.getRateLimitSchema(),
                description: t(
                    'Rate limit override for sub-provider "{0}". Fields follow the same semantics as the top-level limit config.',
                    '子 provider "{0}" 的限流覆盖，字段语义与顶层 limit 配置一致。',
                    subProvider
                )
            };
        }
        return properties;
    }

    /**
     * 为已知/自定义/compatible 提供商生成简化的 JSON Schema
     * 不含 models 列表定义及 baseUrl 覆盖
     */
    private static createSimpleProviderSchema(displayName: string): JSONSchema7 {
        return {
            type: 'object',
            description: t(
                '{0} configuration override (provider-level only)',
                '{0} 配置覆盖（仅提供商级别）',
                displayName
            ),
            properties: {
                customHeader: {
                    type: 'object',
                    description: this.getProviderCustomHeaderDescription(),
                    additionalProperties: {
                        ...this.getCustomHeaderValueSchema()
                    }
                },
                proxy: this.getSynchronizedProxySchema('provider'),
                balanceWarning: this.getBalanceWarningThresholdSchema(),
                retry: this.getProviderRetryOverrideSchema(),
                limit: this.getRateLimitSchema()
            },
            patternProperties: {
                ...this.getSubProviderRetryPatternProperties(),
                ...this.getSubProviderRateLimitPatternProperties()
            },
            additionalProperties: false
        };
    }

    private static getBalanceWarningThresholdSchema(): JSONSchema7 {
        return {
            type: 'number',
            minimum: 0,
            default: 20,
            description: t(
                'Status bar balance warning threshold. A non-negative balance at or below this value uses a yellow background; a negative balance always uses a red background. The value uses the unit returned by the provider.',
                '状态栏余额警告阈值。余额非负且小于等于此值时显示黄色背景；余额为负数时始终显示红色背景。数值单位与提供商返回的余额单位一致。'
            )
        };
    }

    /**
     * 创建自定义 provider 的 override schema
     * 在 createSimpleProviderSchema 基础上增加 usage/usages 配置
     */
    private static createCustomProviderSchema(displayName: string): JSONSchema7 {
        const base = this.createSimpleProviderSchema(displayName);
        return {
            ...base,
            description: t(
                '{0} configuration override (custom Compatible provider)',
                '{0} 配置覆盖（自定义 Compatible 提供商）',
                displayName
            ),
            properties: {
                ...base.properties,
                usage: {
                    ...this.createUsageItemSchema(false),
                    description: t(
                        'Default or single balance/usage query configuration. Without `usages`, url and fields are required. With `usages`, this object may contain only shared defaults such as authentication and headers; each mode must provide any missing required fields. If a named mode resolves to the same complete query config, no extra default mode is emitted.',
                        '默认或单一余额/用量查询配置。不提供 `usages` 时，url 和 fields 必填。提供 `usages` 时，可仅设置认证、请求头等通用信息，由各模式补齐缺少的必填字段。若某个命名模式最终解析出的完整查询配置与它一致，则不额外生成 default 模式。'
                    )
                },
                usages: this.createUsagesConfigSchema()
            },
            allOf: [
                {
                    if: {
                        required: ['usages']
                    },
                    else: {
                        properties: {
                            usage: this.createUsageItemSchema()
                        }
                    }
                },
                {
                    if: {
                        required: ['usage'],
                        properties: {
                            usage: { required: ['url'] }
                        }
                    },
                    else: {
                        properties: {
                            usages: { additionalProperties: { required: ['url'] } }
                        }
                    }
                },
                {
                    if: {
                        required: ['usage'],
                        properties: {
                            usage: {
                                required: ['fields'],
                                properties: {
                                    fields: {
                                        anyOf: [{ type: 'object', required: ['balance'] }, { type: 'array' }]
                                    }
                                }
                            }
                        }
                    },
                    else: {
                        properties: {
                            usages: {
                                additionalProperties: {
                                    required: ['fields'],
                                    properties: { fields: { required: ['balance'] } }
                                }
                            }
                        }
                    }
                },
                {
                    if: {
                        required: ['usage'],
                        properties: {
                            usage: {
                                required: ['fields'],
                                properties: { fields: { type: 'array', minItems: 2 } }
                            }
                        }
                    },
                    then: {
                        properties: {
                            usages: {
                                additionalProperties: {
                                    properties: { fields: { required: ['balance'] } }
                                }
                            }
                        }
                    }
                }
            ]
        };
    }

    /**
     * 创建 usages 配置 schema
     */
    private static createUsagesConfigSchema(): JSONSchema7 {
        return {
            type: 'object',
            description: t(
                'One or more balance/usage query modes. Each item inherits shared `usage` defaults and must provide any missing url, fields, and balance mapping.',
                '一个或多个余额/用量查询模式。每个条目继承 `usage` 通用配置，并须补齐其中未提供的 url、fields 和余额映射。'
            ),
            minProperties: 1,
            additionalProperties: this.createUsageItemSchema(false)
        };
    }

    /**
     * 创建单个 usage 模式配置 schema
     */
    private static createUsageItemSchema(requireCoreFields = true): JSONSchema7 {
        return {
            type: 'object',
            description: t(
                'Custom provider balance/usage query configuration. Only effective for custom Compatible providers.',
                '自定义提供商余额/用量查询配置。仅对自定义 Compatible 提供商生效。'
            ),
            ...(requireCoreFields ? { required: ['url', 'fields'] } : {}),
            properties: {
                displayName: {
                    type: 'string',
                    description: t(
                        'Optional display name for this usage mode. Helpful when one provider exposes multiple plans or balance pools.',
                        '该 usage 模式的可选显示名称。适用于一个提供商暴露多个套餐或余额池的场景。'
                    )
                },
                url: {
                    type: 'string',
                    pattern: '^https?://',
                    description: t('Balance query URL.', '余额查询 URL。')
                },
                method: {
                    type: 'string',
                    enum: ['GET', 'POST'],
                    default: 'GET',
                    description: t('HTTP method', 'HTTP 方法')
                },
                authType: {
                    type: 'string',
                    enum: ['bearer', 'url_key', 'none'],
                    default: 'bearer',
                    description: t('Authentication type', '认证方式')
                },
                headers: {
                    type: 'object',
                    description: t('Additional request headers', '额外请求头'),
                    additionalProperties: {
                        type: 'string',
                        description: t('HTTP header value', 'HTTP 头值')
                    }
                },
                params: {
                    type: 'object',
                    description: t('Additional query parameters', '额外查询参数'),
                    additionalProperties: {
                        type: 'string'
                    }
                },
                body: {
                    type: 'object',
                    description: t('Request body (only for POST)', '请求体（仅 POST）')
                },
                successConditions: {
                    type: 'array',
                    description: t(
                        'Optional business success conditions. All conditions must match, otherwise the response is treated as a business failure.',
                        '可选的业务成功条件。所有条件都匹配才视为成功，否则按业务失败处理。'
                    ),
                    items: {
                        type: 'object',
                        required: ['path', 'equals'],
                        properties: {
                            path: {
                                type: 'string',
                                description: t('JSON path to inspect', '要检查的 JSON 路径')
                            },
                            equals: {
                                description: t('Expected value', '期望值'),
                                anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }]
                            }
                        },
                        additionalProperties: false
                    }
                },
                errorMessagePath: {
                    type: 'string',
                    description: t(
                        'Optional JSON path used to extract the business error message when successConditions are not matched.',
                        '当 successConditions 不匹配时，可选的业务错误消息字段路径。'
                    )
                },
                fields: {
                    description: t(
                        'JSON response field paths (dot notation). Supports a single field config object or a replacement array of complete configs. Each config can define displayName as a string or {path, prefix, suffix} (resolves a path or preserves the original literal). Use [*] to sum; use arrayPath, [] or unindexed array paths to split items into separate quotas. Explicit numeric indices select one item.',
                        'JSON 返回字段路径（dot 表示法）。支持单个字段配置对象或完整配置的替换数组。每项可定义字符串或 {path, prefix, suffix} 形式的 displayName（尝试路径解释，获取不到值时原样显示）。[*] 用于求和；arrayPath、[] 或无索引数组路径用于拆分多个额度；显式数值索引只选择对应项。'
                    ),
                    oneOf: [
                        this.createUsageFieldItemSchema(requireCoreFields),
                        {
                            type: 'array',
                            minItems: 1,
                            items: this.createUsageFieldItemSchema()
                        }
                    ]
                },
                unit: {
                    type: 'string',
                    default: 'USD',
                    description: t('Display unit, e.g. USD, CNY, Token', '展示单位，如 USD、CNY、Token')
                }
            },
            additionalProperties: false
        };
    }

    private static createUsageFieldItemSchema(requireCoreFields = true): JSONSchema7 {
        return {
            type: 'object',
            ...(requireCoreFields ? { required: ['balance'] } : {}),
            properties: {
                displayName: {
                    description: t(
                        'Optional quota display name: a string or {path, prefix, suffix}. Resolves the path first, falling back to its literal value, then adds literal affixes.',
                        '可选额度名称：字符串或 {path, prefix, suffix}。先解析路径，未命中时按路径字面量显示，再拼接固定前后缀。'
                    ),
                    oneOf: [
                        { type: 'string' },
                        {
                            type: 'object',
                            required: ['path'],
                            properties: {
                                path: {
                                    type: 'string',
                                    description: t(
                                        'Name field path; displayed literally if no value is found.',
                                        '名称字段路径；未获取到值时原样显示。'
                                    )
                                },
                                prefix: {
                                    type: 'string',
                                    description: t('Literal prefix; whitespace is preserved.', '固定前缀，保留空格。')
                                },
                                suffix: {
                                    type: 'string',
                                    description: t('Literal suffix; whitespace is preserved.', '固定后缀，保留空格。')
                                }
                            },
                            additionalProperties: false
                        }
                    ]
                },
                arrayPath: {
                    type: 'string',
                    description: t(
                        'Optional JSON path to an array. When specified, automatically parses and splits array items into multiple quota entries.',
                        '可选的数组 JSON 路径。指定后，自动解析并将数组内各项拆分为多个额度条目。'
                    )
                },
                balance: {
                    ...this.createUsageFieldValueSchema(t('Available/remaining balance source', '可用/剩余余额来源'))
                },
                paid: {
                    ...this.createUsageFieldValueSchema(t('Paid balance source', '充值余额来源'))
                },
                granted: {
                    ...this.createUsageFieldValueSchema(t('Granted balance source', '赠送余额来源'))
                },
                unit: {
                    type: 'string',
                    description: t(
                        'Display unit for this quota (defaults to usage.unit)',
                        '该额度的展示单位（缺省使用 usage.unit）'
                    )
                }
            },
            additionalProperties: false
        };
    }

    private static createUsageFieldValueSchema(description: string): JSONSchema7 {
        return {
            description,
            oneOf: [
                {
                    type: 'string',
                    description: t('JSON field path', 'JSON 字段路径')
                },
                {
                    $ref: '#/definitions/usageComputedField'
                }
            ]
        };
    }

    /**
     * 创建 usage 计算字段 schema
     * paths 支持 JSON 路径、常量值或嵌套子计算（通过 definitions 自引用实现递归，如 (a-b)/c）
     */
    private static createUsageComputedFieldSchema(): JSONSchema7 {
        return {
            type: 'object',
            required: ['operation', 'paths'],
            description: t(
                'Numeric calculation based on JSON field paths, constant values, or nested calculations (e.g. (a-b)/c).',
                '基于 JSON 字段路径、常量值或嵌套子计算的数值计算（如 (a-b)/c）。'
            ),
            properties: {
                operation: {
                    type: 'string',
                    enum: ['sum', 'subtract', 'multiply', 'divide'],
                    description: t('Calculation operation', '计算方式')
                },
                paths: {
                    type: 'array',
                    minItems: 1,
                    items: {
                        oneOf: [
                            {
                                type: 'string',
                                description: t('JSON field path', 'JSON 字段路径')
                            },
                            {
                                type: 'number',
                                description: t('Constant value', '常量值')
                            },
                            {
                                $ref: '#/definitions/usageComputedField',
                                description: t('Nested calculation', '嵌套子计算')
                            }
                        ]
                    },
                    description: t(
                        'JSON field paths, constant values, or nested calculations used by the calculation. Use [*] in a path to sum a numeric field across array items; unparseable items count as 0.',
                        '参与计算的 JSON 字段路径、常量值或嵌套子计算。路径中使用 [*] 可对数组项中的数值字段求和；无法解析的项按 0 处理。'
                    )
                },
                treatMissingAsZero: {
                    type: 'boolean',
                    description: t(
                        'When enabled, missing numeric paths are treated as 0 during the calculation.',
                        '启用后，计算时缺失的数值路径会按 0 处理。'
                    )
                }
            },
            additionalProperties: false
        };
    }

    /** CLI 专用的提供商 ID，禁止在通用配置中使用 */
    private static readonly CLI_RESERVED_PROVIDERS = ['codex', 'grok'];

    /**
     * 获取所有可用的提供商ID（包括内置、已知、自定义和历史提供商）
     * 注意：会过滤掉 CLI 专用的提供商（codex、grok）
     */
    static getAllAvailableProviders(): { providerIds: string[]; enumDescriptions: string[] } {
        const providerIds: string[] = [];
        const enumDescriptions: string[] = [];

        try {
            // 1. 获取内置提供商
            for (const [providerId, config] of Object.entries(ConfigManager.getConfigProvider())) {
                if (this.CLI_RESERVED_PROVIDERS.includes(providerId)) {
                    continue;
                }
                providerIds.push(providerId);
                enumDescriptions.push(config.displayName || providerId);
            }

            // 2. 获取已知提供商
            for (const [providerId, config] of Object.entries(KnownProviders)) {
                if (!providerIds.includes(providerId)) {
                    providerIds.push(providerId);
                    enumDescriptions.push(config.displayName || providerId);
                }
            }

            // 3. 获取自定义模型中的历史提供商
            const customModels = CompatibleModelManager.getModels();
            const customProviders = new Set<string>();

            for (const model of customModels) {
                const p = (model.provider || '').trim();
                const pLower = p.toLowerCase();
                if (p && !providerIds.includes(p) && !this.CLI_RESERVED_PROVIDERS.includes(pLower)) {
                    customProviders.add(p);
                }
            }

            // 添加自定义提供商
            for (const providerId of Array.from(customProviders).sort()) {
                providerIds.push(providerId);
                enumDescriptions.push(t('Custom provider: {0}', '自定义提供商：{0}', providerId));
            }
        } catch (error) {
            Logger.error('Failed to get available providers:', error);
        }

        return { providerIds, enumDescriptions };
    }

    private static createProviderModelSchema(
        description: [string, string],
        providerLabel: [string, string],
        modelLabel: [string, string],
        modelFilter?: (m: { capabilities?: { imageInput?: boolean } }) => boolean
    ): JSONSchema7 {
        const providerIds: string[] = [];
        const providerDescriptions: string[] = [];
        const providerModelIdsMap: Record<string, string[]> = {};

        const providerConfigs = ConfigManager.getConfigProvider();
        for (const [providerKey, originalConfig] of Object.entries(providerConfigs)) {
            const effectiveConfig = ConfigManager.applyProviderOverrides(providerKey, originalConfig);
            let modelIds = (effectiveConfig.models ?? []).map(m => m.id).filter(Boolean);
            if (modelFilter) {
                modelIds = (effectiveConfig.models ?? [])
                    .filter(m => modelFilter(m))
                    .map(m => m.id)
                    .filter(Boolean);
            }
            if (modelIds.length === 0 && !modelFilter) {
                // commit 模式：即使无模型也列出提供商（兼容性）
            }
            if (modelIds.length === 0 && modelFilter) {
                continue;
            }

            providerIds.push(providerKey);
            providerDescriptions.push(originalConfig.displayName || providerKey);
            providerModelIdsMap[providerKey] = modelIds;
        }

        // Compatible Provider
        const compatibleModels = CompatibleModelManager.getModels();
        let compatibleModelIds = compatibleModels.map(m => m.id).filter(Boolean);
        if (modelFilter) {
            compatibleModelIds = compatibleModels
                .filter(m => modelFilter(m))
                .map(m => m.id)
                .filter(Boolean);
        }
        if (compatibleModelIds.length > 0 || !modelFilter) {
            if (!providerIds.includes('compatible')) {
                providerIds.push('compatible');
                providerDescriptions.push(t('OpenAI / Anthropic Compatible', 'OpenAI / Anthropic 兼容'));
            }
            providerModelIdsMap['compatible'] = compatibleModelIds;
        }

        const base: JSONSchema7 = {
            type: 'object',
            description: t(...description),
            properties: {
                provider: {
                    type: 'string',
                    description: t(...providerLabel),
                    enum: providerIds,
                    enumDescriptions: providerDescriptions
                },
                model: {
                    type: 'string',
                    description: t(...modelLabel),
                    minLength: 1
                }
            },
            required: ['provider', 'model'],
            additionalProperties: false
        };

        const linkedRules: JSONSchema7[] = [];
        for (const [provider, modelIds] of Object.entries(providerModelIdsMap)) {
            if (!modelIds || modelIds.length === 0) {
                continue;
            }
            linkedRules.push({
                if: {
                    properties: { provider: { const: provider } },
                    required: ['provider']
                },
                then: {
                    properties: {
                        model: {
                            type: 'string',
                            enum: modelIds
                        }
                    },
                    required: ['model']
                }
            });
        }

        if (linkedRules.length > 0) {
            base.allOf = linkedRules;
        }

        return base;
    }

    private static getCommitModelSchema(): JSONSchema7 {
        return this.createProviderModelSchema(
            [
                'Commit message generation model configuration (provider + model)',
                'Commit 消息生成模型配置（provider + model）'
            ],
            ['Language model provider (vendor)', '语言模型提供商（vendor）'],
            [
                'Model ID (corresponding to Language Model API model.id)',
                '模型 ID（对应 Language Model API 的 model.id）'
            ]
        );
    }

    private static getVisionModelSchema(): JSONSchema7 {
        const base = this.createProviderModelSchema(
            [
                'Vision analysis model configuration (provider + model). Only models with image input support are listed.',
                '视觉分析模型配置（provider + model）。仅列出支持图像输入的模型。'
            ],
            ['Provider key for the vision model', '视觉模型的提供商 key'],
            ['Model ID for vision analysis. Must support image input.', '视觉分析的模型 ID。必须支持图像输入。'],
            m => m.capabilities?.imageInput === true
        );

        // 始终在 provider 枚举中追加 "copilot" 选项
        const providerProp = base.properties?.provider as JSONSchema7 | undefined;
        if (providerProp) {
            const existingEnum = (providerProp.enum ?? []) as string[];
            if (!existingEnum.includes('copilot')) {
                const existingDesc = (providerProp.enumDescriptions ?? []) as string[];
                providerProp.enum = [...existingEnum, 'copilot'];
                providerProp.enumDescriptions = [...existingDesc, 'GitHub Copilot（使用 Copilot 原生模型）'];
            }
        }

        // 始终追加 copilot 的模型关联规则（模型列表来自缓存）
        const copilotRule: JSONSchema7 = {
            if: {
                properties: { provider: { const: 'copilot' } },
                required: ['provider']
            },
            then: {
                properties: {
                    model: {
                        type: 'string',
                        ...(this.copilotVisionModels.length > 0 ?
                            {
                                enum: this.copilotVisionModels.map(m => m.id),
                                enumDescriptions: this.copilotVisionModels.map(m => m.name)
                            }
                        :   {}),
                        description: 'Copilot 视觉模型 ID'
                    }
                },
                required: ['model']
            }
        };

        base.allOf = [copilotRule, ...(base.allOf ?? [])];

        return base;
    }

    /**
     * 清理资源
     */
    static dispose(): void {
        if (this.fsProviderDisposable) {
            this.fsProviderDisposable.dispose();
            this.fsProviderDisposable = null;
        }

        this.eventDisposables.forEach(d => d.dispose());
        this.eventDisposables = [];

        if (this.onDidChangeFileEmitter) {
            this.onDidChangeFileEmitter.dispose();
            this.onDidChangeFileEmitter = null;
        }

        Logger.trace('Dynamic JSON Schema provider disposed');
    }
}

/*---------------------------------------------------------------------------------------------
 *  Token文件日志系统 - 类型定义
 *  补充 globalState 存储,提供详细的请求日志记录
 *--------------------------------------------------------------------------------------------*/

import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import type { BalanceQueryResult } from '../../quota/compatible/balanceQuery';
import type { DeepSeekStatusData } from '../../quota/statusAdapters/deepseek';
import type { MoonshotStatusData } from '../../quota/statusAdapters/moonshot';
import type { CommandCodeStatusData } from '../../quota/statusAdapters/commandcode';
import type { ClinePassStatusData } from '../../quota/statusAdapters/clinepass';
import type { ZhipuStatusData } from '../../quota/statusAdapters/zhipu';
import type { MiniMaxStatusData } from '../../quota/statusAdapters/minimax';
import type { KimiStatusData } from '../../quota/statusAdapters/kimi';
import type { OpenCodeStatusData } from '../../quota/statusAdapters/opencode';
import type { StepFunStatusData } from '../../quota/statusAdapters/stepfun';
import type { VolcengineStatusData } from '../../quota/statusAdapters/volcengine';
import type { ChatGPTStatusData, RateLimitWindow, RateLimitInfo } from '../../quota/codexQuota';
import type { GrokStatusData } from '../../quota/grokQuota';
import type {
    RequestClassificationMetadata,
    RequestContinuity
} from '../../handlers/classification/requestClassification';

/**
 * 成本分解日志格式（精简，用于 JSONL 存储）
 * 字段顺序固定：tokens: [input, output, cacheRead, cacheWrite]
 *              pricing: [input, output, cacheRead?, cacheWrite?]  USD/1M tokens
 *              cost:    [input, output, cacheRead?, cacheWrite?]  USD
 */
export type CostVector = [number, number, number?, number?];

export interface CurrencyCostBreakdownLog {
    pricing: CostVector;
    cost: CostVector;
    total: number;
}

export type CostBreakdownCurrency = 'USD' | 'RMB';

export interface NativeCostSplit {
    totalUsd: number;
    totalRmb: number;
    inputUsd: number;
    inputRmb: number;
    outputUsd: number;
    outputRmb: number;
    cacheReadUsd: number;
    cacheReadRmb: number;
    cacheWriteUsd: number;
    cacheWriteRmb: number;
}

export interface CostBreakdownLog {
    tokens: [number, number, number, number];
    pricing: CostVector;
    cost: CostVector;
    total: number;
    activeTier?: string;
    contextWindow?: number;
    /**
     * 原生定价币种列表。
     * 仅记录实际配置来源，不记录由汇率派生的币种；
     * 旧日志缺失时由读取侧按 currencies 推断。
     */
    nativeCurrencies?: CostBreakdownCurrency[];
    currencies?: {
        USD: CurrencyCostBreakdownLog;
        RMB?: CurrencyCostBreakdownLog;
    };
}

/**
 * 通用的 Token 使用数据格式 - 支持多个 SDK
 */
export interface GenericUsageData {
    // === OpenAI 格式 ===
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    cached_tokens?: number;
    prompt_tokens_details?: {
        cached_tokens?: number;
        audio_tokens?: number;
        [key: string]: number | undefined;
    };
    completion_tokens_details?: {
        reasoning_tokens?: number;
        audio_tokens?: number;
        [key: string]: number | undefined;
    };
    // === Anthropic/Claude 格式 ===
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
    // === Responses API 格式 ===
    input_tokens_details?: {
        cached_tokens?: number;
        [key: string]: number | undefined;
    };
    output_tokens_details?: {
        reasoning_tokens?: number;
        [key: string]: number | undefined;
    };

    // === usageMetadata（HTTP/SSE 网关返回）===
    // 不同网关字段名可能不同：有的用 responseTokenCount，有的用 candidatesTokenCount（都表示输出 token 数）。
    promptTokenCount?: number;
    responseTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
    cachedContentTokenCount?: number;
    toolUsePromptTokenCount?: number;
    thoughtsTokenCount?: number;
    serviceTier?: string;
    trafficType?: string;
    promptTokensDetails?: Array<{ modality?: string; tokenCount?: number }>;
    cacheTokensDetails?: Array<{ modality?: string; tokenCount?: number }>;
    candidatesTokensDetails?: Array<{ modality?: string; tokenCount?: number }>;
    toolUsePromptTokensDetails?: Array<{ modality?: string; tokenCount?: number }>;
    // === 其他字段 ===
    [key: string]: string | number | undefined | object;
}

/**
 * 原始 Token 使用数据 - 支持多个 SDK 的格式
 * 用于统一处理 Anthropic、OpenAI 等不同供应商的 usage 对象
 */
export type RawUsageData = Anthropic.Messages.Usage | OpenAI.Completions.CompletionUsage | GenericUsageData;

export function sanitizeRawUsage(rawUsage: GenericUsageData | null | undefined): GenericUsageData | null | undefined {
    if (!rawUsage || typeof rawUsage !== 'object') {
        return rawUsage;
    }

    if (!Object.prototype.hasOwnProperty.call(rawUsage, 'attribution')) {
        return rawUsage;
    }

    const sanitized = { ...rawUsage };
    delete sanitized.attribution;
    return sanitized;
}

export interface OTelTraceContextLog {
    traceId: string;
    spanId: string;
}

/**
 * Token请求日志条目
 * 每行一个JSON对象,记录一次完整的API请求
 */
/** 请求来源类型 */
export type RequestKind = string;

/** 会话恢复来源 */
export type SessionRecoverySource =
    | 'stateful-marker'
    | 'history-bridge'
    | 'trace-bridge'
    | 'turn-bridge'
    | 'summary-bridge-exact'
    | 'summary-bridge-embedded'
    | 'summary-bridge-truncated'
    | 'new-uuid';

export interface RequestStatusContext {
    icon: string;
    title: string;
    language: string;
    locale: string;
    timeZone: string;
}

export interface CompatibleRequestStatusData {
    queryScope?: 'provider';
    providerId: string;
    providerName: string;
    balanceInfo: BalanceQueryResult;
    lastUpdated?: string;
}

export type RequestRateLimitWindow = Omit<RateLimitWindow, 'reset_after_seconds'> &
    Partial<Pick<RateLimitWindow, 'reset_after_seconds'>>;

export interface CodexRequestStatusData extends Pick<ChatGPTStatusData, 'planType'> {
    codeReviewUsedPercent?: number;
    lastUpdated?: string;
    rateLimit: Partial<Pick<RateLimitInfo, 'allowed' | 'limit_reached'>> & {
        primary_window: RequestRateLimitWindow;
        secondary_window?: RequestRateLimitWindow;
    };
}

type RequestStatusPayload<Data> = Omit<Data, 'lastUpdated'> & { lastUpdated?: string };
type OptionalFields<Data, Fields extends keyof Data> = Omit<Data, Fields> & Partial<Pick<Data, Fields>>;

export type RequestCommandCodeWindow = OptionalFields<NonNullable<CommandCodeStatusData['fiveHour']>, 'exceeded'>;
type RequestCommandCodeData = Omit<CommandCodeStatusData, 'fiveHour' | 'weekly'> & {
    fiveHour?: RequestCommandCodeWindow;
    weekly?: RequestCommandCodeWindow;
};
type RequestKimiData = Omit<KimiStatusData, 'summary' | 'windows'> & {
    summary: OptionalFields<KimiStatusData['summary'], 'limit' | 'used'>;
    windows: Array<
        Omit<KimiStatusData['windows'][number], 'detail'> & {
            detail: OptionalFields<KimiStatusData['windows'][number]['detail'], 'limit' | 'used'>;
        }
    >;
};
type RequestOpenCodeData = Omit<OpenCodeStatusData, 'windows'> & {
    windows: Array<OptionalFields<OpenCodeStatusData['windows'][number], 'status'>>;
};
type RequestGrokData = Omit<GrokStatusData, 'usage'> & {
    usage: OptionalFields<GrokStatusData['usage'], 'usedPercent' | 'windowMinutes'>;
};

export type RequestStatusData =
    | { provider: 'deepseek'; data: RequestStatusPayload<DeepSeekStatusData> }
    | { provider: 'moonshot'; data: RequestStatusPayload<MoonshotStatusData> }
    | { provider: 'commandcode'; data: RequestStatusPayload<RequestCommandCodeData> }
    | { provider: 'clinepass'; data: RequestStatusPayload<ClinePassStatusData> }
    | {
          provider: 'minimax-token';
          data: { limits: Array<Omit<MiniMaxStatusData['limits'][number], 'label'> & { label?: string }> };
      }
    | { provider: 'kimi'; data: RequestKimiData }
    | { provider: 'opencode'; data: RequestStatusPayload<RequestOpenCodeData> }
    | { provider: 'codex'; data: RequestStatusPayload<CodexRequestStatusData> }
    | { provider: 'grok'; data: RequestStatusPayload<RequestGrokData> }
    | { provider: 'zhipu'; data: ZhipuStatusData }
    | { provider: 'stepfun'; data: RequestStatusPayload<StepFunStatusData> }
    | { provider: 'volcengine'; data: RequestStatusPayload<VolcengineStatusData> }
    | { provider: 'compatible'; data: CompatibleRequestStatusData };

export type RequestStatusSnapshot = RequestStatusData & {
    version: 1;
    queriedAt: number;
    context?: RequestStatusContext;
};

export interface RequestBalanceLog {
    queriedAt: number;
    entries: Array<BalanceQueryResult & { id: string }>;
    statusSnapshots?: RequestStatusSnapshot[];
}

export interface TokenRequestLog {
    /** 请求ID */
    requestId: string;
    /** 时间戳 (毫秒) */
    timestamp: number;
    /** ISO时间字符串 */
    isoTime: string;
    /** 提供商Key */
    providerKey: string;
    /** 提供商显示名 */
    providerName: string;
    /** 实际请求密钥的完整 SHA-256；旧日志或未派发请求可缺失。 */
    apiKeyHash?: string;
    /** 配置名称的请求时快照，不随后续改名回填。 */
    apiKeyName?: string;
    balance?: RequestBalanceLog | null;
    /** 模型ID */
    modelId: string;
    /** 模型名称 */
    modelName: string;
    /** 预估输入token */
    estimatedInput: number;
    /** 增量预估增量：本请求新增 token 数（仅增量模式有值） */
    estimatedIncrement?: number;
    /** 原始 usage 对象 (请求完成时存储，支持多种提供商格式) */
    rawUsage: GenericUsageData | null;
    /** 请求状态 */
    status: 'estimated' | 'completed' | 'failed' | 'cancelled';
    /** 最大输入token(上下文窗口大小) */
    maxInputTokens?: number;
    /** 请求来源类型（main-agent / git-commit-message / chat-title 等） */
    requestKind?: RequestKind;
    requestClassification?: RequestClassificationMetadata;
    requestContinuity?: RequestContinuity;
    /** 会话ID */
    sessionId?: string;
    /** 子会话ID（仅子代理请求有值），用于子代理级用量归属与负载均衡分析 */
    subSessionId?: string;
    /** 会话ID 的恢复来源，用于观测 stateful/summary-bridge/new uuid 命中情况 */
    sessionRecoverySource?: SessionRecoverySource;
    /**
     * 会话标题快照（记录时的当前值）：仅 VS Code 正式标题（generated），缺省表示无标题。
     * UI 展示以 SessionTitleService 的权威映射为准（见 usagesManager.getDateRecords enrich）。
     */
    sessionTitle?: string;
    /** 请求发起方（扩展 key 或 core） */
    requestInitiator?: string;
    /** CapturingToken 关联 ID */
    capturingTokenCorrelationId?: string;
    /** OpenTelemetry trace 上下文 */
    otelTraceContext?: OTelTraceContextLog;
    /** Copilot 侧 telemetry turn 序号 */
    telemetryTurn?: number;
    /** 实际发起上游请求的时间戳（用于 TTFT/最终统计，不含限流排队） */
    requestMetricStartTime?: number;
    /** 本次请求是否经历过限流排队/等待 */
    wasThrottled?: boolean;
    /** 流开始时间 (毫秒时间戳) */
    streamStartTime?: number;
    /** 流结束时间 (毫秒时间戳) */
    streamEndTime?: number;
    /** 实时输出速度 (tokens/s)，由 live metrics streaming 期间注入，最终值以 usage 回写为准 */
    outputSpeed?: number;
    /** 输出 token 数（streaming 期间为预估值，最终值以 usage 回写为准） */
    outputTokens?: number;
    /**
     * 客户端预估成本（USD）
     * 由 Handler 在请求完成后通过 calculateCostWithBreakdown 计算，
     * 基于实际用量和模型定价估算，非 API 实际账单。
     * 用于请求记录展示和聚合统计。
     */
    estimatedCost?: number;
    /**
     * 成本计算明细（命中单价、成本组成等）
     * 由 Handler 在请求完成后通过 calculateCostWithBreakdown 计算并写入，
     * 用于最终日志中记录完整的成本分解信息。
     */
    costBreakdown?: CostBreakdownLog;
}

/**
 * 文件路径信息
 */
export interface LogFilePath {
    /** 日期字符串 (YYYY-MM-DD) */
    date: string;
    /** 小时 (0-23) */
    hour: number;
    /** 日期文件夹路径 */
    dateFolder: string;
    /** 小时文件名 (HH.jsonl) */
    hourFileName: string;
    /** 完整文件路径 */
    fullPath: string;
}

/**
 * 基础统计数据（通用字段）
 */
export interface BaseStats {
    estimatedInput: number;
    actualInput: number;
    cacheTokens: number;
    /** 平均首 Token 延迟(毫秒) - 已聚合后的结果，写入缓存文件 */
    firstTokenLatency?: number;
    /** 平均输出速度 (tokens/s) - 已聚合后的结果，写入缓存文件 */
    outputSpeeds?: number;
    outputTokens: number;
    requests: number;
    /** 具备成本统计信息的请求数 */
    costedRequests: number;
    /** 具备精确 RMB 定价信息的请求数 */
    rmbExactRequests: number;
    /** 预估成本总计 (USD) */
    estimatedCost: number;
    /** 预估成本总计 (RMB；无精确定价时按 USD×7 估算) */
    estimatedCostRmb: number;
    /** 成本分解：输入成本 (USD) */
    inputCost: number;
    /** 成本分解：输入成本 (RMB；无精确定价时按 USD×7 估算) */
    inputCostRmb: number;
    /** 成本分解：输出成本 (USD) */
    outputCost: number;
    /** 成本分解：输出成本 (RMB；无精确定价时按 USD×7 估算) */
    outputCostRmb: number;
    /** 成本分解：缓存读取成本 (USD) */
    cacheReadCost: number;
    /** 成本分解：缓存读取成本 (RMB；无精确定价时按 USD×7 估算) */
    cacheReadCostRmb: number;
    /** 成本分解：缓存写入成本 (USD) */
    cacheWriteCost: number;
    /** 成本分解：缓存写入成本 (RMB；无精确定价时按 USD×7 估算) */
    cacheWriteCostRmb: number;
    /** 原生币种拆分汇总：USD 原生部分与 RMB 原生部分分别累计 */
    nativeCosts?: NativeCostSplit;
}

/**
 * Token 统计数据（总计）
 * 扩展基础统计，添加完成/失败状态
 */
export interface TokenStats extends BaseStats {
    completedRequests: number;
    failedRequests: number;
    cancelledRequests: number;
}

/**
 * FileLogger 内部使用的模型统计
 * 扩展基础统计，添加模型名称
 */
export interface FileLoggerModelStats extends BaseStats {
    modelName: string;
}

/**
 * FileLogger 内部使用的提供商统计
 * 扩展基础统计，添加提供商名称和模型分组
 * 注意：providerKey 已作为 Record 的 key，无需在对象内重复存储
 */
export interface FileLoggerProviderStats extends TokenStats {
    providerName: string;
    models: Record<string, FileLoggerModelStats>;
}

/**
 * 每小时统计（用于 hourly）
 * 包含总计、提供商和模型的统计信息，用于差分计算的缓存
 */
export interface HourlyStats extends TokenStats {
    /** 日志文件修改时间戳 (用于缓存验证) */
    modifiedTime: number;
    /** 按提供商分组 (直接使用 providerId 作为 key) */
    providers: Record<string, FileLoggerProviderStats>;
}

/**
 * 统计结果(从文件读取后计算)
 * 也是 stats.json 的文件结构
 */
export interface TokenUsageStatsFromFile {
    /** 代码版本时间戳 - 用于判断缓存是否由当前版本代码生成 */
    versionTimestamp?: number;
    /** 记录指纹 - 用于增量判断：records:completed:failed:maxStreamEndTime */
    recordSignature?: string;
    snapshotSourceVersion?: string;
    /** 总计 */
    total: TokenStats;
    /** 按提供商分组 (直接使用 providerId 作为 key) */
    providers: Record<string, FileLoggerProviderStats>;
    /** 每小时合计 (仅日期统计包含此字段) */
    hourly?: Record<string, HourlyStats>;
}

/**
 * 日期索引条目（用于 index.json）
 */
export interface DateIndexEntry {
    total_input: number;
    total_cache: number;
    total_output: number;
    total_requests: number;
    total_cost: number;
    /** RMB 成本合计（无精确定价时按 USD×7 估算） */
    total_cost_rmb?: number;
    /** 原生 USD 成本部分 */
    native_total_cost?: number;
    /** 原生 RMB 成本部分 */
    native_total_cost_rmb?: number;
}

/**
 * 日期索引文件结构
 * 用于快速浏览日期列表，无需加载每个日期的完整统计
 */
export interface DateIndex {
    /** 代码版本时间戳 - 用于判断缓存是否由当前版本代码生成 */
    versionTimestamp?: number;
    dates: Record<string, DateIndexEntry>;
}

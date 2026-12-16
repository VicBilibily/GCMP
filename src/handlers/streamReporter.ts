/*---------------------------------------------------------------------------------------------
 *  统一流式响应报告器
 *  为所有 Handler 提供统一的 progress.report 策略
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as crypto from 'node:crypto';
import { buildCopilotUsageData } from '../utils/model/copilotUsage';
import { Logger } from '../utils/runtime/logger';
import {
    encodeStatefulMarker,
    GeminiThoughtSignatureMarker,
    MarkerUsage,
    StatefulMarkerContainer,
    StatefulMarkerToolCall
} from './stateful/statefulMarker';
import { toOptionalStatefulMarkerField } from './stateful/statefulMarkerCodec';
import { CustomDataPartMimeTypes } from './types';
import { ThinkingBuffer, SignatureBuffer, ToolCallAccumulator } from './buffers';
import { LiveMetricsTracker } from './liveMetricsTracker';
import type { LiveStreamMetricEvent } from './liveMetrics';
import { uniquifyCallId } from './toolCallIdUtils';
import { TokenCounter } from '../utils/model/tokenCounter';
import type { TikTokenizer } from '@microsoft/tiktokenizer';

const USAGE_DATA_ENCODER = new TextEncoder();

/**
 * 将字符串序列化为工具参数 JSON（用于完整 tool call 路径的字符与 token 统计）
 */
function stringifyToolArgs(args: Record<string, unknown> | object): string | undefined {
    try {
        return JSON.stringify(args) ?? undefined;
    } catch {
        return undefined;
    }
}

export type StatefulMarkerPartial = Omit<StatefulMarkerContainer, 'extension' | 'provider' | 'modelId' | 'sdkMode'>;

/**
 * StreamReporter 配置选项
 */
export interface StreamReporterOptions {
    /** 模型显示名称 */
    modelName: string;
    /** 模型 ID */
    modelId: string;
    /** 提供商名称 */
    provider: string;
    /** SDK 模式 */
    sdkMode: StatefulMarkerContainer['sdkMode'];
    /** Progress 报告器 */
    progress: vscode.Progress<vscode.LanguageModelResponsePart2>;
    /** 会话 ID（可选，如果不提供则自动生成） */
    sessionId?: string;
    /** 子会话 ID（可选，仅子代理请求传入，随 StatefulMarker 回写供下轮读回） */
    subSessionId?: string;
    /** 请求 ID（可选，用于实时指标） */
    requestId?: string;
    /** 请求开始时间戳（可选，用于实时指标） */
    requestStartTime?: number;
    /** 实时指标回调（可选） */
    onLiveMetrics?: (event: LiveStreamMetricEvent) => void;
    /**
     * 共享的 tokenizer 实例（可选）。注入后会用于实时估算输出 token 数。
     * 失败/未注入时降级为只统计字符数，不影响 chars/s 速度统计。
     */
    tokenizer?: TikTokenizer;
}

/**
 * 统一流式响应报告器
 *
 * 架构说明：
 * StreamReporter 自身只负责"协调调度"和"最终输出"，具体的内容累积逻辑委托给
 * src/handlers/buffers/ 下的四个专用 Buffer 类：
 * - ThinkingBuffer: 思考链缓冲，管理 thinking id 生命周期，输出 LanguageModelThinkingPart
 * - SignatureBuffer: 签名缓冲，累积 signature 供 StatefulMarker 持久化
 * - ToolCallAccumulator: 工具调用分片累积，结束时输出 CompletedToolCall
 *
 * 核心流程：
 * 1. Handler 持续调用 bufferThinking / reportText / accumulateToolCall / bufferSignature 等方法
 * 2. Thinking/Signature/ToolCall 由各自缓冲器管理；文本收到后立即透传
 * 3. 遇到工具调用开始时，直接结束当前思维链
 * 4. 流结束时调用 flushAll，依次输出剩余 signature、结束思维链、未完成 tool call 和 StatefulMarker
 *
 * 关键实现约定：
 * - accumulateToolCall 首次创建某 index 的 buffer 时立即 endThinkingChain
 * - 工具调用完成时先 flushSignature，再结束思维链并输出调用
 * - flushSignature 输出"空文本 + signature"的 ThinkingPart，不消费 thinking buffer 内容
 * - flushAll 中 signature 在 endThinkingChain 之前输出
 */
export class StreamReporter {
    private readonly modelName: string;
    private readonly modelId: string;
    private readonly provider: string;
    private readonly sdkMode: StatefulMarkerContainer['sdkMode'];
    private thoughtSignature: string | null = null;
    private readonly progress: vscode.Progress<vscode.LanguageModelResponsePart2>;
    private readonly tracker: LiveMetricsTracker;

    private readonly thinkingBuffer = new ThinkingBuffer();
    private readonly signatureBuffer = new SignatureBuffer();
    private readonly toolCallAccumulator = new ToolCallAccumulator();
    /** 响应级工具调用 id 去重集合：重复 id 改名，避免重复 id 沉淀进聊天历史 */
    private readonly reportedToolCallIds = new Set<string>();
    /** 当前轮次发出的工具调用明细，供 StatefulMarker 在 stateful 增量回放时重建 tool_use / tool_calls */
    private readonly reportedToolCalls: StatefulMarkerToolCall[] = [];

    private readonly sessionId: string;
    private readonly subSessionId: string | undefined;
    private responseId: string | null = null;
    private hasToolCalls = false;
    private hasReceivedContent = false;
    private hasThinkingContent = false;
    private geminiTextPartIndex = 0;
    private geminiThoughtPartIndex = 0;
    private geminiStandalonePartIndex = 0;
    /** 累积当前轮次的加密推理项（openai-responses encrypted_content），供 StatefulMarker 持久化 */
    private readonly encryptedReasonings: Array<{ encryptedContent: string; reasoningId?: string }> = [];
    /** 累积当前轮次的 anthropic redacted_thinking 加密 data 列表，供 StatefulMarker 持久化 */
    private readonly encryptedThinkingData: string[] = [];
    /** Gemini thoughtSignature 必须与原始响应 Part 保持绑定 */
    private readonly geminiThoughtSignatures: GeminiThoughtSignatureMarker[] = [];

    /**
     * 安全获取共享 tokenizer 实例。未初始化或加载失败时返回 undefined，
     * 所有 token 估算降级为只统计字符数。
     */
    private static tryGetSharedTokenizer(): TikTokenizer | undefined {
        try {
            return TokenCounter.getSharedTokenizer();
        } catch {
            return undefined;
        }
    }

    constructor(options: StreamReporterOptions) {
        this.modelName = options.modelName;
        this.modelId = options.modelId;
        this.provider = options.provider;
        this.sdkMode = options.sdkMode;
        this.progress = options.progress;
        this.sessionId = options.sessionId || crypto.randomUUID();
        this.subSessionId = options.subSessionId;
        this.tracker = new LiveMetricsTracker({
            requestId: options.requestId,
            requestStartTime: options.requestStartTime,
            providerName: options.provider,
            modelName: options.modelName,
            onLiveMetrics: options.onLiveMetrics,
            // 共享 tokenizer 由 tracker 内部按阈值批量 encode，避免每个 chunk 都触发计算
            tokenizer: options.tokenizer ?? StreamReporter.tryGetSharedTokenizer()
        });
    }

    /**
     * 标记流已开始（由 handler 在设置 streamStartTime 的同一时刻调用，共用同一个时间戳）。
     * 详见 LiveMetricsTracker.markStreamStarted。
     */
    markStreamStarted(streamStartTime: number): void {
        this.tracker.markStreamStarted(streamStartTime);
    }

    /**
     * 获取已记录的流开始时间（只读，不触发指标事件）。
     */
    getMetricStreamStartTime(): number | undefined {
        return this.tracker.getMetricStreamStartTime();
    }

    /**
     * 心跳：触发受节流的实时指标更新（不固定首流时间）。
     */
    heartbeat(): void {
        this.tracker.heartbeat();
    }

    /**
     * 结束实时指标上报（幂等）。
     */
    finishMetrics(): void {
        this.tracker.finishMetrics();
    }

    /**
     * 设置响应 ID（从首个 chunk 的 id 字段提取）
     */
    setResponseId(id: string): void {
        if (!this.responseId) {
            this.responseId = id;
        }
    }

    /**
     * 报告文本内容（收到后立即输出，用于 delta 事件）
     */
    reportText(content: string): void {
        // 输出 content 前，先结束当前思维链
        this.endThinkingChain();

        const partIndex = this.geminiTextPartIndex++;
        this.consumeThoughtSignature({ partKind: 'text', partIndex });

        this.hasReceivedContent = true;

        // 实时指标：传原始文本给 tracker，由其按阈值批量 encode（避免每个 chunk 都触发计算）
        this.tracker.reportOutput(content);
        this.progress.report(new vscode.LanguageModelTextPart(content));
    }

    /** 完整工具调用；countArgs=false 避免参数双计数，recordOutputTime=false 不更新时间窗。 */
    reportToolCall(
        callId: string,
        name: string,
        args: Record<string, unknown> | object,
        options: { countArgs?: boolean; recordOutputTime?: boolean } = {}
    ): void {
        this.endThinkingChain();

        const uniqueCallId = this.dedupeToolCallId(callId);
        this.consumeThoughtSignature({ callId: uniqueCallId, name });

        // 完整 tool arguments 也是 provider 实际回传的一部分；
        // 用于不提供 argument delta、只提供完整 tool call 的 provider/SDK 路径。
        const argsJson = stringifyToolArgs(args);
        if ((options.countArgs ?? true) && argsJson) {
            if (options.recordOutputTime === false) {
                this.tracker.reportOutputTokens(argsJson);
            } else {
                this.tracker.reportOutput(argsJson);
            }
        }
        // 补回 name + id + type + JSON 结构开销，让预估 token 接近 provider 实际计费值
        // （countArgs=false 时 args 已通过 reportToolArgDelta 累计，这里只补非 args 部分）
        if (argsJson) {
            this.tracker.reportToolCallOverhead(this.sdkMode, name, argsJson);
        }

        this.progress.report(new vscode.LanguageModelToolCallPart(uniqueCallId, name, args));
        this.hasReceivedContent = true;
        this.hasToolCalls = true;

        // gemini 通道的 marker 已保存完整原生命名内容（geminiContents），这里不重复记录工具入参
        if (this.sdkMode !== 'gemini') {
            this.reportedToolCalls.push({ id: uniqueCallId, name, argumentsJson: argsJson ?? '{}' });
        }

        Logger.info(`[${this.modelName}] Successfully processed tool call: ${name} toolCallId: ${uniqueCallId}`);
    }

    /** 上游在同一响应内重复下发相同工具调用 id 时改写为唯一 id */
    private dedupeToolCallId(callId: string): string {
        const uniqueCallId = uniquifyCallId(this.reportedToolCallIds, callId);
        if (uniqueCallId !== callId) {
            Logger.warn(
                `[${this.modelName}] duplicate tool call id ${callId} in one response, renamed to ${uniqueCallId}`
            );
        }
        return uniqueCallId;
    }

    /**
     * 直接报告完整的工具结果（用于原生 server tool 等场景）
     */
    reportToolResult(callId: string, content: string | vscode.LanguageModelTextPart[]): void {
        this.endThinkingChain();

        const parts = typeof content === 'string' ? [new vscode.LanguageModelTextPart(content)] : content;
        this.progress.report(new vscode.LanguageModelToolResultPart(callId, parts));
        this.hasReceivedContent = true;
    }

    /**
     * 上报工具调用参数增量（仅更新速度统计，不触发 progress.report）
     * 适用于 handler 自行管理 tool call 缓冲的场景（如 Anthropic handler 的 input_json_delta）
     * 只用于 provider raw tool-argument delta；不要用于本地 tool result 或工具执行输出
     *
     * @param deltaText 增量原始文本（用于同步 encode 估算 token）
     */
    reportToolArgDelta(deltaText: string): void {
        this.tracker.reportOutput(deltaText);
    }

    /** 记录无文本载荷的实际模型输出事件，例如 Gemini 完整 functionCall。 */
    reportOutputEvent(): void {
        this.tracker.reportOutputEvent();
    }

    setThoughtSignature(signature: string): void {
        this.thoughtSignature = signature;
    }

    private consumeThoughtSignature(target: Omit<GeminiThoughtSignatureMarker, 'signature'>): void {
        const signature = this.thoughtSignature;
        if (!signature) {
            return;
        }

        this.progress.report(new vscode.LanguageModelThinkingPart('', undefined, { signature }));
        this.thoughtSignature = null;

        if (this.sdkMode === 'gemini') {
            this.geminiThoughtSignatures.push({ ...target, signature });
        }
    }

    /**
     * 上报 Copilot 可识别的 usage DataPart，用于更新上下文窗口 token 统计。
     * 若提供 nanoAiu，一并写入 copilot_usage.total_nano_aiu 供 Copilot 计费体系读取。
     */
    reportUsage(rawUsage: unknown, nanoAiu?: number): void {
        const usageData = buildCopilotUsageData(rawUsage, nanoAiu);
        if (!usageData) {
            return;
        }

        this.progress.report(
            new vscode.LanguageModelDataPart(
                USAGE_DATA_ENCODER.encode(JSON.stringify(usageData)),
                CustomDataPartMimeTypes.Usage
            )
        );
    }

    /**
     * 缓冲思考内容（收到后立即输出，用于 delta 事件）
     */
    bufferThinking(content: string): void {
        const partIndex = this.geminiThoughtPartIndex++;
        this.consumeThoughtSignature({ partKind: 'thought', partIndex });

        // 实时指标：传原始文本给 tracker，由其按阈值批量 encode
        this.tracker.reportOutput(content);

        this.thinkingBuffer.append(content);
        this.hasThinkingContent = true;

        const part = this.thinkingBuffer.flush();
        if (part) {
            this.progress.report(part);
        }
    }

    flushThinking(_context: string): void {
        const part = this.thinkingBuffer.flush();
        if (part) {
            this.progress.report(part);
        }
    }

    accumulateToolCall(
        index: number,
        id: string | undefined,
        name: string | undefined,
        argsFragment: string | undefined,
        choiceIndex = 0
    ): void {
        if (this.toolCallAccumulator.isCompleted(index, choiceIndex)) {
            return;
        }
        const { isNew } = this.toolCallAccumulator.accumulate(index, id, name, argsFragment, choiceIndex);

        // 首次为该 index 创建工具调用 buffer 时，直接结束思维链。
        if (isNew) {
            this.endThinkingChain();
        }

        // tool argument delta 是 provider 实际回传的一部分，计入 token 估算
        if (argsFragment) {
            this.tracker.reportOutput(argsFragment);
        }
    }

    discardToolCalls(choiceIndex?: number): void {
        this.toolCallAccumulator.discard(choiceIndex);
    }

    flushToolCalls(choiceIndex?: number): void {
        this.flushSignature();
        for (const tool of this.toolCallAccumulator.flushAll(choiceIndex)) {
            this.reportToolCall(tool.toolCallId, tool.name, tool.args, { countArgs: false });
        }
    }

    /**
     * Anthropic 特殊：缓冲签名内容
     */
    bufferSignature(content: string): void {
        this.signatureBuffer.append(content);
    }

    /**
     * Anthropic 特殊：输出完整签名并关联到当前 thinking
     *
     * 输出空文本 + signature metadata 的 ThinkingPart，不消费 thinking buffer 内容
     * （签名独立于思考文本输出）。
     */
    flushSignature(): void {
        if (!this.signatureBuffer.hasPending) {
            return;
        }
        if (!this.thinkingBuffer.isActive) {
            this.thinkingBuffer.append('');
            this.tracker.reportOutputEvent();
            this.hasThinkingContent = true;
        }
        const signature = this.signatureBuffer.take();
        const part = this.thinkingBuffer.buildSignaturePart(signature);
        if (part) {
            this.progress.report(part);
            Logger.trace(`[${this.modelName}] Reported signature metadata: ${signature.length} chars`);
        }
    }

    /**
     * 结束当前思维链（输出空的 ThinkingPart）
     * 公开方法，允许在 Responses API 等场景中手动结束思维链
     */
    endThinkingChain(): void {
        const chainId = this.thinkingBuffer.activeId;
        const part = this.thinkingBuffer.endChain();
        if (part) {
            this.progress.report(part);
            Logger.trace(`[${this.modelName}] Ended thinking chain: ${chainId}`);
        }
    }

    /**
     * OpenAI Responses API 专用：输出加密思考内容
     * 同时作为占位符显示给用户，并将 encryptedContent 存入 metadata 供下轮对话传回
     * @param encryptedContent 加密内容 (encrypted_content)
     * @param reasoningId 推理项的原始 id，官方实现必须保留此 id 用于回传 (extractThinkingData)
     * @param summaryText 摘要文本，仅当未经流式传输时传入避免重复（默认显示为占位）
     */
    reportEncryptedThinking(encryptedContent: string, reasoningId?: string, summaryText?: string[]): void {
        if (!encryptedContent) {
            return;
        }
        this.tracker.reportOutputEvent();
        // 确保先结束之前的思维链
        this.endThinkingChain();
        // 累积到 marker，供历史 ThinkingPart 被剥离时按 openai-responses 格式恢复加密 reasoning
        this.encryptedReasonings.push({ encryptedContent, reasoningId });
        // 占位符文本 + redactedData + reasoningId metadata 合并输出一个 ThinkingPart
        // id 使用 undefined（不加入 streaming chain），reasoningId 仅存于 metadata 用于重建
        const text = summaryText?.join('') || '';
        // 摘要未经流式传输（未进 thinkingBuffer 流），静默补入完整缓冲供 StatefulMarker 持久化，
        // 否则历史 ThinkingPart 被剥离后明文回放通道无法从 marker 恢复该摘要
        this.thinkingBuffer.appendComplete(text);
        this.progress.report(
            new vscode.LanguageModelThinkingPart(text, undefined, {
                redactedData: encryptedContent,
                reasoningId: reasoningId,
                provider: this.provider,
                modelId: this.modelId
            })
        );
        this.hasThinkingContent = true;
    }

    /**
     * Anthropic 专用：输出 redacted_thinking 加密思考内容
     * 同时作为占位符显示给用户（metadata.redactedData），并累积供 StatefulMarker 持久化，
     * 供历史 ThinkingPart 被剥离时按 anthropic 格式恢复 redacted_thinking 块
     * @param redactedData redacted_thinking 的加密 data
     */
    reportRedactedThinking(redactedData: string): void {
        if (!redactedData) {
            return;
        }
        this.tracker.reportOutputEvent();
        this.endThinkingChain();
        this.encryptedThinkingData.push(redactedData);
        this.progress.report(
            new vscode.LanguageModelThinkingPart('', undefined, {
                redactedData,
                provider: this.provider,
                modelId: this.modelId
            })
        );
        this.hasThinkingContent = true;
    }

    /**
     * 完成流处理，输出所有剩余内容
     * @param finishReason 结束原因
     * @param customStatefulData 自定义的 StatefulMarker 数据（可选，用于 Responses API 等特殊场景）
     * @param finalUsage API 返回的 usage 数据（可选），写入 stateful marker 的 usage 供下轮增量预估
     * @returns 是否有内容输出
     */
    flushAll(finishReason: string | null, customStatefulData?: StatefulMarkerPartial, finalUsage?: unknown): boolean {
        if (finishReason) {
            Logger.debug(`[${this.modelName}] Stream finished, reason: ${finishReason}`);
        }

        if (this.thoughtSignature) {
            this.consumeThoughtSignature({
                partKind: 'standalone',
                partIndex: this.geminiStandalonePartIndex++
            });
        }

        // 1. 输出剩余签名（Anthropic 特殊，紧跟在思维链结束之前）
        if (this.signatureBuffer.hasPending) {
            this.flushSignature();
        }

        // 2. 结束思维链（在工具调用之前）
        this.endThinkingChain();

        // 3. 处理未完成的工具调用（如果有）
        this.flushToolCalls();

        // 4. 报告 StatefulMarker
        this.reportStatefulMarker(customStatefulData, finalUsage);

        // 5. 结束实时指标上报
        this.finishMetrics();

        return this.hasReceivedContent || this.hasThinkingContent;
    }

    /**
     * 获取是否已接收到内容
     */
    get hasContent(): boolean {
        return this.hasReceivedContent || this.hasThinkingContent;
    }

    /**
     * 获取会话 ID
     */
    getSessionId(): string {
        return this.sessionId;
    }

    /**
     * 获取响应 ID
     */
    getResponseId(): string | null {
        return this.responseId;
    }

    /**
     * 获取模型名称
     */
    getModelName(): string {
        return this.modelName;
    }

    /**
     * 报告 StatefulMarker DataPart
     *
     * completeThinking / completeSignature 通过 base64url 编码安全传递，
     * 避免 VS Code 聊天历史序列化管道因特殊字符（\n, \\, \", 等）导致的截断。
     * 详见 statefulMarkerCodec.ts 的 JSON_PAYLOAD_PREFIX 说明。
     */
    private reportStatefulMarker(statefulMarkerData?: StatefulMarkerPartial, finalUsage?: unknown): void {
        const completeThinking =
            statefulMarkerData?.devin?.thinkingRedacted ?
                undefined
            :   toOptionalStatefulMarkerField(this.thinkingBuffer.completeContent);
        const completeSignature = toOptionalStatefulMarkerField(this.signatureBuffer.completeContent);

        // 从 finalUsage 构建 usage：归一化后的 prompt_tokens / completion_tokens / total_tokens
        let innerUsage: MarkerUsage | undefined;
        if (finalUsage) {
            const usageData = buildCopilotUsageData(finalUsage);
            if (usageData) {
                innerUsage = {
                    prompt_tokens: usageData.prompt_tokens,
                    completion_tokens: usageData.completion_tokens,
                    total_tokens: usageData.total_tokens
                };
            }
        }

        const marker = encodeStatefulMarker(this.modelId, {
            ...Object.assign(
                {
                    sessionId: this.sessionId,
                    subSessionId: this.subSessionId,
                    responseId: this.responseId ?? ''
                },
                statefulMarkerData
            ),
            completeThinking,
            completeSignature,
            encryptedReasoning: this.encryptedReasonings.length > 0 ? [...this.encryptedReasonings] : undefined,
            encryptedThinkingData: this.encryptedThinkingData.length > 0 ? [...this.encryptedThinkingData] : undefined,
            geminiThoughtSignatures:
                this.geminiThoughtSignatures.length > 0 ? [...this.geminiThoughtSignatures] : undefined,
            hasToolCalls: this.hasToolCalls,
            toolCalls: this.reportedToolCalls.length > 0 ? [...this.reportedToolCalls] : undefined,
            usage: innerUsage,
            provider: this.provider,
            modelId: this.modelId,
            sdkMode: this.sdkMode
        });
        this.progress.report(new vscode.LanguageModelDataPart(marker, CustomDataPartMimeTypes.StatefulMarker));
    }
}

import * as vscode from 'vscode';
import { normalizeDevinToken } from '../../cli/auth/devinAuth';
import type { ModelChatResponseOptions, ModelConfig } from '../../types/sharedTypes';
import { TokenUsagesManager } from '../../usages/usagesManager';
import { ConfigManager } from '../../utils/config/configManager';
import { calculateCostWithBreakdown, toCostBreakdownLog, toNanoAiu } from '../../utils/pricing/costCalculator';
import { markFinalStatusRecorded } from '../../utils/runtime/finalStatusMarker';
import { isCancellationError } from '../../utils/text/cancellationError';
import { emitLiveMetrics } from '../liveMetrics';
import { StreamReporter } from '../streamReporter';
import { resolveVariant } from './catalog';
import { DevinClient, DevinError } from './connect';
import { convertDevinMessages } from './messages';
import { DevinStream } from './stream';
import { encodeChat } from './wire';

export async function handleDevinRequest(
    model: vscode.LanguageModelChatInformation,
    config: ModelConfig,
    messages: readonly vscode.LanguageModelChatMessage[],
    options: vscode.ProvideLanguageModelChatResponseOptions,
    progress: vscode.Progress<vscode.LanguageModelResponsePart2>,
    requestId: string,
    sessionId: string,
    token: vscode.CancellationToken,
    apiKey: string | undefined,
    onDispatched: (time: number) => void,
    wasThrottled: boolean
): Promise<void> {
    if (token.isCancellationRequested) {
        throw new vscode.CancellationError();
    }
    const credential = normalizeDevinToken(apiKey ?? '');
    const variant = resolveVariant(config, options.modelConfiguration as ModelChatResponseOptions | undefined);
    const conversation = convertDevinMessages(messages, variant.uid, config.capabilities.imageInput);
    const subSessionId = (options.modelOptions as { subSessionId?: string } | undefined)?.subSessionId;
    const tools = options.tools ?? [];
    const required = options.toolMode === vscode.LanguageModelChatToolMode.Required;
    if (required) {
        conversation.system += '\nYou must call at least one of the provided tools in this response.';
    }
    const payload = encodeChat(credential, {
        ...conversation,
        uid: variant.uid,
        sessionId: JSON.stringify([sessionId, subSessionId]),
        maxOutputTokens: Math.min(config.maxOutputTokens, model.maxOutputTokens),
        tools
    });
    // Devin 在 protobuf 元数据和 HTTP 头中都携带凭据，禁止录入 HAR。
    const client = new DevinClient(
        ConfigManager.createProxyAwareFetch({ providerKey: 'devin', modelConfig: config, skipHar: true })
    );
    const controller = new AbortController();
    const cancellation = token.onCancellationRequested(() => controller.abort());
    const requestMetricStartTime = Date.now();
    const reporter = new StreamReporter({
        modelName: model.name,
        modelId: model.id,
        provider: 'devin',
        sdkMode: 'devin',
        progress: {
            report(part) {
                progress.report(part);
                controller.signal.throwIfAborted();
            }
        },
        sessionId,
        subSessionId,
        requestId,
        requestStartTime: requestMetricStartTime,
        onLiveMetrics: emitLiveMetrics
    });
    const stream = new DevinStream(reporter, tools);
    let recorded = false;
    const record = (status: 'completed' | 'cancelled' | 'failed') => {
        if (recorded) {
            return;
        }
        recorded = true;
        const usage = stream.usage;
        const cost = calculateCostWithBreakdown(usage, variant.tokenPricing, new Date(requestMetricStartTime));
        if (usage && status !== 'cancelled') {
            try {
                reporter.reportUsage(usage, cost ? toNanoAiu(cost.total) : undefined);
            } catch {
                // 宿主可能已取消进度通道，不能重复结算或重试已经生成的响应。
            }
        }
        if (requestId) {
            TokenUsagesManager.instance.updateActualTokens({
                requestId,
                sessionId,
                rawUsage: usage,
                status: token.isCancellationRequested ? 'cancelled' : status,
                requestMetricStartTime,
                wasThrottled,
                streamStartTime: reporter.getMetricStreamStartTime(),
                streamEndTime: Date.now(),
                estimatedCost: cost?.total,
                costBreakdown: cost ? toCostBreakdownLog(cost) : undefined
            });
        }
    };
    try {
        onDispatched(requestMetricStartTime);
        for await (const frame of client.chat(credential, payload, controller.signal)) {
            controller.signal.throwIfAborted();
            if (!reporter.getMetricStreamStartTime()) {
                reporter.markStreamStarted(Date.now());
            }
            stream.accept(frame);
        }
        controller.signal.throwIfAborted();
        const { finishReason, ...replay } = stream.finish();
        if (required && finishReason !== 'tool_calls') {
            throw new DevinError('The response did not contain a required tool call.');
        }
        reporter.flushAll(
            finishReason,
            {
                sessionId,
                subSessionId,
                responseId: reporter.getResponseId() ?? '',
                devin: { uid: variant.uid, ...replay }
            },
            stream.usage
        );
        record('completed');
        controller.signal.throwIfAborted();
    } catch (caught) {
        const cancelled = token.isCancellationRequested || isCancellationError(caught);
        const error = cancelled ? new vscode.CancellationError() : caught;
        // 无输出的失败交给通用重试与记账逻辑。已有用量或部分输出时只结算本次请求。
        if (cancelled || reporter.hasContent || stream.hasGeneratedContent || stream.usage) {
            record(cancelled ? 'cancelled' : 'failed');
            markFinalStatusRecorded(error);
        }
        throw error;
    } finally {
        cancellation.dispose();
        reporter.finishMetrics();
    }
}

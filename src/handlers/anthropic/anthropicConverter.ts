/*---------------------------------------------------------------------------------------------
 *  Anthropic 消息转换器
 *
 *  主要功能:
 *  - VS Code API消息格式转换为 Anthropic API格式
 *  - 支持文本、图像、工具调用和工具结果
 *  - 支持思考内容（thinking）转换，保持多轮对话思维链连续性
 *  - 支持缓存控制和流式响应处理
 *  - 完整的错误处理和类型安全
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import Anthropic from '@anthropic-ai/sdk';
import { sanitizeToolSchema } from '../../utils/text/schemaSanitizer';
import { Logger } from '../../utils/runtime/logger';
import { decodeStatefulMarker, getReplayableToolCalls } from '../stateful/statefulMarker';
import { shouldInjectReasoningPlaceholder } from '../reasoningPlaceholder';
import { isEncryptedReasoningOriginMatch } from '../openai/encryptedReasoning';
import type {
    ContentBlockParam,
    ThinkingBlockParam,
    RedactedThinkingBlockParam,
    MessageParam,
    TextBlockParam,
    ImageBlockParam,
    ToolResultBlockParam
} from '@anthropic-ai/sdk/resources';
import { ModelConfig } from '../../types/sharedTypes';
import { CacheType, CustomDataPartMimeTypes, GCMP_SYSTEM_MESSAGE_NAME, isStatefulMarkerMimeType } from '../types';
import { IMAGE_UNAVAILABLE_PLACEHOLDER } from '../imagePlaceholder';

/**
 * 思考部分的元数据接口
 */
interface ThinkingPartMetadata {
    signature?: string;
    data?: string;
    redactedData?: string;
    _completeThinking?: string;
    provider?: string;
    modelId?: string;
}

/**
 * 类型守卫 - 检查对象是否有 mimeType 和 data 属性
 */
function isDataPart(part: unknown): part is vscode.LanguageModelDataPart2 {
    return typeof part === 'object' && part !== null && 'mimeType' in part && 'data' in part;
}

/**
 * 获取思考部分的元数据
 */
function getThinkingMetadata(part: vscode.LanguageModelThinkingPart): ThinkingPartMetadata {
    return (part as unknown as { metadata?: ThinkingPartMetadata }).metadata ?? {};
}

function canReplaySignedEmptyThinking(
    thinking: string | undefined,
    signature: string | undefined,
    origin: Pick<ThinkingPartMetadata, 'provider' | 'modelId'>,
    model: ModelConfig,
    providerKey?: string
): boolean {
    return (
        (thinking === undefined || thinking === '') &&
        typeof signature === 'string' &&
        signature.trim() !== '' &&
        !!origin.provider &&
        origin.provider === (model.provider || providerKey || '') &&
        [model.id, model.model].some(
            modelId =>
                typeof modelId === 'string' &&
                (origin.modelId === modelId || origin.modelId === `gcmp.${origin.provider}:::${modelId}`)
        )
    );
}

function getStatefulMarkerThinking(content: vscode.LanguageModelChatMessage['content']) {
    for (let index = content.length - 1; index >= 0; index--) {
        const part = content[index];
        if (isDataPart(part) && isStatefulMarkerMimeType(part.mimeType) && part.data instanceof Uint8Array) {
            const marker = decodeStatefulMarker(part.data)?.marker;
            if (marker) {
                return marker;
            }
        }
    }

    return undefined;
}

function getCompleteThinkingFromStatefulMarker(content: vscode.LanguageModelChatMessage['content']):
    | {
          thinking?: string;
          signature: string;
          redactedData?: string[];
          hasToolCalls?: boolean;
          provider?: string;
          modelId?: string;
      }
    | undefined {
    const marker = getStatefulMarkerThinking(content);
    if (!marker) {
        return undefined;
    }
    return {
        thinking: marker.completeThinking,
        signature: marker.completeSignature || '',
        redactedData: marker.sdkMode === 'anthropic' ? marker.encryptedThinkingData : undefined,
        hasToolCalls: marker.hasToolCalls,
        provider: marker.provider,
        modelId: marker.modelId
    };
}

/**
 * 检查内容块是否支持缓存控制
 * thinking 和 redacted_thinking 块不支持缓存控制
 */
function contentBlockSupportsCacheControl(
    block: ContentBlockParam
): block is Exclude<ContentBlockParam, ThinkingBlockParam | RedactedThinkingBlockParam> {
    return block.type !== 'thinking' && block.type !== 'redacted_thinking';
}

/** marker 里保存的是工具入参 JSON 字符串；恢复成 Anthropic 要求的对象形态 */
function parseToolArgumentsJson(argumentsJson: string): unknown {
    try {
        const parsed = JSON.parse(argumentsJson);
        return typeof parsed === 'object' && parsed !== null ? parsed : {};
    } catch {
        return {};
    }
}

/**
 * 将 VS Code API 消息内容转换为 Anthropic 格式
 * 支持 thinking 内容块以保持多轮对话中思维链的连续性
 */
function apiMessageToAnthropicContent(
    message: vscode.LanguageModelChatMessage,
    modelConfig: ModelConfig,
    providerKey?: string
): ContentBlockParam[] {
    const content = message.content;
    const thinkingBlocks: ContentBlockParam[] = [];
    const otherBlocks: ContentBlockParam[] = [];
    const markerThinking = getCompleteThinkingFromStatefulMarker(content);
    const currentOrigin = {
        provider: modelConfig.provider || providerKey || '',
        modelId: modelConfig.model || modelConfig.id
    };

    // 模型能力：不支持 imageInput 时，必须忽略所有 image/* 数据块。
    const allowImages = modelConfig.capabilities?.imageInput === true;

    for (const part of content) {
        // 思考内容（thinking）- 用于保持多轮对话思维链连续性
        if (part instanceof vscode.LanguageModelThinkingPart) {
            const metadata = getThinkingMetadata(part);
            const redactedData = metadata.data || metadata.redactedData;

            // 如果是加密的思考内容（redacted_thinking）
            if (typeof redactedData === 'string' && redactedData) {
                const origin = {
                    provider: metadata.provider ?? markerThinking?.provider,
                    modelId: metadata.modelId ?? markerThinking?.modelId
                };
                if (isEncryptedReasoningOriginMatch(origin, currentOrigin)) {
                    thinkingBlocks.push({
                        type: 'redacted_thinking',
                        data: redactedData
                    } as RedactedThinkingBlockParam);
                }
            } else {
                // mark: 2025/12/26 官方的数据传递有问题，_completeThinking的内容可能不完整
                // // 普通思考内容 - 优先使用 _completeThinking（完整思考内容）
                // const thinkingBlock: ThinkingBlockParam = {
                //     type: 'thinking',
                //     thinking: metadata._completeThinking,
                //     signature: metadata.signature || ''
                // };
                // thinkingBlocks.push(thinkingBlock);

                let thinking = metadata?._completeThinking || ''; // 先用_completeThinking
                if (typeof part.value === 'string' && part.value.trim() !== '') {
                    const partStr = part.value;
                    if (partStr.length > thinking.length) {
                        thinking = partStr;
                    }
                } else if (Array.isArray(part.value) && part.value.length > 0) {
                    const partStr = part.value.join('');
                    if (partStr.length > thinking.length) {
                        thinking = partStr;
                    }
                }

                const visibleThinking = typeof part.value === 'string' ? part.value : part.value.join('');
                const signedEmpty =
                    visibleThinking === '' &&
                    canReplaySignedEmptyThinking(
                        thinking,
                        metadata.signature,
                        {
                            provider: metadata.provider ?? markerThinking?.provider,
                            modelId: metadata.modelId ?? markerThinking?.modelId
                        },
                        modelConfig,
                        providerKey
                    );
                if (thinking.trim() !== '' || signedEmpty) {
                    thinkingBlocks.push({
                        type: 'thinking',
                        thinking,
                        signature: metadata.signature || ''
                    });
                }
            }
        }
        // 工具调用
        else if (part instanceof vscode.LanguageModelToolCallPart) {
            otherBlocks.push({
                type: 'tool_use',
                id: part.callId,
                input: part.input,
                name: part.name
            });
        }
        // 缓存控制标记
        else if (
            isDataPart(part) &&
            part.mimeType === CustomDataPartMimeTypes.CacheControl &&
            String(part.data) === CacheType
        ) {
            const previousBlock = otherBlocks.at(-1);
            if (previousBlock && contentBlockSupportsCacheControl(previousBlock)) {
                (previousBlock as ContentBlockParam & { cache_control?: { type: string } }).cache_control = {
                    type: CacheType
                };
            } else {
                // 空字符串无效，使用空格
                otherBlocks.push({
                    type: 'text',
                    text: ' ',
                    cache_control: { type: CacheType }
                } as ContentBlockParam);
            }
        }
        // 图像数据
        else if (isDataPart(part) && part.mimeType.startsWith('image/')) {
            // 跳过 StatefulMarker
            if (isStatefulMarkerMimeType(part.mimeType)) {
                continue;
            }
            if (allowImages) {
                otherBlocks.push({
                    type: 'image',
                    source: {
                        type: 'base64',
                        data: Buffer.from(part.data as Uint8Array).toString('base64'),
                        media_type: part.mimeType as 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'
                    }
                } as ImageBlockParam);
            } else {
                // 模型不支持图片时，添加占位符
                otherBlocks.push({ type: 'text', text: IMAGE_UNAVAILABLE_PLACEHOLDER } as TextBlockParam);
            }
        }
        // 工具结果
        else if (
            part instanceof vscode.LanguageModelToolResultPart ||
            (part as unknown as { callId?: string }).callId !== undefined
        ) {
            // 支持 LanguageModelToolResultPart 和 LanguageModelToolResultPart2
            const toolPart = part as unknown as {
                callId: string;
                content: (vscode.LanguageModelTextPart | vscode.LanguageModelDataPart)[];
            };
            const convertedContents: (TextBlockParam | ImageBlockParam)[] = [];

            for (const p of toolPart.content) {
                if (p instanceof vscode.LanguageModelTextPart) {
                    convertedContents.push({ type: 'text', text: p.value });
                    continue;
                }

                if (
                    isDataPart(p) &&
                    p.mimeType === CustomDataPartMimeTypes.CacheControl &&
                    String(p.data) === CacheType
                ) {
                    const previousBlock = convertedContents.at(-1);
                    if (previousBlock) {
                        previousBlock.cache_control = { type: CacheType };
                    } else {
                        // 空字符串无效，使用空格
                        convertedContents.push({ type: 'text', text: ' ', cache_control: { type: CacheType } });
                    }
                    continue;
                }

                if (isDataPart(p) && p.mimeType.startsWith('image/')) {
                    if (!allowImages) {
                        // 模型不支持图片时，添加占位符
                        convertedContents.push({ type: 'text', text: IMAGE_UNAVAILABLE_PLACEHOLDER });
                        continue;
                    }
                    convertedContents.push({
                        type: 'image',
                        source: {
                            type: 'base64',
                            media_type: p.mimeType as 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp',
                            data: Buffer.from(p.data as Uint8Array).toString('base64')
                        }
                    });
                    continue;
                }
            }

            const block: ToolResultBlockParam = {
                type: 'tool_result',
                tool_use_id: toolPart.callId,
                content: convertedContents
            };
            otherBlocks.push(block);
        }
        // 文本内容
        else if (part instanceof vscode.LanguageModelTextPart) {
            // Anthropic 在空字符串时会报错，跳过空文本部分
            if (part.value === '') {
                continue;
            }
            otherBlocks.push({
                type: 'text',
                text: part.value
            });
        }
    }

    if (message.role === vscode.LanguageModelChatMessageRole.Assistant) {
        // 如果 VS Code 剥离了 ThinkingPart，则从 StatefulMarker 恢复思考内容（对所有模型生效，
        // 服务端对与自身无关的 thinking 块会智能忽略）
        if (thinkingBlocks.length === 0) {
            const signedEmpty =
                !!markerThinking &&
                canReplaySignedEmptyThinking(
                    markerThinking.thinking,
                    markerThinking.signature,
                    markerThinking,
                    modelConfig,
                    providerKey
                );
            // 优先恢复 redacted_thinking 加密块（anthropic 模式），保持加密思维链连续性
            if (
                markerThinking?.redactedData?.length &&
                isEncryptedReasoningOriginMatch(
                    { provider: markerThinking.provider, modelId: markerThinking.modelId },
                    currentOrigin
                )
            ) {
                for (const redactedData of markerThinking.redactedData) {
                    thinkingBlocks.push({
                        type: 'redacted_thinking',
                        data: redactedData
                    } as RedactedThinkingBlockParam);
                }
            } else if (
                // shouldInjectReasoningPlaceholder 仅服务 DeepSeek V4 / 小米 MiMo 兼容端点（要求字段存在但容忍空白），不受影响
                (typeof markerThinking?.thinking === 'string' && markerThinking.thinking.trim() !== '') ||
                signedEmpty ||
                shouldInjectReasoningPlaceholder({ modelConfig })
            ) {
                const restoredThinking =
                    typeof markerThinking?.thinking === 'string' && markerThinking.thinking.trim() !== '' ?
                        markerThinking.thinking
                    : signedEmpty ? ''
                    : ' ';
                thinkingBlocks.push({
                    type: 'thinking',
                    thinking: restoredThinking,
                    signature: markerThinking?.signature || ''
                } as ThinkingBlockParam);
            }
        }
    }

    // stateful 增量历史里宿主只回传 marker 与 tool_result，assistant 的 tool_use 被剥离；
    // 从 marker 重建本轮工具调用，否则 Anthropic 兼容端点（如 MiniMax）会报
    // "tool result's tool id ... not found (2013)"。
    if (message.role === vscode.LanguageModelChatMessageRole.Assistant) {
        const markerToolCalls = getReplayableToolCalls(content, {
            provider: currentOrigin.provider,
            sdkMode: 'anthropic'
        });
        const emittedToolCallIds = new Set(
            otherBlocks.filter(block => block.type === 'tool_use').map(block => (block as { id?: string }).id)
        );
        for (const call of markerToolCalls) {
            if (emittedToolCallIds.has(call.id)) {
                continue;
            }
            emittedToolCallIds.add(call.id);
            otherBlocks.push({
                type: 'tool_use',
                id: call.id,
                name: call.name,
                input: parseToolArgumentsJson(call.argumentsJson)
            } as ContentBlockParam);
        }
    }

    // 重要：thinking 块必须在最前面（Anthropic API 要求）
    return [...thinkingBlocks, ...otherBlocks];
}

/**
 * 将 VS Code API 消息转换为 Anthropic 格式
 */
export function apiMessageToAnthropicMessage(
    model: ModelConfig,
    messages: readonly vscode.LanguageModelChatMessage[],
    providerKey?: string
): {
    messages: MessageParam[];
    system: TextBlockParam;
} {
    const unmergedMessages: MessageParam[] = [];
    const systemMessage: TextBlockParam = {
        type: 'text',
        text: ''
    };

    for (const message of messages) {
        if (message.role === vscode.LanguageModelChatMessageRole.Assistant) {
            unmergedMessages.push({
                role: 'assistant',
                content: apiMessageToAnthropicContent(message, model, providerKey)
            });
        } else if (
            message.role === vscode.LanguageModelChatMessageRole.User &&
            message.name === GCMP_SYSTEM_MESSAGE_NAME
        ) {
            // GCMP 构造的系统提示词用 name=GCMP_SYSTEM_MESSAGE_NAME 标记，转为 Anthropic system 参数
            systemMessage.text += message.content
                .map(p => {
                    if (p instanceof vscode.LanguageModelTextPart) {
                        return p.value;
                    }
                    return '';
                })
                .join('');
        } else if (message.role === vscode.LanguageModelChatMessageRole.User) {
            unmergedMessages.push({
                role: 'user',
                content: apiMessageToAnthropicContent(message, model, providerKey)
            });
        } else if (message.role === vscode.LanguageModelChatMessageRole.System) {
            systemMessage.text += message.content
                .map(p => {
                    if (p instanceof vscode.LanguageModelTextPart) {
                        return p.value;
                    } else if (
                        'data' in p &&
                        'mimeType' in p &&
                        p.mimeType === CustomDataPartMimeTypes.CacheControl &&
                        (p.data as Uint8Array).toString() === CacheType
                    ) {
                        (systemMessage as TextBlockParam & { cache_control?: { type: string } }).cache_control = {
                            type: CacheType
                        };
                    }
                    return '';
                })
                .join('');
        }
    }

    // 合并连续的相同角色消息
    const mergedMessages: MessageParam[] = [];
    for (const message of unmergedMessages) {
        if (mergedMessages.length === 0 || mergedMessages[mergedMessages.length - 1].role !== message.role) {
            mergedMessages.push(message);
        } else {
            const prevMessage = mergedMessages[mergedMessages.length - 1];
            if (Array.isArray(prevMessage.content) && Array.isArray(message.content)) {
                (prevMessage.content as ContentBlockParam[]).push(...(message.content as ContentBlockParam[]));
            }
        }
    }

    for (const message of mergedMessages) {
        if (!Array.isArray(message.content)) {
            continue;
        }
        const seenCalls = new Set<string>();
        const seenResults = new Set<string>();
        message.content = message.content.filter(block => {
            const id =
                block.type === 'tool_use' ? block.id
                : block.type === 'tool_result' ? block.tool_use_id
                : undefined;
            if (id === undefined) {
                return true;
            }
            const seen = block.type === 'tool_use' ? seenCalls : seenResults;
            if (seen.has(id)) {
                Logger.warn(`Skipping duplicate ${block.type} id: ${id}`);
                return false;
            }
            seen.add(id);
            return true;
        });
    }

    // 清理 cache_control 的统一逻辑
    // 1. 嵌套+每个 block 内：把嵌套内的 cache_control 移到外层，同时每个 block 内只保留最后一个
    // 2. 全局：每个 message 的 blocks 内只保留最后一个（i>0 时跨 message 也只保留一个）
    let foundLastBlock = false;
    for (let i = mergedMessages.length - 1; i >= 0; i--) {
        const msg = mergedMessages[i];
        if (!Array.isArray(msg.content)) {
            continue;
        }
        const blocks = msg.content;

        // 1. 处理嵌套 content，同时每个 block 内只保留最后一个 cache
        for (const block of blocks) {
            if ('content' in block && Array.isArray(block.content)) {
                let foundInBlock = false;
                for (let k = block.content.length - 1; k >= 0; k--) {
                    const nested = block.content[k];
                    if ('cache_control' in nested && nested.cache_control) {
                        if (!foundInBlock) {
                            block.cache_control = nested.cache_control;
                            foundInBlock = true;
                        }
                        delete nested.cache_control;
                    }
                }
            }
        }

        // 2. 全局：每个 message 的 blocks 内只保留最后一个（i>0 时跨 message 也只保留一个）
        let foundInMessage = false;
        for (let k = blocks.length - 1; k >= 0; k--) {
            const block = blocks[k];
            if ('cache_control' in block && block.cache_control) {
                if (i === 0) {
                    // i=0 时，每个 message 内部只保留最后一个
                    if (foundInMessage) {
                        delete block.cache_control;
                    } else {
                        foundInMessage = true;
                    }
                } else {
                    // i>0 时，跨 message 只保留一个
                    if (foundLastBlock || foundInMessage) {
                        delete block.cache_control;
                    } else {
                        foundInMessage = true;
                        foundLastBlock = true;
                    }
                }
            }
        }
    }

    return { messages: mergedMessages, system: systemMessage };
}

/**
 * 转换工具定义为 Anthropic 格式
 */
export function convertToAnthropicTools(tools: readonly vscode.LanguageModelChatTool[]): Anthropic.Messages.Tool[] {
    return tools.map(tool => {
        const inputSchema = tool.inputSchema as Anthropic.Messages.Tool.InputSchema | undefined;

        if (!inputSchema) {
            return {
                name: tool.name,
                description: tool.description || '',
                input_schema: {
                    type: 'object' as const,
                    properties: {},
                    required: []
                }
            };
        }

        const sanitized = sanitizeToolSchema(inputSchema);
        return {
            name: tool.name,
            description: tool.description || '',
            input_schema: {
                type: 'object' as const,
                properties: sanitized.properties ?? {},
                required: sanitized.required ?? [],
                ...(sanitized.additionalProperties !== undefined && {
                    additionalProperties: sanitized.additionalProperties
                })
            }
        };
    });
}

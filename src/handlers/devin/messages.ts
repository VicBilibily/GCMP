import { isDeepStrictEqual } from 'node:util';
import * as vscode from 'vscode';
import { GCMP_SYSTEM_MESSAGE_NAME } from '../types';
import { getAllStatefulMarkersAndIndicies, getReplayableToolCalls } from '../stateful/statefulMarker';
import { rawCallId } from './stream';
import type { DevinPrompt } from './wire';

function contentParts(parts: readonly unknown[], allowImages: boolean): Pick<DevinPrompt, 'text' | 'images'> {
    const text: string[] = [];
    const images: NonNullable<DevinPrompt['images']> = [];
    for (const part of parts) {
        if (part instanceof vscode.LanguageModelTextPart) {
            text.push(part.value);
        } else if (allowImages && part instanceof vscode.LanguageModelDataPart && part.mimeType.startsWith('image/')) {
            images.push({ data: Buffer.from(part.data).toString('base64'), mimeType: part.mimeType });
        }
    }
    return { text: text.join(''), images };
}

export function convertDevinMessages(
    messages: readonly vscode.LanguageModelChatMessage[],
    uid: string,
    allowImages: boolean
): { system: string; prompts: DevinPrompt[] } {
    const prompts: DevinPrompt[] = [];
    const systems: string[] = [];
    const pending = new Set<string>();
    for (const message of messages) {
        const assistant = message.role === vscode.LanguageModelChatMessageRole.Assistant;
        const { text, images } = contentParts(message.content, allowImages);
        if (
            message.role === vscode.LanguageModelChatMessageRole.System ||
            (message.role === vscode.LanguageModelChatMessageRole.User && message.name === GCMP_SYSTEM_MESSAGE_NAME)
        ) {
            if (text) {
                systems.push(text);
            }
            continue;
        }
        if (assistant) {
            const calls = message.content
                .filter(part => part instanceof vscode.LanguageModelToolCallPart)
                .map(part => ({ id: part.callId, name: part.name, argumentsJson: JSON.stringify(part.input) }));
            if (!calls.length) {
                calls.push(...getReplayableToolCalls(message.content, { provider: 'devin', sdkMode: 'devin' }));
            }
            if (!calls.length && !text) {
                continue;
            }
            const prompt: DevinPrompt = { source: 2, text, calls };
            // filterStatefulReplay 已校验会话、凭据和模型族，还要匹配本轮的具体推理档位。
            const marker = getAllStatefulMarkersAndIndicies([message]).next().value?.statefulMarker.marker;
            if (
                marker?.sdkMode === 'devin' &&
                marker.provider === 'devin' &&
                marker.devin?.uid === uid &&
                (!marker.toolCalls || isDeepStrictEqual(marker.toolCalls, calls))
            ) {
                if (marker.devin.thinkingRedacted) {
                    prompt.thinkingRedacted = true;
                } else if (typeof marker.completeThinking === 'string') {
                    prompt.thinking = marker.completeThinking;
                }
                if (typeof marker.devin.signature === 'string') {
                    prompt.signature = Buffer.from(marker.devin.signature, 'base64');
                    if (typeof marker.devin.signatureType === 'string') {
                        prompt.signatureType = marker.devin.signatureType;
                    }
                }
                if (typeof marker.devin.geminiSignature === 'string') {
                    prompt.geminiSignature = Buffer.from(marker.devin.geminiSignature, 'base64');
                }
            }
            for (const call of calls) {
                pending.add(call.id);
                call.id = rawCallId(call.id);
            }
            prompts.push(prompt);
            continue;
        }

        for (const part of message.content) {
            if (!(part instanceof vscode.LanguageModelToolResultPart)) {
                continue;
            }
            const result = contentParts(part.content, allowImages);
            const value = result.text.trim() ? result.text : '(empty tool result)';
            // 压缩历史后配对调用可能已不存在。保留结果文本，但不发送悬空的 tool 消息。
            prompts.push(
                pending.delete(part.callId) ?
                    { source: 4, resultId: rawCallId(part.callId), text: value, images: result.images }
                :   { source: 1, text: `[Tool result]\n${value}`, images: result.images }
            );
        }
        if (text || images?.length) {
            prompts.push({ source: 1, text, images });
        }
    }
    return { system: systems.join('\n\n'), prompts };
}

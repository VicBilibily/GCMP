import * as vscode from 'vscode';
import { IMAGE_UNAVAILABLE_PLACEHOLDER, UNSUPPORTED_IMAGE_PLACEHOLDER } from '../imagePlaceholder';
import { isImageMimeType } from '../openai/shared/images';
import { extractToolResultImages } from '../openai/shared/toolResultImages';
import {
    getAllStatefulMarkersAndIndicies,
    getReplayableToolCalls,
    type StatefulMarkerToolCall
} from '../stateful/statefulMarker';
import { GCMP_SYSTEM_MESSAGE_NAME } from '../types';

// 保留上游 ID 的 # 后缀，也兼容早期不含回复 ID 的调用。
export const callPrefix = /^devin_(?:([a-f0-9]{24})_)?/;

export function originalId(id: string) {
    return id.startsWith('devin_') ? Buffer.from(id.replace(callPrefix, ''), 'base64url').toString() : id;
}

export function toolCalls(parts: readonly unknown[]): StatefulMarkerToolCall[] {
    return parts
        .filter(part => part instanceof vscode.LanguageModelToolCallPart)
        .map(call => ({ id: call.callId, name: call.name, argumentsJson: JSON.stringify(call.input) }));
}

function content(parts: readonly unknown[], allowImages: boolean) {
    let text = '';
    const images: { data: string; mimeType: string }[] = [];
    for (const part of parts) {
        if (part instanceof vscode.LanguageModelTextPart) {
            text += part.value;
        } else if (part instanceof vscode.LanguageModelDataPart) {
            const mime = part.mimeType.split(';')[0].trim().toLowerCase();
            if (mime === 'text/plain' || mime === 'text/markdown') {
                text += Buffer.from(part.data).toString();
            } else if (mime.startsWith('image/')) {
                const [image] = extractToolResultImages(part, isImageMimeType);
                if (allowImages && image) {
                    images.push({ data: Buffer.from(image.data).toString('base64'), mimeType: image.mimeType });
                } else {
                    text += allowImages ? UNSUPPORTED_IMAGE_PLACEHOLDER : IMAGE_UNAVAILABLE_PLACEHOLDER;
                }
            }
        }
    }
    return { text, images };
}

interface Prompt extends ReturnType<typeof content> {
    source: 1 | 2 | 4;
    resultId?: string;
    responseId?: string;
    calls?: StatefulMarkerToolCall[];
}

export function convertMessages(messages: readonly vscode.LanguageModelChatMessage[], allowImages: boolean) {
    const system: string[] = [];
    const prompts: Prompt[] = [];
    const pending = new Set<string>();
    const seen = new Set<string>();
    const users: Prompt[] = [];
    const flush = () => prompts.push(...users.splice(0));

    for (const message of messages) {
        const parts = message.content;
        if (
            message.role === vscode.LanguageModelChatMessageRole.System ||
            (message.role === vscode.LanguageModelChatMessageRole.User && message.name === GCMP_SYSTEM_MESSAGE_NAME)
        ) {
            system.push(content(parts, false).text);
            continue;
        }
        const body = content(parts, allowImages);
        if (message.role === vscode.LanguageModelChatMessageRole.Assistant) {
            const marker = getAllStatefulMarkersAndIndicies([message]).next().value?.statefulMarker.marker;
            let calls = toolCalls(parts);
            const responseId =
                !marker ? calls[0]?.id.match(callPrefix)?.[1]
                : marker.provider === 'devin' && marker.sdkMode === 'devin' ? marker.responseId
                : undefined;
            if (!calls.length) {
                calls = getReplayableToolCalls(parts, { provider: 'devin', sdkMode: 'devin' });
            }
            if (!calls.length && !body.text && !body.images.length) {
                continue;
            }
            flush();
            pending.clear();
            for (const call of calls) {
                pending.add(call.id);
                seen.delete(call.id);
            }
            prompts.push({ source: 2, ...body, calls, responseId });
            continue;
        }
        for (const part of parts) {
            if (!(part instanceof vscode.LanguageModelToolResultPart) || seen.has(part.callId)) {
                continue;
            }
            seen.add(part.callId);
            const result = content(part.content, allowImages);
            if (pending.delete(part.callId)) {
                prompts.push({ source: 4, ...result, resultId: part.callId });
            } else {
                // 压缩后的历史可能只剩工具结果。
                users.push({ source: 1, ...result, text: '[Tool result]\n' + result.text });
            }
        }
        if (body.text || body.images.length) {
            users.push({ source: 1, ...body });
        }
        if (!pending.size) {
            flush();
        }
    }
    flush();
    return { system, prompts };
}

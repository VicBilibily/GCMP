import { createHash, randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { BinaryWriter } from '@bufbuild/protobuf/wire';
import { devinFetch } from '../../cli/auth/devinAuth';
import type { ModelConfig } from '../../types/sharedTypes';
import { buildCopilotUsageData } from '../../utils/model/copilotUsage';
import { ThinkingBuffer } from '../buffers';
import { encodeStatefulMarker } from '../stateful/statefulMarker';
import { CustomDataPartMimeTypes, isStatefulMarkerMimeType } from '../types';
import { callPrefix, convertMessages, originalId, toolCalls } from './messages';
import { DevinUsage, parseObject, request, streamDevinChat } from './protocol';

function stableId(...parts: unknown[]) {
    const hex = createHash('sha256').update(JSON.stringify(parts)).digest('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

interface CachedReply {
    key: string;
    signature?: Uint8Array;
    marker?: vscode.LanguageModelDataPart;
}

export class DevinHandler {
    private readonly replies = new Map<string, CachedReply>();

    // 有些宿主只回传工具调用。用本次回复的 ID 补回 marker，沿用公共会话解析。
    restoreMarkers(messages: vscode.LanguageModelChatMessage[]) {
        return messages.map(message => {
            if (
                message.role !== vscode.LanguageModelChatMessageRole.Assistant ||
                message.content.some(
                    part => part instanceof vscode.LanguageModelDataPart && isStatefulMarkerMimeType(part.mimeType)
                )
            ) {
                return message;
            }
            const call = message.content.find(part => part instanceof vscode.LanguageModelToolCallPart);
            const id = call?.callId.match(callPrefix)?.[1];
            const marker = id && this.replies.get(id)?.marker;
            return marker ? { ...message, content: [...message.content, marker] } : message;
        });
    }

    private buildRequest(
        session: string,
        model: ModelConfig,
        messages: readonly vscode.LanguageModelChatMessage[],
        options: vscode.ProvideLanguageModelChatResponseOptions,
        thread: string
    ) {
        const writer = request(session);
        const { system, prompts } = convertMessages(messages, model.capabilities.imageInput);
        let history = stableId(thread, system);
        let turn = 0;
        for (const prompt of prompts) {
            const { source, text, calls, images, resultId, responseId } = prompt;
            const reply = responseId ? this.replies.get(responseId) : undefined;
            const parent = history;
            history = stableId(parent, prompt);
            writer.tag(3, 2).fork();
            writer.tag(1, 2).string(history);
            writer.tag(2, 0).uint32(source);
            writer.tag(3, 2).string(text || (resultId && !images.length ? '(empty tool result)' : ''));
            if (source === 2) {
                turn++;
                for (const call of calls ?? []) {
                    writer.tag(6, 2).fork();
                    writer.tag(1, 2).string(originalId(call.id));
                    writer.tag(2, 2).string(call.name);
                    writer.tag(3, 2).string(call.argumentsJson).join();
                }
                // 回复和此前的完整历史都未被编辑，才能回放该次签名。
                if (reply?.signature && !images.length && reply.key === stableId(parent, text, calls)) {
                    writer.raw(reply.signature);
                }
            }
            if (resultId) {
                writer.tag(7, 2).string(originalId(resultId));
            }
            for (const image of images) {
                writer.tag(10, 2).fork();
                writer.tag(1, 2).string(image.data);
                writer.tag(2, 2).string(image.mimeType).join();
            }
            writer.join();
        }
        if (options.toolMode === vscode.LanguageModelChatToolMode.Required) {
            system.push('You must call at least one of the provided tools.');
        }
        writer.tag(2, 2).string(system.join('\n\n'));
        writer.tag(7, 0).uint32(5);
        writer.tag(8, 2).fork();
        writer.tag(1, 0).uint32(1);
        writer.tag(2, 0).uint32(model.maxOutputTokens);
        writer.tag(3, 0).uint32(400);
        writer.tag(5, 1).double(1);
        writer.tag(7, 0).uint32(40);
        writer.tag(8, 1).double(Math.fround(0.95)).join();
        for (const tool of options.tools ?? []) {
            writer.tag(10, 2).fork();
            writer.tag(1, 2).string(tool.name);
            writer.tag(2, 2).string(tool.description);
            writer
                .tag(3, 2)
                .string(JSON.stringify(tool.inputSchema ?? { type: 'object', properties: {} }))
                .join();
        }
        writer.tag(15, 2).fork();
        writer.tag(1, 2).string(thread);
        writer.tag(2, 0).uint32(turn);
        writer.tag(3, 0).uint32(4);
        if (prompts.at(-1)?.source === 1) {
            writer.tag(4, 0).uint32(14);
        }
        writer.join();
        writer.tag(16, 2).string(stableId(thread, 'cascade'));
        writer.tag(20, 0).uint32(1);
        writer.tag(21, 2).string(model.id);
        return { writer, history };
    }

    async chat(
        session: string,
        model: ModelConfig,
        messages: readonly vscode.LanguageModelChatMessage[],
        options: vscode.ProvideLanguageModelChatResponseOptions,
        progress: vscode.Progress<vscode.LanguageModelResponsePart2>,
        sessionId: string,
        signal: AbortSignal
    ) {
        const thread = stableId(session, sessionId, options.modelOptions?.subSessionId, model.id);
        const { writer, history } = this.buildRequest(session, model, messages, options, thread);
        const timeout = AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)]);
        const pending = new Map<string, { name: string; args: Uint8Array[] }>();
        const text = new TextDecoder('utf-8', { fatal: true });
        const reasoning = new TextDecoder('utf-8', { fatal: true });
        const thinking = new ThinkingBuffer();
        const signatures: Uint8Array[] = [];
        const counts = new DevinUsage();
        let continuation = '';
        let answer = '';
        let redacted = false;
        let signatureType = '';
        let gemini: Uint8Array | undefined;
        let stop = 0;
        const report = (part: vscode.LanguageModelResponsePart2 | null) => {
            if (part) {
                progress.report(part);
                signal.throwIfAborted();
            }
        };

        for await (const frame of streamDevinChat(devinFetch(model), session, writer, timeout)) {
            timeout.throwIfAborted();
            stop = frame.numbers.get(5) || stop;
            redacted ||= frame.numbers.get(11) === 1;
            for (const bytes of frame.values(9)) {
                const delta = reasoning.decode(bytes, { stream: true });
                if (delta && !redacted) {
                    thinking.append(delta);
                    report(thinking.flush());
                }
            }
            for (const bytes of frame.values(3)) {
                const delta = text.decode(bytes, { stream: true });
                if (delta) {
                    answer += delta;
                    report(thinking.endChain());
                    report(new vscode.LanguageModelTextPart(delta));
                }
            }
            signatures.push(...frame.values(10));
            signatureType += frame.text(21);
            gemini = frame.values(20).at(-1) ?? gemini;
            for (const call of frame.messages(6)) {
                let id = call.text(1);
                if (id) {
                    continuation = '';
                } else if (continuation) {
                    id = continuation;
                } else {
                    // 仅在首个无 ID 分片判断归属，避免逐片重新解析长参数。
                    const open = [...pending].filter(([, entry]) => !parseObject(Buffer.concat(entry.args)));
                    if (open.length === 1) {
                        continuation = id = open[0][0];
                    }
                }
                const name = call.text(2);
                if (!id || call.text(4) || call.text(5)) {
                    throw new Error('Devin: invalid tool call');
                }
                const entry = pending.get(id) ?? { name, args: [] };
                if (name && entry.name && entry.name !== name) {
                    throw new Error('Devin: conflicting tool calls');
                }
                entry.name ||= name;
                entry.args.push(...call.values(3));
                pending.set(id, entry);
            }
            counts.read(frame);
        }
        timeout.throwIfAborted();
        text.decode();
        reasoning.decode();
        report(thinking.endChain());
        if (
            [1, 3, 11].includes(stop) ||
            (!pending.size && (!answer || options.toolMode === vscode.LanguageModelChatToolMode.Required))
        ) {
            throw new Error('Devin: incomplete response');
        }

        // 收齐全部分片并校验，避免截断的回复触发部分工具。
        const responseId = randomBytes(12).toString('hex');
        const calls = Array.from(pending, ([id, { name, args }]) => {
            const tool = options.tools?.find(item => item.name === name);
            const json = Buffer.concat(args);
            const input = !tool?.inputSchema && !json.length ? {} : parseObject(json);
            if (!tool || !input) {
                throw new Error('Devin: invalid tool arguments');
            }
            return new vscode.LanguageModelToolCallPart(
                `devin_${responseId}_` + Buffer.from(id).toString('base64url'),
                name,
                input
            );
        });
        let signature: Uint8Array | undefined;
        if (signatures.length || gemini) {
            const meta = new BinaryWriter();
            if (redacted) {
                meta.tag(13, 0).uint32(1);
            } else {
                meta.tag(11, 2).string(thinking.completeContent);
            }
            if (signatures.length) {
                meta.tag(12, 2).bytes(Buffer.concat(signatures));
                meta.tag(18, 2).string(signatureType);
            }
            if (gemini) {
                meta.tag(17, 2).bytes(gemini);
            }
            const data = meta.finish();
            if (data.length <= 256 * 1024) {
                signature = data;
            }
        }

        const modelId = `gcmp.devin:::${model.id}`;
        const tools = toolCalls(calls);
        const subSessionId = options.modelOptions?.subSessionId;
        const createMarker = (toolCalls?: typeof tools) =>
            new vscode.LanguageModelDataPart(
                encodeStatefulMarker(modelId, {
                    provider: 'devin',
                    modelId,
                    sdkMode: 'devin',
                    sessionId,
                    responseId,
                    ...(typeof subSessionId === 'string' ?
                        { subSessionId, continuity: { version: 1, scope: 'subagent', agentRole: 'subagent' } }
                    :   {}),
                    toolCalls
                }),
                CustomDataPartMimeTypes.StatefulMarker
            );
        if (signature || tools.length) {
            const marker = tools.length ? createMarker() : undefined;
            this.replies.set(responseId, { marker, key: stableId(history, answer, tools), signature });
        }
        if (this.replies.size > 64) {
            this.replies.delete(this.replies.keys().next().value!);
        }
        calls.forEach(report);
        report(createMarker(tools));
        const usage = counts.getUsage();
        const data = buildCopilotUsageData(usage);
        if (data) {
            report(new vscode.LanguageModelDataPart(Buffer.from(JSON.stringify(data)), CustomDataPartMimeTypes.Usage));
        }
        return usage;
    }
}

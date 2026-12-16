import { createHash } from 'node:crypto';
import * as vscode from 'vscode';
import { BinaryWriter } from '@bufbuild/protobuf/wire';
import { devinFetch } from '../../cli/auth/devinAuth';
import type { ModelConfig } from '../../types/sharedTypes';
import { buildCopilotUsageData } from '../../utils/model/copilotUsage';
import { ThinkingBuffer } from '../buffers';
import { CustomDataPartMimeTypes, GCMP_SYSTEM_MESSAGE_NAME } from '../types';
import { parseObject, request, streamDevinChat } from './protocol';

function stableId(...parts: unknown[]) {
    const hex = createHash('sha256').update(JSON.stringify(parts)).digest('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function textOf(parts: readonly unknown[]) {
    return parts
        .filter(part => part instanceof vscode.LanguageModelTextPart)
        .map(part => part.value)
        .join('');
}

// 调用 ID 可能带有 # 后缀，往返 VS Code 时保留完整 ID。
function originalId(id: string) {
    return id.startsWith('devin_') ? Buffer.from(id.slice(6), 'base64url').toString() : id;
}

export class DevinHandler {
    // 签名只在同一账号、会话、模型和完整工具调用下复用。
    private readonly signatures = new Map<string, Uint8Array>();

    private buildRequest(
        session: string,
        model: ModelConfig,
        messages: readonly vscode.LanguageModelChatMessage[],
        options: vscode.ProvideLanguageModelChatResponseOptions,
        thread: string
    ) {
        const writer = request(session);
        const system: string[] = [];
        const pending = new Set<string>();
        let turn = 0;
        let index = 0;
        let lastSource = 0;
        const prompt = (source: 1 | 2 | 4, parts: readonly unknown[], resultId?: string) => {
            const text = textOf(parts);
            const calls = parts.filter(part => part instanceof vscode.LanguageModelToolCallPart);
            const images = parts.filter(
                (part): part is vscode.LanguageModelDataPart =>
                    part instanceof vscode.LanguageModelDataPart && part.mimeType.startsWith('image/')
            );
            if (!text && !calls.length && !images.length && !resultId) {
                return;
            }
            lastSource = source;
            writer.tag(3, 2).fork();
            writer.tag(1, 2).string(stableId(thread, index++, text, resultId));
            writer.tag(2, 0).uint32(source);
            writer.tag(3, 2).string(text || (resultId ? '(empty tool result)' : ''));
            if (source === 2) {
                turn++;
                for (const call of calls) {
                    pending.add(call.callId);
                    writer.tag(6, 2).fork();
                    writer.tag(1, 2).string(originalId(call.callId));
                    writer.tag(2, 2).string(call.name);
                    writer.tag(3, 2).string(JSON.stringify(call.input)).join();
                }
                const signature = this.signatures.get(stableId(thread, turn, text, calls));
                if (signature) {
                    writer.raw(signature);
                }
            }
            if (resultId) {
                writer.tag(7, 2).string(originalId(resultId));
            }
            if (model.capabilities.imageInput) {
                for (const image of images) {
                    writer.tag(10, 2).fork();
                    writer.tag(1, 2).string(Buffer.from(image.data).toString('base64'));
                    writer.tag(2, 2).string(image.mimeType).join();
                }
            }
            writer.join();
        };
        for (const message of messages) {
            if (
                message.role === vscode.LanguageModelChatMessageRole.System ||
                (message.role === vscode.LanguageModelChatMessageRole.User && message.name === GCMP_SYSTEM_MESSAGE_NAME)
            ) {
                system.push(textOf(message.content));
            } else if (message.role === vscode.LanguageModelChatMessageRole.Assistant) {
                prompt(2, message.content);
            } else {
                for (const part of message.content) {
                    if (part instanceof vscode.LanguageModelToolResultPart) {
                        if (pending.delete(part.callId)) {
                            prompt(4, part.content, part.callId);
                        } else {
                            prompt(1, part.content);
                        }
                    }
                }
                prompt(1, message.content);
            }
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
        if (lastSource === 1) {
            writer.tag(4, 0).uint32(14);
        }
        writer.join();
        writer.tag(16, 2).string(stableId(thread, 'cascade'));
        writer.tag(20, 0).uint32(1);
        writer.tag(21, 2).string(model.id);
        return { writer, turn };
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
        const { writer, turn } = this.buildRequest(session, model, messages, options, thread);
        const timeout = AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)]);
        const pending = new Map<string, { name: string; args: Uint8Array[] }>();
        const text = new TextDecoder('utf-8', { fatal: true });
        const reasoning = new TextDecoder('utf-8', { fatal: true });
        const thinking = new ThinkingBuffer();
        const signatures: Uint8Array[] = [];
        const counts = new Map<number, number>();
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

        for await (const frame of streamDevinChat(devinFetch(), session, writer, timeout)) {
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
            for (const usage of frame.messages(7)) {
                for (const [key, count] of usage.numbers) {
                    counts.set(key, count);
                }
            }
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
        const calls = Array.from(pending, ([id, { name, args }]) => {
            const tool = options.tools?.find(item => item.name === name);
            const json = Buffer.concat(args);
            const input = !tool?.inputSchema && !json.length ? {} : parseObject(json);
            if (!tool || !input) {
                throw new Error('Devin: invalid tool arguments');
            }
            return new vscode.LanguageModelToolCallPart('devin_' + Buffer.from(id).toString('base64url'), name, input);
        });
        calls.forEach(report);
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
                this.signatures.set(stableId(thread, turn + 1, answer, calls), data);
            }
            if (this.signatures.size > 64) {
                this.signatures.delete(this.signatures.keys().next().value!);
            }
        }
        const usage = {
            input_tokens: counts.get(2) ?? 0,
            output_tokens: counts.get(3) ?? 0,
            cache_creation_input_tokens: counts.get(4) ?? 0,
            cache_read_input_tokens: counts.get(5) ?? 0
        };
        const data = buildCopilotUsageData(usage);
        if (data) {
            report(new vscode.LanguageModelDataPart(Buffer.from(JSON.stringify(data)), CustomDataPartMimeTypes.Usage));
        }
        return counts.size ? usage : undefined;
    }
}

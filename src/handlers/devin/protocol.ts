import { randomBytes } from 'node:crypto';
import type { ReadableStream } from 'node:stream/web';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { BinaryReader, BinaryWriter, WireType } from '@bufbuild/protobuf/wire';
import { encodeEnvelope, readAllBytes, transformSplitEnvelope } from '@connectrpc/connect/protocol';
import { endStreamFromJson, endStreamFlag } from '@connectrpc/connect/protocol-connect';
import type { ModelConfig } from '../../types/sharedTypes';

export const DEVIN_SERVER = 'https://server.codeium.com';
const API = `${DEVIN_SERVER}/exa.api_server_pb.ApiServerService`;
const MAX_FRAME = 16 * 1024 * 1024;
const unzip = promisify(gunzip);

// 字段号参考 CLIProxyAPI 的 devin_wire.go。只读取目录和聊天使用的字段。
export class Message {
    private readonly bytes = new Map<number, Uint8Array[]>();
    readonly numbers = new Map<number, number>();

    constructor(data: Uint8Array) {
        const reader = new BinaryReader(data);
        while (reader.pos < reader.len) {
            const [field, type] = reader.tag();
            if (type === WireType.LengthDelimited) {
                const values = this.bytes.get(field) ?? [];
                values.push(reader.bytes());
                this.bytes.set(field, values);
            } else if (type === WireType.Varint) {
                this.numbers.set(field, Number(reader.uint64()));
            } else if (type === WireType.Bit32) {
                this.numbers.set(field, reader.float());
            } else {
                reader.skip(type, field);
            }
        }
    }

    values(field: number): Uint8Array[] {
        return this.bytes.get(field) ?? [];
    }

    text(field: number): string {
        return Buffer.concat(this.values(field)).toString();
    }

    messages(field: number): Message[] {
        return this.values(field).map(value => new Message(value));
    }
}

export class DevinUsage {
    private readonly tokens = new Map<number, number>();
    private readonly metrics = new Map<string, number>();

    read(frame: Message) {
        for (const usage of frame.messages(7)) {
            for (const [field, count] of usage.numbers) {
                this.tokens.set(field, count);
            }
        }
        for (const group of frame.messages(28)) {
            if (group.text(1).toLowerCase() !== 'token usage') {
                continue;
            }
            for (const metric of group.messages(2)) {
                const count = metric.messages(4)[0]?.numbers.get(2);
                if (count !== undefined && Number.isSafeInteger(count) && count >= 0) {
                    this.metrics.set(metric.text(5), count);
                }
            }
        }
    }

    getUsage() {
        const input = this.tokens.get(2) ?? this.metrics.get('input_tokens');
        const output = this.tokens.get(3) ?? this.metrics.get('output_tokens');
        const write = this.tokens.get(4);
        const read = this.tokens.get(5) ?? this.metrics.get('cached_input_tokens');
        if ((input ?? output ?? write ?? read) !== undefined) {
            return {
                input_tokens: input ?? 0,
                output_tokens: output ?? 0,
                cache_creation_input_tokens: write ?? 0,
                cache_read_input_tokens: read ?? 0
            };
        }
    }
}

export function request(token: string): BinaryWriter {
    const version = '3000.10.21';
    const writer = new BinaryWriter().tag(1, 2).fork();
    writer.tag(1, 2).string('chisel');
    writer.tag(2, 2).string(version);
    writer.tag(3, 2).string(token);
    writer.tag(4, 2).string('en');
    writer.tag(5, 2).string(process.platform === 'win32' ? 'windows' : process.platform);
    writer.tag(7, 2).string(version);
    writer.tag(12, 2).string('chisel');
    writer.tag(31, 2).string(randomBytes(366).toString('hex'));
    return writer.join();
}

async function post(fetch: typeof globalThis.fetch, token: string, signal: AbortSignal, chat?: BinaryWriter) {
    const method = chat ? 'GetChatMessage' : 'GetCliModelConfigs';
    const type = chat ? 'application/connect+proto' : 'application/proto';
    const response = await fetch(`${API}/${method}`, {
        method: 'POST',
        redirect: 'error',
        headers: {
            Authorization: `Basic ${token}-${token}`,
            'Connect-Protocol-Version': '1',
            'Content-Type': type,
            Accept: type,
            ...(chat && { 'Connect-Accept-Encoding': 'gzip' })
        },
        body: chat ? encodeEnvelope(0, chat.finish()) : request(token).finish(),
        signal
    });
    if (!response.ok || !response.body || response.headers.get('content-type')?.split(';')[0].trim() !== type) {
        void response.body?.cancel().catch(() => undefined);
        throw Object.assign(new Error(`Devin: ${method} failed (HTTP ${response.status})`), {
            status: response.status
        });
    }
    return response.body as ReadableStream<Uint8Array>;
}

export async function getDevinModels(
    fetch: typeof globalThis.fetch,
    token: string,
    signal?: AbortSignal
): Promise<ModelConfig[]> {
    const timeout = AbortSignal.timeout(15_000);
    const body = await post(fetch, token, signal ? AbortSignal.any([signal, timeout]) : timeout);
    const catalog = new Message(await readAllBytes(body, MAX_FRAME));
    const models = new Map<string, ModelConfig>();
    for (const row of catalog.messages(1)) {
        const id = row.text(22);
        const window = row.numbers.get(18) ?? 0;
        if (
            !/^[\w.-]+$/.test(id) ||
            id.startsWith('fusion-') ||
            row.numbers.get(4) ||
            !Number.isSafeInteger(window) ||
            window < 4
        ) {
            continue;
        }
        const maxOutputTokens = Math.min(64_000, Math.floor(window / 4));
        models.set(id, {
            id,
            name: row.text(1) || id,
            tooltip: `Devin · ${id}`,
            maxInputTokens: window - maxOutputTokens,
            maxOutputTokens,
            capabilities: { toolCalling: true, imageInput: row.numbers.get(5) === 1 }
        });
    }
    if (!models.size) {
        throw new Error('Devin: no available models');
    }
    return [...models.values()];
}

// 不把服务端返回的错误正文或工具参数带进 JSON.parse 的异常日志。
export function parseObject(bytes: Uint8Array): object | undefined {
    try {
        const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            return value;
        }
    } catch {
        return undefined;
    }
}

export async function* streamDevinChat(
    fetch: typeof globalThis.fetch,
    token: string,
    chat: BinaryWriter,
    signal: AbortSignal
) {
    const body = await post(fetch, token, signal, chat);
    let ended = false;
    for await (const { flags, data } of transformSplitEnvelope(MAX_FRAME)(body)) {
        if (ended || flags > 3) {
            throw new Error('Devin: invalid Connect frame');
        }
        const payload = flags & 1 ? await unzip(data, { maxOutputLength: MAX_FRAME }) : data;
        if (flags & endStreamFlag) {
            if (endStreamFromJson(payload).error) {
                throw new Error('Devin: chat request failed');
            }
            ended = true;
        } else {
            yield new Message(payload);
        }
    }
    if (!ended) {
        throw new Error('Devin: incomplete response');
    }
}

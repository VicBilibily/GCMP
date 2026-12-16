import { createHash, randomBytes } from 'node:crypto';
import { BinaryReader, BinaryWriter, WireType } from '@bufbuild/protobuf/wire';

// 仅定义 GCMP 需要的 Devin Connect 字段。字段号参照 GCMP #438 和 CLIProxyAPI
// internal/runtime/executor/helps/devin_wire.go，未知字段由 protobuf 库处理。
export class ProtoMessage {
    private readonly bytes = new Map<number, Uint8Array[]>();
    private readonly numbers = new Map<number, number>();

    constructor(data: Uint8Array) {
        const reader = new BinaryReader(data);
        while (reader.pos < reader.len) {
            const [field, wire] = reader.tag();
            switch (wire) {
                case WireType.LengthDelimited: {
                    const values = this.bytes.get(field) ?? [];
                    values.push(reader.bytes());
                    this.bytes.set(field, values);
                    break;
                }
                case WireType.Varint: {
                    const value = Number(reader.uint64());
                    if (Number.isSafeInteger(value)) {
                        this.numbers.set(field, value);
                    }
                    break;
                }
                case WireType.Bit32:
                    this.numbers.set(field, reader.float());
                    break;
                default:
                    reader.skip(wire, field);
            }
        }
    }

    values(field: number): readonly Uint8Array[] {
        return this.bytes.get(field) ?? [];
    }

    string(field: number): string {
        const value = this.values(field).at(-1);
        return value ? Buffer.from(value).toString('utf8') : '';
    }

    number(field: number): number | undefined {
        return this.numbers.get(field);
    }

    message(field: number): ProtoMessage | undefined {
        const value = this.values(field).at(-1);
        return value && new ProtoMessage(value);
    }

    *messages(field: number): Iterable<ProtoMessage> {
        for (const value of this.values(field)) {
            yield new ProtoMessage(value);
        }
    }
}

const { LengthDelimited, Varint, Bit64 } = WireType;
const CLIENT_VERSION = '3000.10.21';

/** GetCliModelConfigs、GetUserStatus 和 GetChatMessage 均以 metadata 开头。 */
export function withMetadata(token: string): BinaryWriter {
    const writer = new BinaryWriter().tag(1, LengthDelimited).fork();
    writer.tag(1, LengthDelimited).string('chisel');
    writer.tag(2, LengthDelimited).string(CLIENT_VERSION);
    writer.tag(3, LengthDelimited).string(token);
    writer.tag(4, LengthDelimited).string('en');
    writer.tag(5, LengthDelimited).string(process.platform === 'win32' ? 'windows' : process.platform);
    writer.tag(7, LengthDelimited).string(CLIENT_VERSION);
    writer.tag(12, LengthDelimited).string('chisel');
    writer.tag(31, LengthDelimited).string(randomBytes(366).toString('hex'));
    return writer.join();
}

export interface DevinPrompt {
    source: 1 | 2 | 4; // user, assistant, tool
    text: string;
    calls?: { id: string; name: string; argumentsJson: string }[];
    resultId?: string;
    images?: { data: string; mimeType: string }[];
    thinking?: string;
    thinkingRedacted?: boolean;
    signature?: Uint8Array;
    signatureType?: string;
    geminiSignature?: Uint8Array;
}

export interface DevinChat {
    uid: string;
    sessionId: string;
    system: string;
    prompts: DevinPrompt[];
    tools: readonly { name: string; description: string; inputSchema?: object }[];
    maxOutputTokens: number;
}

// 对话、分支和消息的 ID 在后续请求中保持稳定，不向服务器暴露 VS Code 的内部会话标识。
function stableId(...parts: unknown[]): string {
    const bytes = createHash('sha256').update(JSON.stringify(parts)).digest();
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString('hex', 0, 16);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function encodeChat(token: string, chat: DevinChat): Uint8Array<ArrayBuffer> {
    const writer = withMetadata(token);
    if (chat.system) {
        writer.tag(2, LengthDelimited).string(chat.system);
    }
    let turn = 0;
    for (const [index, prompt] of chat.prompts.entries()) {
        if (prompt.source === 2) {
            turn++;
        }
        writer.tag(3, LengthDelimited).fork();
        writer
            .tag(1, LengthDelimited)
            .string(stableId(chat.sessionId, index, prompt.text, prompt.calls, prompt.resultId));
        writer.tag(2, Varint).uint32(prompt.source);
        writer.tag(3, LengthDelimited).string(prompt.text);
        for (const call of prompt.calls ?? []) {
            writer.tag(6, LengthDelimited).fork();
            writer.tag(1, LengthDelimited).string(call.id);
            writer.tag(2, LengthDelimited).string(call.name);
            writer.tag(3, LengthDelimited).string(call.argumentsJson);
            writer.join();
        }
        if (prompt.resultId) {
            writer.tag(7, LengthDelimited).string(prompt.resultId);
        }
        for (const image of prompt.images ?? []) {
            writer.tag(10, LengthDelimited).fork();
            writer.tag(1, LengthDelimited).string(image.data);
            writer.tag(2, LengthDelimited).string(image.mimeType);
            writer.join();
        }
        if (prompt.thinkingRedacted) {
            writer.tag(13, Varint).uint32(1);
        } else if (prompt.thinking) {
            writer.tag(11, LengthDelimited).string(prompt.thinking);
        }
        if (prompt.signature) {
            writer.tag(12, LengthDelimited).bytes(prompt.signature);
        }
        if (prompt.geminiSignature) {
            writer.tag(17, LengthDelimited).bytes(prompt.geminiSignature);
        }
        if (prompt.signatureType) {
            writer.tag(18, LengthDelimited).string(prompt.signatureType);
        }
        writer.join();
    }
    writer.tag(7, Varint).uint32(5);
    writer.tag(8, LengthDelimited).fork();
    writer.tag(1, Varint).uint32(1);
    writer.tag(2, Varint).uint32(chat.maxOutputTokens);
    writer.tag(3, Varint).uint32(400);
    writer.tag(5, Bit64).double(1);
    writer.tag(7, Varint).uint32(40);
    writer.tag(8, Bit64).double(Math.fround(0.95));
    writer.join();
    for (const tool of chat.tools) {
        writer.tag(10, LengthDelimited).fork();
        writer.tag(1, LengthDelimited).string(tool.name);
        writer.tag(2, LengthDelimited).string(tool.description);
        writer.tag(3, LengthDelimited).string(JSON.stringify(tool.inputSchema ?? { type: 'object', properties: {} }));
        writer.join();
    }
    writer.tag(15, LengthDelimited).fork();
    writer.tag(1, LengthDelimited).string(stableId('thread', chat.sessionId));
    if (turn > 0) {
        writer.tag(2, Varint).uint32(turn);
    }
    writer.tag(3, Varint).uint32(4);
    if (chat.prompts.at(-1)?.source === 1 && (turn === 0 || chat.prompts.at(-2)?.source !== 1)) {
        writer.tag(4, Varint).uint32(14);
    }
    writer.join();
    writer.tag(16, LengthDelimited).string(stableId('cascade', chat.sessionId));
    writer.tag(20, Varint).uint32(1);
    writer.tag(21, LengthDelimited).string(chat.uid);
    return writer.finish();
}

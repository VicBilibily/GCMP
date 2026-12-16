import type { GenericUsageData } from '../../usages/fileLogger/types';
import type { StreamReporter } from '../streamReporter';
import { DevinError } from './connect';
import { type DevinChat, ProtoMessage } from './wire';

interface PendingCall {
    id: string;
    name: string;
    args: Uint8Array[];
    complete?: boolean;
}

function parseArgs(call: PendingCall): object | undefined {
    try {
        const json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(call.args));
        const value: unknown = JSON.parse(json);
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            return value;
        }
    } catch {
        // 分片可能落在 UTF-8 字符或 JSON 值中间，直到结束帧才能判定数据不完整。
    }
}

// 兼容仅接受字母数字、下划线和连字符的调用方。保留 # 后缀，避免并行调用 ID 冲突。
const CALL_PREFIX = 'gcmp_devin_';
export function localCallId(raw: string): string {
    return /^[\w-]+$/.test(raw) && !raw.startsWith(CALL_PREFIX) ?
            raw
        :   CALL_PREFIX + Buffer.from(raw).toString('base64url');
}

export function rawCallId(local: string): string {
    if (local.startsWith(CALL_PREFIX)) {
        const raw = Buffer.from(local.slice(CALL_PREFIX.length), 'base64url').toString('utf8');
        if (raw && localCallId(raw) === local) {
            return raw;
        }
    }
    return local;
}

type Sink = Pick<StreamReporter, 'reportText' | 'bufferThinking' | 'reportToolCall' | 'setResponseId'>;

export class DevinStream {
    private readonly text = new TextDecoder('utf-8', { fatal: true });
    private readonly thinking = new TextDecoder('utf-8', { fatal: true });
    private readonly calls = new Map<string, PendingCall>();
    private readonly signatures: Uint8Array[] = [];
    private signatureType = '';
    private geminiSignature?: string;
    private thinkingRedacted = false;
    private stop = 0;
    private hasText = false;
    private readonly counts = new Map<number, number>();
    private readonly dimensions = new Map<string, number>();

    constructor(
        private readonly sink: Sink,
        private readonly tools: DevinChat['tools']
    ) {}

    private appendCall(delta: ProtoMessage): void {
        const id = delta.string(1);
        const name = delta.string(2);
        if (delta.string(4) || delta.string(5)) {
            throw new DevinError('Invalid tool call reported by the server.');
        }
        let call = this.calls.get(id);
        if (!id) {
            // 无 ID 的增量只能归属唯一的未完成调用，不能猜测最后一个并行调用。
            let open = [...this.calls.values()].filter(entry => !entry.complete);
            // 仅在需要区分并行调用时检测闭合，避免逐增量重解析同一份长 JSON。
            if (open.length > 1) {
                open = open.filter(entry => {
                    entry.complete = Boolean(parseArgs(entry));
                    return !entry.complete;
                });
            }
            if (open.length !== 1) {
                throw new DevinError('Ambiguous tool call fragment.');
            }
            call = open[0];
        }
        if (!call) {
            call = { id, name, args: [] };
            this.calls.set(id, call);
        }
        if (name && call.name && call.name !== name) {
            throw new DevinError('Conflicting names for the same tool call.');
        }
        call.name ||= name;
        for (const bytes of delta.values(3)) {
            call.args.push(bytes);
        }
    }

    private readUsage(frame: ProtoMessage): void {
        for (const usage of frame.messages(7)) {
            for (const index of [2, 3, 4, 5]) {
                const count = usage.number(index);
                if (count !== undefined && Number.isSafeInteger(count) && count >= 0) {
                    this.counts.set(index, count);
                }
            }
        }
        for (const group of frame.messages(28)) {
            if (group.string(1).toLowerCase() !== 'token usage') {
                continue;
            }
            for (const metric of group.messages(2)) {
                const count = metric.message(4)?.number(2);
                if (count !== undefined && Number.isSafeInteger(count) && count >= 0) {
                    this.dimensions.set(metric.string(5), count);
                }
            }
        }
    }

    get hasGeneratedContent(): boolean {
        return this.hasText || this.calls.size > 0 || this.signatures.length > 0 || Boolean(this.geminiSignature);
    }

    get usage(): GenericUsageData | undefined {
        // Devin 的未缓存输入、缓存写入、缓存读取互不重叠，对应 GCMP 的 Anthropic 统计口径。
        // protobuf 可省略值为零的字段；存在原生缓存用量时，缺失的输入计数视作零。
        const native = this.counts.get(2) ?? (this.counts.get(4) || this.counts.get(5) ? 0 : undefined);
        const dimensionInput = this.dimensions.get('input_tokens');
        const dimensionWrite =
            this.dimensions.get('cache_write_tokens') ?? this.dimensions.get('cache_creation_tokens');
        const output = this.counts.get(3) ?? this.dimensions.get('output_tokens') ?? 0;
        const write = this.counts.get(4) ?? dimensionWrite ?? 0;
        const dimensionRead =
            this.dimensions.get('cached_input_tokens') ?? this.dimensions.get('cache_read_tokens') ?? 0;
        const read = this.counts.get(5) ?? dimensionRead;
        // #28 的 input_tokens 包含写缓存。若 #7 各项与显示口径完全相同，只计一次写入。
        const includesWrite =
            native === undefined ||
            (native >= write && native === dimensionInput && write === dimensionWrite && read === dimensionRead);
        const input = Math.max(0, (native ?? dimensionInput ?? 0) - (includesWrite ? write : 0));
        if (input || output || write || read) {
            return {
                input_tokens: input,
                output_tokens: output,
                cache_creation_input_tokens: write,
                cache_read_input_tokens: read
            };
        }
    }

    accept(payload: Uint8Array): void {
        const frame = new ProtoMessage(payload);
        const responseId = frame.string(17) || frame.string(1);
        if (responseId) {
            this.sink.setResponseId(responseId);
        }
        this.stop = frame.number(5) || this.stop;
        this.readUsage(frame);
        this.thinkingRedacted ||= frame.number(11) === 1;
        for (const chunk of frame.values(9)) {
            const value = this.thinking.decode(chunk, { stream: true });
            if (value && !this.thinkingRedacted) {
                this.sink.bufferThinking(value);
            }
        }
        for (const chunk of frame.values(3)) {
            const value = this.text.decode(chunk, { stream: true });
            if (value) {
                this.hasText = true;
                this.sink.reportText(value);
            }
        }
        for (const delta of frame.messages(6)) {
            this.appendCall(delta);
        }
        for (const signature of frame.values(10)) {
            this.signatures.push(signature);
        }
        this.signatureType += frame.string(21);
        const geminiSignature = frame.values(20).at(-1);
        if (geminiSignature?.length) {
            this.geminiSignature = Buffer.from(geminiSignature).toString('base64');
        }
    }

    /** 仅在 Connect 成功结束后调用。整批校验通过才派发工具，失败时不会执行部分调用。 */
    finish() {
        this.text.decode();
        this.thinking.decode();
        if (this.stop === 1 || this.stop === 3 || this.stop === 11) {
            throw new DevinError(
                this.stop === 11 ?
                    'Response blocked by content filter.'
                :   'Incomplete response or output limit reached.'
            );
        }
        if (!this.hasText && !this.calls.size) {
            throw new DevinError('Empty response.', 502);
        }
        const calls = Array.from(this.calls.values(), call => {
            const tool = this.tools.find(item => item.name === call.name);
            // 无参工具可能完全省略参数字段；不能把截断或损坏的 JSON 当作空对象。
            const args = !tool?.inputSchema && call.args.every(bytes => !bytes.length) ? {} : parseArgs(call);
            if (!tool || !args) {
                throw new DevinError('Invalid or unavailable tool call.');
            }
            return { id: localCallId(call.id), name: call.name, args };
        });
        for (const call of calls) {
            this.sink.reportToolCall(call.id, call.name, call.args);
        }
        return {
            finishReason: calls.length ? 'tool_calls' : 'stop',
            signature: this.signatures.length ? Buffer.concat(this.signatures).toString('base64') : undefined,
            signatureType: this.signatureType || undefined,
            geminiSignature: this.geminiSignature,
            thinkingRedacted: this.thinkingRedacted || undefined
        };
    }
}

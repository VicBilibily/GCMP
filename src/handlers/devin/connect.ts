import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { withMetadata } from './wire';
import devin from '../../providers/config/devin.json';

const API = `${devin.baseUrl}/exa.api_server_pb.ApiServerService`;
const SEATS = `${devin.baseUrl}/exa.seat_management_pb.SeatManagementService`;
const MAX_FRAME = 16 * 1024 * 1024;
const unzip = promisify(gunzip);

const STATUS = new Map<string, number>([
    ['invalid_argument', 400],
    ['unauthenticated', 401],
    ['permission_denied', 403],
    ['not_found', 404],
    ['resource_exhausted', 429],
    ['internal', 500],
    ['unavailable', 503],
    ['deadline_exceeded', 504]
]);

// 不把服务端返回的原始正文、授权头或 protobuf 内容交给日志、HAR 和重试提示。
export class DevinError extends Error {
    constructor(
        message: string,
        readonly status?: number,
        readonly code?: string
    ) {
        super(`Devin: ${message}`);
    }
}

function rpcError(status: number): DevinError {
    const message =
        status === 401 ? 'Session expired or invalid. Sign in to Devin again.'
        : status === 403 ? 'Access denied. Check your Devin plan and model permissions.'
        : status === 429 ? 'Rate limit or quota exceeded.'
        : `Request failed (HTTP ${status}).`;
    return new DevinError(message, status);
}

function checkTrailer(body: Uint8Array): void {
    const text = Buffer.from(body).toString('utf8').trim();
    if (!text) {
        return;
    }
    let trailer: unknown;
    try {
        trailer = JSON.parse(text);
    } catch {
        throw new DevinError('Invalid Connect trailer.');
    }
    if (!trailer || typeof trailer !== 'object' || Array.isArray(trailer)) {
        throw new DevinError('Invalid Connect trailer.');
    }
    if ('error' in trailer) {
        const { error } = trailer;
        const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
        const message =
            error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' ?
                error.message
            :   '';
        if (code === 'resource_exhausted' && /\b(daily|weekly|monthly)\b.{0,40}\b(quota|limit|cap)\b/i.test(message)) {
            throw new DevinError('Subscription usage limit reached.', 429, 'usage_limit_reached');
        }
        if (code === 'permission_denied' && /\bhigh demand\b/i.test(message)) {
            throw new DevinError('Model temporarily overloaded.', 503);
        }
        const status = typeof code === 'string' ? STATUS.get(code) : undefined;
        throw status ? rpcError(status) : new DevinError('Chat stream failed.');
    }
}

export function envelope(data: Uint8Array): Uint8Array<ArrayBuffer> {
    const bytes = new Uint8Array(5 + data.length);
    new DataView(bytes.buffer).setUint32(1, data.length);
    bytes.set(data, 5);
    return bytes;
}

/** HTTP 分块可以在任意字节断开。先读取 5 字节帧头，每个包体只分配一次。 */
export async function* decodeConnect(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
    const header = new Uint8Array(5);
    let frame: Uint8Array | undefined;
    let offset = 0;
    let ended = false;
    for await (const chunk of chunks) {
        let index = 0;
        while (index < chunk.length) {
            if (ended) {
                throw new DevinError('Unexpected data after Connect trailer.');
            }
            const target = frame ?? header;
            const length = Math.min(target.length - offset, chunk.length - index);
            target.set(chunk.subarray(index, index + length), offset);
            offset += length;
            index += length;
            if (offset < target.length) {
                continue;
            }
            offset = 0;
            const flags = header[0];
            if (!frame) {
                const size = new DataView(header.buffer).getUint32(1);
                if (flags > 3 || size > MAX_FRAME) {
                    throw new DevinError('Invalid Connect frame header.');
                }
                frame = new Uint8Array(size);
                if (size > 0) {
                    continue;
                }
            }
            const payload = flags & 1 ? await unzip(frame, { maxOutputLength: 64 * 1024 * 1024 }) : frame;
            frame = undefined;
            if (flags & 2) {
                checkTrailer(payload);
                ended = true;
            } else {
                yield payload;
            }
        }
    }
    if (!ended) {
        throw new DevinError('Unexpected EOF before Connect trailer.', undefined, 'ECONNRESET');
    }
}

export async function readLimitedBody(body: Response['body'], limit: number): Promise<Buffer> {
    const reader = body?.getReader();
    if (!reader) {
        throw new DevinError('Missing response body.');
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
        for (;;) {
            const { value, done } = await reader.read();
            if (done) {
                return Buffer.concat(chunks, size);
            }
            size += value.byteLength;
            if (size > limit) {
                throw new DevinError('Response too large.');
            }
            chunks.push(value);
        }
    } finally {
        await reader.cancel().catch(() => {});
    }
}

export class DevinClient {
    constructor(private readonly fetch: typeof globalThis.fetch) {}

    private async post(
        url: string,
        token: string,
        body: Uint8Array<ArrayBuffer>,
        signal: AbortSignal,
        stream: boolean
    ) {
        const contentType = stream ? 'application/connect+proto' : 'application/proto';
        const response = await this.fetch(url, {
            method: 'POST',
            redirect: 'error',
            headers: {
                Authorization: `Basic ${token}-${token}`,
                'Connect-Protocol-Version': '1',
                'Content-Type': contentType,
                Accept: contentType,
                ...(stream ? { 'Connect-Accept-Encoding': 'gzip' } : {})
            },
            body,
            signal
        });
        if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            throw rpcError(response.status);
        }
        if (response.headers.get('content-type')?.split(';')[0].trim() !== contentType || !response.body) {
            await response.body?.cancel().catch(() => {});
            throw new DevinError('Unexpected RPC response.');
        }
        return response.body;
    }

    async unary(method: 'GetCliModelConfigs' | 'GetUserStatus', token: string, signal?: AbortSignal): Promise<Buffer> {
        const url = method === 'GetUserStatus' ? SEATS : API;
        const timeout = AbortSignal.timeout(15_000);
        const body = await this.post(
            `${url}/${method}`,
            token,
            withMetadata(token).finish(),
            signal ? AbortSignal.any([signal, timeout]) : timeout,
            false
        );
        return readLimitedBody(body, MAX_FRAME);
    }

    async *chat(token: string, payload: Uint8Array, signal: AbortSignal): AsyncGenerator<Uint8Array> {
        const controller = new AbortController();
        const combined = AbortSignal.any([signal, controller.signal]);
        const timeout = () => controller.abort(new DevinError('Chat timed out.', undefined, 'ETIMEDOUT'));
        let timer = setTimeout(timeout, 300_000);
        try {
            const body = await this.post(`${API}/GetChatMessage`, token, envelope(payload), combined, true);
            const reader = body.getReader();
            async function* chunks() {
                try {
                    for (;;) {
                        const { value, done } = await reader.read();
                        if (done) {
                            break;
                        }
                        clearTimeout(timer);
                        timer = setTimeout(timeout, 120_000);
                        yield value;
                    }
                } finally {
                    await reader.cancel().catch(() => {});
                }
            }
            yield* decodeConnect(chunks());
        } catch (error) {
            combined.throwIfAborted();
            throw error;
        } finally {
            clearTimeout(timer);
            controller.abort();
        }
    }
}

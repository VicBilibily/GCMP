/*---------------------------------------------------------------------------------------------
 *  Volcengine (火山方舟) OpenAPI V4 签名
 *  HMAC-SHA256：CanonicalRequest → StringToSign → 派生 SigningKey → Signature。
 *  参考火山引擎《签名方法》：Credential 首段为 8 位日期，SignedHeaders 固定
 *  content-type;host;x-content-sha256;x-date，query 需按 RFC 3986 严格转义。
 *---------------------------------------------------------------------------------------------*/

import { createHash, createHmac } from 'node:crypto';

export interface VolcengineSignOptions {
    accessKeyId: string;
    secretAccessKey: string;
    /** 请求 Host（不含 scheme）。 */
    host: string;
    /** 服务名：ark / billing 等。 */
    service: string;
    /** 查询参数 Action。 */
    action: string;
    /** 查询参数 Version。 */
    version: string;
    /** POST 请求体（会序列化为 JSON 并计算 X-Content-Sha256）。 */
    body?: Record<string, unknown>;
    /** 默认 cn-beijing。 */
    region?: string;
    /** 固定签名时间（测试用）。 */
    now?: Date;
}

export interface VolcengineSignedRequest {
    url: string;
    init: RequestInit;
}

const DEFAULT_REGION = 'cn-beijing';
const SIGNED_HEADERS = 'content-type;host;x-content-sha256;x-date';
const CONTENT_TYPE = 'application/json';

function sha256Hex(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
}

function hmacSha256(key: string | Buffer, value: string): Buffer {
    return createHmac('sha256', key).update(value, 'utf8').digest();
}

/** RFC 3986 严格转义：额外转义 encodeURIComponent 未处理的 ! ' ( ) *。 */
function encodeRfc3986(value: string): string {
    return encodeURIComponent(value).replace(
        /[!'()*]/g,
        char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
    );
}

function formatXDate(date: Date): string {
    return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

export function buildVolcengineSignedRequest(options: VolcengineSignOptions): VolcengineSignedRequest {
    const region = options.region ?? DEFAULT_REGION;
    const xDate = formatXDate(options.now ?? new Date());
    const shortDate = xDate.slice(0, 8);
    const bodyText = options.body === undefined ? '' : JSON.stringify(options.body);
    const payloadHash = sha256Hex(bodyText);

    const query: Record<string, string> = { Action: options.action, Version: options.version };
    const canonicalQuery = Object.keys(query)
        .sort()
        .map(key => `${encodeRfc3986(key)}=${encodeRfc3986(query[key])}`)
        .join('&');

    const canonicalHeaders =
        `content-type:${CONTENT_TYPE}\n` +
        `host:${options.host}\n` +
        `x-content-sha256:${payloadHash}\n` +
        `x-date:${xDate}\n`;
    const canonicalRequest = ['POST', '/', canonicalQuery, canonicalHeaders, SIGNED_HEADERS, payloadHash].join('\n');

    const scope = `${shortDate}/${region}/${options.service}/request`;
    const stringToSign = ['HMAC-SHA256', xDate, scope, sha256Hex(canonicalRequest)].join('\n');

    const kDate = hmacSha256(options.secretAccessKey, shortDate);
    const kRegion = hmacSha256(kDate, region);
    const kService = hmacSha256(kRegion, options.service);
    const kSigning = hmacSha256(kService, 'request');
    const signature = hmacSha256(kSigning, stringToSign).toString('hex');

    const authorization = `HMAC-SHA256 Credential=${options.accessKeyId}/${scope}, SignedHeaders=${SIGNED_HEADERS}, Signature=${signature}`;

    return {
        url: `https://${options.host}/?${canonicalQuery}`,
        init: {
            method: 'POST',
            headers: {
                'Content-Type': CONTENT_TYPE,
                Host: options.host,
                'X-Content-Sha256': payloadHash,
                'X-Date': xDate,
                Authorization: authorization
            },
            body: bodyText
        }
    };
}

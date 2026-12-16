import { createHash, randomBytes } from 'node:crypto';
import { DevinError, readLimitedBody } from '../../handlers/devin/connect';

// 与通用 `<provider>.apiKey` 命名空间隔离，防止自定义端点或配置集读取 OAuth 令牌。
export const DEVIN_SESSION_KEY = 'devin.sessionToken';

export function devinSessionHash(token: string): string {
    return createHash('sha256').update(token).digest('hex');
}

/**
 * Devin CLI 的手动 PKCE 登录。授权码由用户从浏览器粘贴，远程扩展宿主不必开放回调端口。
 * 参考 CLIProxyAPI internal/auth/devin/devin_auth.go。
 */
export function beginDevinLogin() {
    const verifier = randomBytes(64).toString('base64url');
    const state = randomBytes(32).toString('base64url');
    const url = new URL('https://app.devin.ai/auth/cli/continue');
    url.search = new URLSearchParams({
        state,
        prompt: 'select_account',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
        cli_pkce_marker: '1'
    }).toString();
    return { url, verifier, state };
}

export function normalizeDevinToken(raw: string): string {
    const token = raw.trim();
    if (!/^[\x21-\x7e]+$/.test(token) || token === 'devin-session-token$') {
        throw new DevinError('Invalid session token.');
    }
    return token.startsWith('eyJ') ? 'devin-session-token$' + token : token;
}

/** 只导入用户选取的凭据文件中的会话字段。不得采用文件内的 api_server_url 发送令牌。 */
export function importDevinToken(toml: string): string {
    const values = new Map<string, string>();
    for (const line of toml.split(/\r?\n/)) {
        const match = /^\s*(windsurf_api_key|session_token)\s*=\s*(["'])([^"']+)\2\s*(?:#.*)?$/.exec(line);
        if (match) {
            if (values.has(match[1])) {
                throw new DevinError('Multiple credentials found. Enter a single session token instead.');
            }
            values.set(match[1], match[3]);
        }
    }
    return normalizeDevinToken(values.get('windsurf_api_key') ?? values.get('session_token') ?? '');
}

function authorizationCode(input: string, state: string): string {
    let code = input.trim();
    if (/^https?:\/\//i.test(code)) {
        const url = URL.parse(code);
        if (!url || url.searchParams.get('state') !== state || url.searchParams.has('error')) {
            throw new DevinError('Invalid OAuth state. Start a new login.');
        }
        code = url.searchParams.get('code') ?? '';
    }
    if (!code || /[\s/?#]/.test(code)) {
        throw new DevinError('Invalid authorization code.');
    }
    return code;
}

export async function finishDevinLogin(
    login: ReturnType<typeof beginDevinLogin>,
    input: string,
    fetch: typeof globalThis.fetch,
    signal: AbortSignal
): Promise<string> {
    const code = authorizationCode(input, login.state);
    const response = await fetch('https://api.devin.ai/auth/cli/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        redirect: 'error',
        body: JSON.stringify({ code, code_verifier: login.verifier }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)])
    });
    if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new DevinError(`Sign-in failed (HTTP ${response.status}).`, response.status);
    }
    const body = await readLimitedBody(response.body, 1024 * 1024);
    let data: unknown;
    try {
        data = JSON.parse(body.toString('utf8'));
    } catch {
        throw new DevinError('Invalid sign-in response.');
    }
    if (!data || typeof data !== 'object' || !('token' in data) || typeof data.token !== 'string') {
        throw new DevinError('Missing session token.');
    }
    return normalizeDevinToken(data.token);
}

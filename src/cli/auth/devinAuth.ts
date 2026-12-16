import { createHash, randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { getDevinModels } from '../../handlers/devin/protocol';
import type { ModelConfig } from '../../types/sharedTypes';
import { ConfigManager } from '../../utils/config/configManager';
import { t } from '../../utils/runtime/l10n';

// 使用独立会话，避免通用 API Key 配置将令牌发送到自定义端点。
export const DEVIN_SESSION = 'devin.sessionToken';

export function devinFetch(modelConfig?: ModelConfig) {
    return ConfigManager.createProxyAwareFetch({ providerKey: 'devin', modelConfig, skipHar: true });
}

async function browserLogin(signal: AbortSignal) {
    const verifier = randomBytes(64).toString('base64url');
    const query = new URLSearchParams({
        state: randomBytes(32).toString('base64url'),
        prompt: 'select_account',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
        cli_pkce_marker: '1'
    });
    const url = vscode.Uri.parse(`https://app.devin.ai/auth/cli/continue?${query}`);
    if (!(await vscode.env.openExternal(url))) {
        throw new Error('Cannot open browser');
    }
    const code = await vscode.window.showInputBox({
        prompt: t('Paste the authorization code from Devin.', '请粘贴 Devin 网页显示的授权码。'),
        password: true,
        ignoreFocusOut: true
    });
    if (!code || signal.aborted) {
        return;
    }
    const response = await devinFetch()('https://api.devin.ai/auth/cli/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        redirect: 'error',
        body: JSON.stringify({ code: code.trim(), code_verifier: verifier }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)])
    });
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error('Devin login failed');
    }
    const data = await response.json();
    return typeof data?.token === 'string' ? data.token : '';
}

async function importCredentials() {
    const files = await vscode.window.showOpenDialog({ filters: { 'Devin CLI credentials.toml': ['toml'] } });
    if (!files?.length) {
        return;
    }
    if ((await vscode.workspace.fs.stat(files[0])).size > 1024 * 1024) {
        throw new Error('Invalid credentials.toml');
    }
    const toml = new TextDecoder().decode(await vscode.workspace.fs.readFile(files[0]));
    const tokens = [...toml.matchAll(/^\s*(?:windsurf_api_key|session_token)\s*=\s*(["'])([^"']+)\1\s*(?:#.*)?$/gm)];
    return tokens.length === 1 ? tokens[0][2] : '';
}

export async function manageDevinLogin(secrets: vscode.SecretStorage, signal: AbortSignal) {
    const previous = await secrets.get(DEVIN_SESSION);
    const actions = [
        { label: t('Sign in with a browser', '通过浏览器登录'), login: browserLogin },
        {
            label: t('Import Devin CLI credentials.toml', '导入 Devin CLI 的 credentials.toml'),
            login: importCredentials
        }
    ];
    const action = await vscode.window.showQuickPick(
        previous ? [...actions, { label: t('Sign out', '退出登录') }] : actions,
        { title: 'GCMP · Devin' }
    );
    if (!action || (await secrets.get(DEVIN_SESSION)) !== previous || signal.aborted) {
        return;
    }
    if (!('login' in action)) {
        return secrets.delete(DEVIN_SESSION);
    }
    try {
        const raw = await action.login(signal);
        if (raw === undefined || signal.aborted) {
            return;
        }
        if (!/^[\x21-\x7e]+$/.test(raw)) {
            throw new Error('Invalid credential');
        }
        const token = raw.startsWith('eyJ') ? 'devin-session-token$' + raw : raw;
        await getDevinModels(devinFetch(), token, signal);
        if ((await secrets.get(DEVIN_SESSION)) === previous && !signal.aborted) {
            await secrets.store(DEVIN_SESSION, token);
            void vscode.window.showInformationMessage(t('Signed in to Devin.', '已登录 Devin。'));
        }
    } catch {
        if (signal.aborted) {
            return;
        }
        void vscode.window.showErrorMessage(
            t('Devin sign-in failed. Check your credentials and network.', 'Devin 登录失败，请检查凭据和网络。')
        );
    }
}

import * as vscode from 'vscode';
import {
    DEVIN_SESSION_KEY,
    beginDevinLogin,
    finishDevinLogin,
    importDevinToken,
    normalizeDevinToken
} from '../cli/auth/devinAuth';
import { decodeCatalog, type DevinModel } from '../handlers/devin/catalog';
import { DevinClient, DevinError } from '../handlers/devin/connect';
import { ConfigManager } from '../utils/config/configManager';
import { t } from '../utils/runtime/l10n';

type Action = 'login' | 'import' | 'token' | 'verify' | 'logout';

async function chooseAction(secrets: vscode.SecretStorage): Promise<Action | undefined> {
    const items: (vscode.QuickPickItem & { action: Action })[] = [
        { label: t('$(globe) Sign in with a browser', '$(globe) 通过浏览器登录'), action: 'login' },
        {
            label: t('$(file) Import Devin CLI credentials.toml', '$(file) 导入 Devin CLI 的 credentials.toml'),
            action: 'import'
        },
        { label: t('$(key) Enter session token', '$(key) 输入会话令牌'), action: 'token' }
    ];
    if (await secrets.get(DEVIN_SESSION_KEY)) {
        items.push(
            {
                label: t('$(refresh) Check connection and refresh models', '$(refresh) 验证连接并刷新模型'),
                action: 'verify'
            },
            { label: t('$(sign-out) Sign out of GCMP', '$(sign-out) 清除 GCMP 保存的登录信息'), action: 'logout' }
        );
    }
    return (await vscode.window.showQuickPick(items, { title: 'GCMP · Devin' }))?.action;
}

async function readCredential(secrets: vscode.SecretStorage, action: Exclude<Action, 'logout'>) {
    if (action === 'login') {
        const login = beginDevinLogin();
        if (!(await vscode.env.openExternal(vscode.Uri.parse(login.url.href)))) {
            throw new DevinError(t('Cannot open browser.', '无法打开浏览器。'));
        }
        const code = await vscode.window.showInputBox({
            title: 'GCMP · Devin',
            prompt: t('Paste the authorization code from Devin.', '请粘贴 Devin 网页显示的授权码。'),
            ignoreFocusOut: true,
            password: true
        });
        if (!code) {
            return;
        }
        return (signal: AbortSignal) => finishDevinLogin(login, code, devinFetch(), signal);
    }
    if (action === 'import') {
        const files = await vscode.window.showOpenDialog({
            title: t('Select Devin CLI credentials.toml', '选择 Devin CLI 的 credentials.toml'),
            filters: { TOML: ['toml'] },
            canSelectMany: false
        });
        if (!files?.length) {
            return;
        }
        const file = files[0];
        if ((await vscode.workspace.fs.stat(file)).size > 1024 * 1024) {
            throw new DevinError(t('Credential file is too large.', '凭据文件过大。'));
        }
        const token = importDevinToken(new TextDecoder().decode(await vscode.workspace.fs.readFile(file)));
        return () => token;
    }
    const token =
        action === 'verify' ?
            await secrets.get(DEVIN_SESSION_KEY)
        :   await vscode.window.showInputBox({
                title: 'GCMP · Devin',
                prompt: t('Enter your Devin session token.', '请输入 Devin 会话令牌。'),
                placeHolder: 'devin-session-token$…',
                password: true,
                ignoreFocusOut: true
            });
    return token ? () => normalizeDevinToken(token) : undefined;
}

function devinFetch() {
    return ConfigManager.createProxyAwareFetch({ providerKey: 'devin', skipHar: true });
}

export async function queryDevinModels(token: string, signal: AbortSignal) {
    const client = new DevinClient(devinFetch());
    const data = await client.unary('GetCliModelConfigs', normalizeDevinToken(token), signal);
    return decodeCatalog(data);
}

export async function runDevinWizard(
    secrets: vscode.SecretStorage,
    signal: AbortSignal,
    onVerified: (token: string, models: DevinModel[]) => void,
    selected?: Action
): Promise<void> {
    try {
        const action = selected ?? (await chooseAction(secrets));
        if (!action || signal.aborted) {
            return;
        }
        if (action === 'logout') {
            await secrets.delete(DEVIN_SESSION_KEY);
            void vscode.window.showInformationMessage(
                t('Signed out of Devin in GCMP.', '已清除 GCMP 中的 Devin 登录信息。')
            );
            return;
        }
        const previous = await secrets.get(DEVIN_SESSION_KEY);
        const getToken = await readCredential(secrets, action);
        if (!getToken || signal.aborted) {
            return;
        }
        await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: t('Checking Devin connection…', '正在验证 Devin 连接…'),
                cancellable: true
            },
            async (_, cancellation) => {
                const controller = new AbortController();
                const sub = cancellation.onCancellationRequested(() => controller.abort());
                const operation = AbortSignal.any([signal, controller.signal]);
                try {
                    const token = await getToken(operation);
                    const models = await queryDevinModels(token, operation);
                    if ((await secrets.get(DEVIN_SESSION_KEY)) !== previous || operation.aborted) {
                        return;
                    }
                    // 新凭据验证成功后才替换现有登录。验证旧凭据时不能覆盖并发的退出/换号操作。
                    if (action !== 'verify') {
                        await secrets.store(DEVIN_SESSION_KEY, token);
                    }
                    if (token !== (await secrets.get(DEVIN_SESSION_KEY)) || operation.aborted) {
                        return;
                    }
                    onVerified(token, models);
                    void vscode.window.showInformationMessage(
                        t(
                            'Connected to Devin. {0} models available.',
                            'Devin 连接成功，可用模型数为 {0}。',
                            models.length
                        )
                    );
                } catch (error) {
                    if (!operation.aborted) {
                        throw error;
                    }
                } finally {
                    sub.dispose();
                }
            }
        );
    } catch (error) {
        if (signal.aborted) {
            return;
        }
        void vscode.window.showErrorMessage(
            error instanceof DevinError ?
                error.message
            :   t(
                    'Could not connect to Devin. Check your credentials and network.',
                    '无法连接到 Devin，请检查凭据和网络。'
                )
        );
    }
}

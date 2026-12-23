/*---------------------------------------------------------------------------------------------
 *  火山方舟配额查询的 Access Key 凭据存储
 *  与推理用的 API Key 分开存放（独立的 SecretStorage 键），只用于 GetPersonalPlan / GetAFPUsage /
 *  QueryBalanceAcct 的 V4 签名请求，互不混用。
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { createHash } from 'node:crypto';
import { ApiKeyManager } from './apiKeyManager';

/** 火山方舟配额查询凭据（IAM Access Key 对） */
export interface VolcengineQuotaCredential {
    accessKeyId: string;
    secretAccessKey: string;
}

const ACCESS_KEY_ID_SECRET = 'volcengine.quota.accessKeyId';
const SECRET_ACCESS_KEY_SECRET = 'volcengine.quota.secretAccessKey';

export class VolcengineQuotaCredentialManager {
    private static context: vscode.ExtensionContext | undefined;
    private static readonly changeEmitter = new vscode.EventEmitter<void>();
    /** 本实例内凭据变更事件（跨实例的刷新走 ApiKeyManager 的 apiKeyChanged 广播） */
    static readonly onDidChange = VolcengineQuotaCredentialManager.changeEmitter.event;

    static initialize(context: vscode.ExtensionContext): void {
        this.context = context;
    }

    static async getCredential(): Promise<VolcengineQuotaCredential | undefined> {
        if (!this.context) {
            return undefined;
        }
        const [accessKeyId, secretAccessKey] = await Promise.all([
            this.context.secrets.get(ACCESS_KEY_ID_SECRET),
            this.context.secrets.get(SECRET_ACCESS_KEY_SECRET)
        ]);
        const ak = accessKeyId?.trim();
        const sk = secretAccessKey?.trim();
        if (!ak || !sk) {
            return undefined;
        }
        return { accessKeyId: ak, secretAccessKey: sk };
    }

    static async hasCredential(): Promise<boolean> {
        return (await this.getCredential()) !== undefined;
    }

    static async setCredential(accessKeyId: string, secretAccessKey: string): Promise<void> {
        if (!this.context) {
            throw new Error('VolcengineQuotaCredentialManager is not initialized.');
        }
        await this.context.secrets.store(ACCESS_KEY_ID_SECRET, accessKeyId.trim());
        await this.context.secrets.store(SECRET_ACCESS_KEY_SECRET, secretAccessKey.trim());
        this.notifyChanged();
    }

    static async clearCredential(): Promise<void> {
        if (!this.context) {
            return;
        }
        await this.context.secrets.delete(ACCESS_KEY_ID_SECRET);
        await this.context.secrets.delete(SECRET_ACCESS_KEY_SECRET);
        this.notifyChanged();
    }

    /** 凭据身份指纹（不泄露 Secret）：用于查询结果与请求余额快照的身份校验。 */
    static credentialIdentity(credential: VolcengineQuotaCredential): string {
        return createHash('sha256').update(credential.accessKeyId).digest('hex');
    }

    private static notifyChanged(): void {
        try {
            this.changeEmitter.fire();
        } catch {
            // ignore listener errors
        }
        // 复用 apiKeyChanged 通道：本实例状态栏与跨实例窗口都会重新检查凭据并刷新
        try {
            ApiKeyManager.notifyApiKeyConfigurationChanged('volcengine');
        } catch {
            // ignore
        }
    }
}

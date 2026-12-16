import * as vscode from 'vscode';
import { DEVIN_SESSION_KEY, devinSessionHash, normalizeDevinToken } from '../cli/auth/devinAuth';
import { DevinClient } from '../handlers/devin/connect';
import { decodeDevinQuota, type DevinQuota } from '../quota/devinQuota';
import { formatDateTimeSlash } from '../quota/format';
import { ConfigManager } from '../utils/config/configManager';
import { t } from '../utils/runtime/l10n';
import { BaseStatusBarItem } from './baseStatusBarItem';

export class DevinStatusBar extends BaseStatusBarItem<DevinQuota> {
    private account?: string;

    constructor() {
        super({
            id: 'gcmp.statusBar.devin',
            name: 'GCMP: Devin',
            alignment: vscode.StatusBarAlignment.Right,
            priority: 13,
            refreshCommand: 'gcmp.devin.refreshUsage',
            cacheKeyPrefix: 'devin',
            logPrefix: 'Devin',
            icon: '$(dashboard) Devin'
        });
    }

    protected override async onInitialized(): Promise<void> {
        const context = this.context;
        if (context) {
            context.subscriptions.push(
                context.secrets.onDidChange(event => {
                    if (event.key === DEVIN_SESSION_KEY) {
                        this.onApiKeyChangeDetected();
                        this.account = undefined;
                        if (this.statusBarItem) {
                            this.statusBarItem.text = this.config.icon;
                            this.statusBarItem.tooltip = undefined;
                            this.statusBarItem.backgroundColor = undefined;
                        }
                        void this.checkAndShowStatus().catch(() => this.statusBarItem?.hide());
                    }
                })
            );
        }
    }

    protected async shouldShowStatusBar(): Promise<boolean> {
        const generation = this.queryGeneration;
        const token = await this.context?.secrets.get(DEVIN_SESSION_KEY);
        if (generation !== this.queryGeneration) {
            return Boolean(this.account);
        }
        this.account = token && devinSessionHash(token);
        if (this.account && this.lastStatusData?.requestBalanceKeyHash === this.account) {
            this.updateStatusBarUI(this.lastStatusData.data);
        } else {
            this.lastStatusData = null;
        }
        return Boolean(this.account);
    }

    protected override updateStatusBarUI(data: DevinQuota): void {
        if (!this.account) {
            return;
        }
        if (this.lastStatusData?.requestBalanceKeyHash !== this.account) {
            this.lastStatusData = null;
            return;
        }
        super.updateStatusBarUI(data);
    }

    protected async performApiQuery() {
        const generation = this.queryGeneration;
        const token = await this.context?.secrets.get(DEVIN_SESSION_KEY);
        if (!token || generation !== this.queryGeneration) {
            return { success: false };
        }
        const fetch = ConfigManager.createProxyAwareFetch({ providerKey: 'devin', skipHar: true });
        const bytes = await new DevinClient(fetch).unary('GetUserStatus', normalizeDevinToken(token));
        return {
            success: true,
            data: decodeDevinQuota(bytes),
            requestBalanceKeyHash: devinSessionHash(token)
        };
    }

    protected getDisplayText(data: DevinQuota): string {
        const values = data.periods.map(period => `${period.remaining}%`);
        return [this.config.icon, values.join(' / ')].join(' ').trim();
    }

    protected generateTooltip(data: DevinQuota): string {
        const lines = [`Devin ${data.plan}`.trim()];
        for (const period of data.periods) {
            const label = period.label === 'daily' ? t('Daily', '每日') : t('Weekly', '每周');
            const reset =
                period.resetAt ? t(' · resets {0}', ' · {0} 重置', formatDateTimeSlash(new Date(period.resetAt))) : '';
            lines.push(t('{0} remaining {1}%', '{0}剩余 {1}%', label, period.remaining) + reset);
        }
        lines.push(t('Click to refresh', '点击刷新'));
        return lines.join('\n');
    }

    protected shouldHighlightWarning(data: DevinQuota): boolean {
        return data.periods.some(period => 100 - period.remaining >= this.HIGH_USAGE_THRESHOLD);
    }
}

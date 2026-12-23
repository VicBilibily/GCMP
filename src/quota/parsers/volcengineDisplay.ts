/*---------------------------------------------------------------------------------------------
 *  火山方舟配额/余额共享展示层（纯逻辑，无 vscode 依赖）
 *  Agent Plan 多窗口表、账户余额表、摘要与补充说明统一在此构建，
 *  供状态栏适配器、配置面板与用量记录（历史快照）共用。
 *---------------------------------------------------------------------------------------------*/

import type { QuotaTable } from '../types';
import type {
    VolcengineAccountBalance,
    VolcengineAfpUsage,
    VolcengineAfpWindow,
    VolcenginePersonalPlan
} from './volcengineUsage';

export type VolcengineTranslate = (english: string, chinese: string) => string;

export interface VolcengineUsageSnapshot {
    /** 个人版 Agent Plan 套餐信息（GetPersonalPlan）；未订阅时缺省 */
    plan?: VolcenginePersonalPlan;
    /** Agent Plan AFP 窗口用量（GetAFPUsage）；查询失败时缺省 */
    usage?: VolcengineAfpUsage;
    /** 费用中心账户余额（QueryBalanceAcct）；查询失败时缺省 */
    account?: VolcengineAccountBalance;
}

const EMPTY_CELL = '-';

export type VolcengineWindowKey = 'fiveHour' | 'weekly' | 'monthly';

export const VOLCENGINE_WINDOW_ORDER: ReadonlyArray<{
    key: VolcengineWindowKey;
    english: string;
    chinese: string;
}> = [
    { key: 'fiveHour', english: 'Every 5 Hours', chinese: '每 5 小时' },
    { key: 'weekly', english: 'Weekly quota', chinese: '每周限额' },
    { key: 'monthly', english: 'Monthly quota', chinese: '每月额度' }
];

export function getVolcengineWindowRemainingPercent(window: VolcengineAfpWindow): number | undefined {
    if (!Number.isFinite(window.quota) || window.quota <= 0) {
        return undefined;
    }
    const remaining = Math.min(Math.max(window.quota - window.used, 0), window.quota);
    return Math.min(100, Math.max(0, (remaining / window.quota) * 100));
}

export function getVolcengineWindowUsedPercent(window: VolcengineAfpWindow): number | undefined {
    const remaining = getVolcengineWindowRemainingPercent(window);
    return remaining === undefined ? undefined : 100 - remaining;
}

/** 各窗口已用百分比中的最大值（高亮告警判定用） */
export function computeVolcengineUsedPercent(usage: VolcengineAfpUsage): number | undefined {
    const values: number[] = [];
    for (const { key } of VOLCENGINE_WINDOW_ORDER) {
        const window = usage[key];
        const used = window ? getVolcengineWindowUsedPercent(window) : undefined;
        if (used !== undefined) {
            values.push(used);
        }
    }
    return values.length > 0 ? Math.max(...values) : undefined;
}

/** AFP 数值（千分位，最多 3 位小数） */
export function formatVolcengineAfp(value: number): string {
    if (!Number.isFinite(value)) {
        return EMPTY_CELL;
    }
    const rounded = Math.round(value * 1000) / 1000;
    const text = String(rounded);
    const [integer, fraction] = text.split('.');
    const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return fraction ? `${grouped}.${fraction}` : grouped;
}

export function formatVolcenginePercent(percent: number | undefined): string {
    if (percent === undefined || !Number.isFinite(percent)) {
        return EMPTY_CELL;
    }
    const rounded = Math.round(percent * 10) / 10;
    if (percent > 0 && rounded === 0) {
        return '<0.1%';
    }
    return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`;
}

function formatVolcengineCurrency(amount: number | undefined, currency: string | undefined): string {
    if (amount === undefined || !Number.isFinite(amount)) {
        return EMPTY_CELL;
    }
    return currency === 'USD' ? `$${amount.toFixed(2)}` : `\u00a5${amount.toFixed(2)}`;
}

/** ISO 时间字符串 → 本地时间 YYYY-MM-DD HH:mm；无法解析时原样返回 */
export function formatVolcengineDateTime(value: string | undefined): string {
    if (!value) {
        return EMPTY_CELL;
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
        return value;
    }
    const pad = (num: number) => String(num).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 状态栏、配置面板与用量记录共用的四列多窗口表。 */
export function buildVolcengineLimitsTable(
    usage: VolcengineAfpUsage,
    translate: VolcengineTranslate,
    formatResetTime: (date: Date) => string
): QuotaTable {
    const rows: string[][] = [];
    for (const { key, english, chinese } of VOLCENGINE_WINDOW_ORDER) {
        const window = usage[key];
        if (!window) {
            continue;
        }
        rows.push([
            translate(english, chinese),
            formatVolcengineAfp(window.quota),
            formatVolcengineAfp(Math.max(0, window.quota - window.used)),
            window.resetTime ? formatResetTime(new Date(window.resetTime)) : EMPTY_CELL
        ]);
    }
    return {
        columns: [
            translate('Window', '额度类型'),
            translate('Quota', '上限值'),
            translate('Remaining', '剩余量'),
            translate('Reset Time', '重置时间')
        ],
        rows
    };
}

/** 账户余额明细表（可用余额 / 现金余额 / 欠费 / 冻结）。 */
export function buildVolcengineBalanceTable(
    account: VolcengineAccountBalance,
    translate: VolcengineTranslate
): QuotaTable | undefined {
    if (account.availableBalance === undefined && account.cashBalance === undefined) {
        return undefined;
    }
    const currency = account.currency ?? 'CNY';
    return {
        columns: [
            translate('Available', '可用余额'),
            translate('Cash', '现金余额'),
            translate('Arrears', '欠费金额'),
            translate('Frozen', '冻结金额')
        ],
        rows: [
            [
                formatVolcengineCurrency(account.availableBalance, currency),
                formatVolcengineCurrency(account.cashBalance, currency),
                formatVolcengineCurrency(account.arrearsBalance, currency),
                formatVolcengineCurrency(account.freezeAmount, currency)
            ]
        ],
        align: ['right', 'right', 'right', 'right'],
        boldColumns: [0]
    };
}

/** 摘要：主窗口（每月）剩余百分比 + 5 小时短窗括号 + 账户可用余额。 */
export function buildVolcengineSummary(snapshot: VolcengineUsageSnapshot): string {
    const parts: string[] = [];
    const usage = snapshot.usage;
    if (usage) {
        const primary = usage.monthly ?? usage.weekly ?? usage.fiveHour;
        if (primary) {
            const primaryPercent = getVolcengineWindowRemainingPercent(primary);
            if (primaryPercent !== undefined) {
                let text = formatVolcenginePercent(primaryPercent);
                if (primary !== usage.fiveHour && usage.fiveHour) {
                    const fiveHourPercent = getVolcengineWindowRemainingPercent(usage.fiveHour);
                    if (fiveHourPercent !== undefined) {
                        text += ` (${formatVolcenginePercent(fiveHourPercent)})`;
                    }
                }
                parts.push(text);
            }
        }
    }
    const account = snapshot.account;
    if (account?.availableBalance !== undefined) {
        if (parts.length === 0 || account.availableBalance >= 0) {
            parts.push(formatVolcengineCurrency(account.availableBalance, account.currency));
        }
    }
    return parts.join(' ') || EMPTY_CELL;
}

/** 套餐状态、到期时间与自动续费补充说明。 */
export function buildVolcengineDetails(
    snapshot: VolcengineUsageSnapshot,
    translate: VolcengineTranslate
): string[] {
    const details: string[] = [];
    const plan = snapshot.plan;
    if (plan) {
        if (plan.planType) {
            details.push(`${translate('Plan tier', '套餐档位')}: ${plan.planType}`);
        }
        if (plan.status) {
            details.push(`${translate('Plan status', '套餐状态')}: ${plan.status}`);
        }
        if (plan.endTime) {
            details.push(
                `${translate('Subscription expires', '订阅到期')}: ${formatVolcengineDateTime(plan.endTime)}`
            );
        }
        if (plan.autoRenew !== undefined) {
            details.push(
                `${translate('Auto renew', '自动续费')}: ${plan.autoRenew ? translate('Yes', '是') : translate('No', '否')}`
            );
        }
    }
    return details;
}

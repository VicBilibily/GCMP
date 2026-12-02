/*---------------------------------------------------------------------------------------------
 *  StepFun 配额/余额共享展示层（纯逻辑，无 vscode 依赖）
 *  Step Plan 套餐表、账户余额表、摘要与补充说明统一在此构建，
 *  供状态栏适配器、配置面板查询与用量视图（历史快照）共用，避免多套文案漂移。
 *---------------------------------------------------------------------------------------------*/

import type { QuotaTable } from '../types';
import {
    buildStepFunUsageSummary,
    formatStepFunCredits,
    formatStepFunTimestamp,
    type StepFunCreditBucket,
    type StepFunPlanUsageData
} from './stepfunPlanUsage';
import { formatStepFunCurrency, type StepFunAccountBalance } from './stepfunAccount';

/** 中英文翻译函数（状态栏传入 l10n.t，webview 传入自身 t） */
export type StepFunTranslate = (english: string, chinese: string) => string;

/** Step Plan 套餐快照 + 平台账户余额（两者互相独立，任一成功即可展示） */
export interface StepFunUsageSnapshot {
    /** Step Plan 套餐用量；未订阅或无权限时缺省 */
    plan?: StepFunPlanUsageData;
    /** 平台账户余额；查询失败时缺省 */
    account?: StepFunAccountBalance;
}

/** 空单元格占位（与其它 provider 表格保持一致） */
const EMPTY_CELL = '-';

/** 额度来源类型显示名；未知类型原样展示 */
export function getStepFunBucketLabel(type: string, translate: StepFunTranslate): string {
    switch (type) {
        case 'subscription':
            return translate('Plan quota', '套餐额度');
        case 'topup':
        case 'top_up':
        case 'addon':
            return translate('Top-up pack', '加油包');
        default:
            return type;
    }
}

function getStepFunWindowEnd(bucket: StepFunCreditBucket, subscriptionExpiry?: number): Date | undefined {
    for (const timestamp of [
        bucket.resetsAtMs,
        bucket.expiresAtMs,
        bucket.type === 'subscription' ? subscriptionExpiry : undefined
    ]) {
        if (timestamp === undefined || timestamp <= 0) {
            continue;
        }
        const date = new Date(timestamp);
        if (Number.isFinite(date.getTime())) {
            return date;
        }
    }
    return undefined;
}

/** 状态栏、配置面板与用量记录共用的四列套餐表。 */
export function buildStepFunLimitsTable(
    plan: StepFunPlanUsageData,
    translate: StepFunTranslate,
    formatResetTime: (date: Date) => string
): QuotaTable {
    return {
        columns: [
            translate('Window', '额度类型'),
            translate('Quota', '上限值'),
            translate('Remaining', '剩余量'),
            translate('Reset Time', '重置时间')
        ],
        rows: plan.creditBuckets.map(bucket => {
            const windowEnd = getStepFunWindowEnd(bucket, plan.expiresAtMs);
            return [
                getStepFunBucketLabel(bucket.type, translate),
                formatStepFunCredits(bucket.total),
                formatStepFunCredits(bucket.remaining),
                windowEnd ? formatResetTime(windowEnd) : EMPTY_CELL
            ];
        })
    };
}

/**
 * 账户余额明细表（累计充值 / 赠送金额 / 可用余额，人民币）。
 * 与智谱余额表一致：仅在存在累计充值、赠送金额或欠费时展示，避免零余额套餐用户的 tooltip 冗余。
 */
export function buildStepFunBalanceTable(
    account: StepFunAccountBalance,
    translate: StepFunTranslate
): QuotaTable | undefined {
    const hasDetail =
        (account.totalCashBalance ?? 0) > 0 || (account.totalVoucherBalance ?? 0) > 0 || account.balance < 0;
    if (!hasDetail) {
        return undefined;
    }
    return {
        columns: [
            translate('Recharge', '累计充值'),
            translate('Granted', '赠送金额'),
            translate('Available', '可用余额')
        ],
        rows: [
            [
                formatStepFunCurrency(account.totalCashBalance ?? Number.NaN),
                formatStepFunCurrency(account.totalVoucherBalance ?? Number.NaN),
                formatStepFunCurrency(account.balance)
            ]
        ],
        align: ['right', 'right', 'right'],
        boldColumns: [2]
    };
}

/** 摘要：套餐剩余百分比与账户余额同时展示（如 "61.4% ¥5.00"）；有套餐摘要时隐藏负余额 */
export function buildStepFunSummary(snapshot: StepFunUsageSnapshot): string {
    const parts: string[] = [];
    if (snapshot.plan && snapshot.plan.creditBuckets.length > 0) {
        const usage = buildStepFunUsageSummary(snapshot.plan);
        if (usage !== EMPTY_CELL) {
            parts.push(usage);
        }
    }
    if (snapshot.account && (snapshot.account.balance >= 0 || parts.length === 0)) {
        parts.push(formatStepFunCurrency(snapshot.account.balance));
    }
    return parts.join(' ') || EMPTY_CELL;
}

/** 套餐状态、到期与调用受限的补充说明 */
export function buildStepFunDetails(
    snapshot: StepFunUsageSnapshot,
    translate: StepFunTranslate,
    options?: { includePlanName?: boolean; formatExpiry?: (timestamp: number) => string }
): string[] {
    const details: string[] = [];
    const plan = snapshot.plan;
    if (plan) {
        // 状态栏 tooltip 已在标题显示套餐名，配置面板与历史视图在此补充。
        if (options?.includePlanName && plan.planName) {
            details.push(`${translate('Plan', '套餐')}: ${plan.planName}`);
        }
        if (plan.planState && plan.planState !== 'known') {
            details.push(`${translate('Plan status', '套餐状态')}: ${plan.planState}`);
        }
        if (plan.creditBuckets.length === 0 && plan.expiresAtMs !== undefined) {
            const formatExpiry = options?.formatExpiry ?? formatStepFunTimestamp;
            details.push(`${translate('Subscription expires', '订阅到期')}: ${formatExpiry(plan.expiresAtMs)}`);
        }
        if (!plan.allowed) {
            details.push(
                `${translate('Calls are currently blocked', '当前不可发起调用')}${plan.reason ? `: ${plan.reason}` : ''}`
            );
        }
    }
    return details;
}

/*---------------------------------------------------------------------------------------------
 *  火山方舟 Agent Plan 套餐/用量/账户余额解析
 *  接口：GetAFPUsage（AFP 四窗口，绝对量）、GetPersonalPlan（档位/状态/到期）、
 *        QueryBalanceAcct（费用中心账户余额）
 *  所有字段只做结构校验与数值归一，缺省时间戳（毫秒）统一为 Unix 毫秒。
 *---------------------------------------------------------------------------------------------*/

/** 一个 AFP 额度窗口（5 小时 / 每周 / 每月） */
export interface VolcengineAfpWindow {
    /** 窗口总配额（AFP） */
    quota: number;
    /** 窗口已用量（AFP） */
    used: number;
    /** 窗口起始时间（Unix 毫秒） */
    subscribeTime?: number;
    /** 下一次额度重置时间（Unix 毫秒） */
    resetTime?: number;
}

export interface VolcengineAfpUsage {
    /** 套餐档位（接口返回为小写，如 medium） */
    planType?: string;
    fiveHour?: VolcengineAfpWindow;
    weekly?: VolcengineAfpWindow;
    monthly?: VolcengineAfpWindow;
}

export interface VolcenginePersonalPlan {
    planType?: string;
    status?: string;
    startTime?: string;
    endTime?: string;
    autoRenew?: boolean;
}

export interface VolcengineAccountBalance {
    accountId?: number;
    currency?: string;
    availableBalance?: number;
    cashBalance?: number;
    arrearsBalance?: number;
    creditLimit?: number;
    freezeAmount?: number;
}

export type VolcengineParseResult<T> = { kind: 'ok'; value: T } | { kind: 'invalid'; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseAmount(value: unknown): number | undefined {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : undefined;
    }
    if (typeof value === 'string' && value.trim()) {
        const parsed = Number(value.trim());
        return Number.isFinite(parsed) ? parsed : undefined;
    }
    return undefined;
}

function parseText(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function parseTimestamp(value: unknown): number | undefined {
    const parsed = parseAmount(value);
    return parsed === undefined || parsed <= 0 ? undefined : Math.trunc(parsed);
}

function parseAfpWindow(value: unknown, name: string): VolcengineAfpWindow | string {
    if (!isRecord(value)) {
        return `${name} must be an object`;
    }
    const quota = parseAmount(value.Quota);
    if (quota === undefined || quota < 0) {
        return `${name}.Quota must be a non-negative number`;
    }
    const used = parseAmount(value.Used);
    if (used === undefined || used < 0) {
        return `${name}.Used must be a non-negative number`;
    }
    const subscribeTime = parseTimestamp(value.SubscribeTime);
    const resetTime = parseTimestamp(value.ResetTime);
    return {
        quota,
        used,
        ...(subscribeTime !== undefined ? { subscribeTime } : {}),
        ...(resetTime !== undefined ? { resetTime } : {})
    };
}

/**
 * 解析 GetAFPUsage 的 Result。
 * 只解析并展示 5 小时 / 每周 / 每月三个窗口：AFPDaily 按官方控制台与 ark-cli 的口径不展示。
 */
export function parseVolcengineAfpUsage(payload: unknown): VolcengineParseResult<VolcengineAfpUsage> {
    if (!isRecord(payload)) {
        return { kind: 'invalid', error: 'payload must be an object' };
    }
    const fields = [
        ['AFPFiveHour', 'fiveHour'],
        ['AFPWeekly', 'weekly'],
        ['AFPMonthly', 'monthly']
    ] as const;

    const usage: VolcengineAfpUsage = {};
    for (const [rawKey, key] of fields) {
        if (payload[rawKey] === undefined || payload[rawKey] === null) {
            continue;
        }
        const window = parseAfpWindow(payload[rawKey], rawKey);
        if (typeof window === 'string') {
            return { kind: 'invalid', error: window };
        }
        usage[key] = window;
    }
    const planType = parseText(payload.PlanType);
    if (planType) {
        usage.planType = planType;
    }
    return { kind: 'ok', value: usage };
}

/** 解析 GetPersonalPlan 的 Result。Plan 传 AgentPlan 时返回个人版 Agent Plan 套餐信息。 */
export function parseVolcenginePersonalPlan(payload: unknown): VolcengineParseResult<VolcenginePersonalPlan> {
    if (!isRecord(payload)) {
        return { kind: 'invalid', error: 'payload must be an object' };
    }
    const plan: VolcenginePersonalPlan = {};
    const planType = parseText(payload.PlanType);
    if (planType) {
        plan.planType = planType;
    }
    const status = parseText(payload.Status);
    if (status) {
        plan.status = status;
    }
    const startTime = parseText(payload.StartTime);
    if (startTime) {
        plan.startTime = startTime;
    }
    const endTime = parseText(payload.EndTime);
    if (endTime) {
        plan.endTime = endTime;
    }
    if (typeof payload.AutoRenew === 'boolean') {
        plan.autoRenew = payload.AutoRenew;
    }
    return { kind: 'ok', value: plan };
}

/** 解析 QueryBalanceAcct 的 Result（金额字段均为字符串数字）。 */
export function parseVolcengineAccountBalance(payload: unknown): VolcengineParseResult<VolcengineAccountBalance> {
    if (!isRecord(payload)) {
        return { kind: 'invalid', error: 'payload must be an object' };
    }
    const availableBalance = parseAmount(payload.AvailableBalance);
    if (availableBalance === undefined) {
        return { kind: 'invalid', error: 'AvailableBalance must be a number' };
    }
    const accountId = parseAmount(payload.AccountID);
    const currency = parseText(payload.Currency);
    const cashBalance = parseAmount(payload.CashBalance);
    const arrearsBalance = parseAmount(payload.ArrearsBalance);
    const creditLimit = parseAmount(payload.CreditLimit);
    const freezeAmount = parseAmount(payload.FreezeAmount);
    return {
        kind: 'ok',
        value: {
            ...(accountId !== undefined ? { accountId: Math.trunc(accountId) } : {}),
            ...(currency ? { currency } : {}),
            availableBalance,
            ...(cashBalance !== undefined ? { cashBalance } : {}),
            ...(arrearsBalance !== undefined ? { arrearsBalance } : {}),
            ...(creditLimit !== undefined ? { creditLimit } : {}),
            ...(freezeAmount !== undefined ? { freezeAmount } : {})
        }
    };
}

/*---------------------------------------------------------------------------------------------
 *  StepFun Step Plan 套餐用量解析与纯格式化
 *  接口：GET https://api.stepfun.com/step_plan/v1/usage
 *  额度以 Credit 为单位（1 元 = 1,000,000 Credit），接口返回套餐额度快照。
 *---------------------------------------------------------------------------------------------*/

/** 套餐额度桶（订阅套餐、加油包等） */
export interface StepFunCreditBucket {
    /** 额度来源类型，套餐订阅为 subscription */
    type: string;
    /** 总额度（Credit） */
    total: number;
    /** 剩余额度（Credit） */
    remaining: number;
    /** 已用百分比（0-100） */
    usedPercent: number;
    /** 额度重置时间（Unix 毫秒） */
    resetsAtMs?: number;
    /** 额度桶到期时间（Unix 毫秒） */
    expiresAtMs?: number;
}

export interface StepFunPlanUsageData {
    /** 套餐名称，如 Token-Plus-月付-官方原价 */
    planName?: string;
    /** 套餐状态 */
    planState?: string;
    /** 套餐类型，Token Plan 为 token */
    planFamily?: string;
    /** 当前是否允许发起调用 */
    allowed: boolean;
    /** allowed 为 false 时的原因 */
    reason?: string;
    /** 额度桶列表 */
    creditBuckets: StepFunCreditBucket[];
    /** 订阅到期时间（Unix 毫秒） */
    expiresAtMs?: number;
    /** 用量观测时间（Unix 毫秒） */
    observedAtMs?: number;
}

export type StepFunUsageParseResult =
    | { kind: 'usage'; usage: StepFunPlanUsageData }
    | { kind: 'invalid'; error: string };

const CREDITS_PER_MILLION = 1_000_000;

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

function parseTimestamp(value: unknown): number | undefined {
    const parsed = parseAmount(value);
    return parsed === undefined || parsed <= 0 ? undefined : Math.trunc(parsed);
}

function parseText(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function parseCreditBucket(payload: unknown, index: number): StepFunCreditBucket | string {
    if (!isRecord(payload)) {
        return `quota.credit_buckets[${index}] must be an object`;
    }

    const type = parseText(payload.type);
    if (!type) {
        return `quota.credit_buckets[${index}].type must be a non-empty string`;
    }

    const total = parseAmount(payload.total);
    if (total === undefined || total < 0) {
        return `quota.credit_buckets[${index}].total must be a non-negative number`;
    }

    const rawRemaining = parseAmount(payload.remaining);
    if (rawRemaining === undefined) {
        return `quota.credit_buckets[${index}].remaining must be a number`;
    }
    const remaining = Math.max(0, rawRemaining);

    const providedPercent = parseAmount(payload.used_percent);
    const derivedPercent = total > 0 ? ((total - remaining) / total) * 100 : 0;
    const usedPercent = Math.min(
        100,
        Math.max(0, providedPercent !== undefined && providedPercent >= 0 ? providedPercent : derivedPercent)
    );

    const resetsAtMs = parseTimestamp(payload.resets_at_ms);
    const expiresAtMs = parseTimestamp(payload.expires_at_ms);

    return {
        type,
        total,
        remaining,
        usedPercent,
        ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
        ...(expiresAtMs !== undefined ? { expiresAtMs } : {})
    };
}

/** 解析套餐用量响应；结构不合法时返回 kind=invalid，不抛错 */
export function parseStepFunPlanUsage(payload: unknown): StepFunUsageParseResult {
    if (!isRecord(payload)) {
        return { kind: 'invalid', error: 'payload must be an object' };
    }

    const plan = isRecord(payload.plan) ? payload.plan : undefined;
    const subscription = plan && isRecord(plan.subscription) ? plan.subscription : undefined;
    const quota = isRecord(payload.quota) ? payload.quota : undefined;

    const rawBuckets = quota?.credit_buckets;
    if (rawBuckets !== undefined && !Array.isArray(rawBuckets)) {
        return { kind: 'invalid', error: 'quota.credit_buckets must be an array' };
    }

    const creditBuckets: StepFunCreditBucket[] = [];
    for (const [index, rawBucket] of (rawBuckets ?? []).entries()) {
        const bucket = parseCreditBucket(rawBucket, index);
        if (typeof bucket === 'string') {
            return { kind: 'invalid', error: bucket };
        }
        creditBuckets.push(bucket);
    }

    const planName = parseText(plan?.name);
    const planState = parseText(plan?.state);
    const planFamily = parseText(plan?.family);
    const reason = parseText(quota?.reason);
    const allowed = typeof quota?.allowed === 'boolean' ? quota.allowed : true;
    const expiresAtMs = parseTimestamp(subscription?.expires_at_ms);
    const observedAtMs = parseTimestamp(payload.observed_at_ms);

    return {
        kind: 'usage',
        usage: {
            ...(planName ? { planName } : {}),
            ...(planState ? { planState } : {}),
            ...(planFamily ? { planFamily } : {}),
            allowed,
            ...(reason ? { reason } : {}),
            creditBuckets,
            ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
            ...(observedAtMs !== undefined ? { observedAtMs } : {})
        }
    };
}

/** 汇总剩余额度百分比（各额度桶按 Credit 加权）；无有效总额度时返回 undefined */
export function computeStepFunRemainingPercent(data: {
    creditBuckets: ReadonlyArray<Pick<StepFunCreditBucket, 'total' | 'remaining'>>;
}): number | undefined {
    let total = 0;
    let remaining = 0;
    for (const bucket of data.creditBuckets) {
        if (!Number.isFinite(bucket.total) || bucket.total <= 0) {
            continue;
        }
        total += bucket.total;
        remaining += Math.min(Math.max(bucket.remaining, 0), bucket.total);
    }
    if (total <= 0) {
        return undefined;
    }
    return Math.min(100, Math.max(0, (remaining / total) * 100));
}

/** 已用百分比；用于高亮告警 */
export function computeStepFunUsedPercent(data: {
    creditBuckets: ReadonlyArray<Pick<StepFunCreditBucket, 'total' | 'remaining'>>;
}): number | undefined {
    const remainingPercent = computeStepFunRemainingPercent(data);
    return remainingPercent === undefined ? undefined : 100 - remainingPercent;
}

/** 状态栏摘要：剩余额度百分比 */
export function buildStepFunUsageSummary(data: {
    creditBuckets: ReadonlyArray<Pick<StepFunCreditBucket, 'total' | 'remaining'>>;
}): string {
    const remainingPercent = computeStepFunRemainingPercent(data);
    if (remainingPercent === undefined) {
        return '-';
    }
    const rounded = Math.round(remainingPercent * 10) / 10;
    if (remainingPercent > 0 && rounded === 0) {
        return '<0.1%';
    }
    return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`;
}

/** 以百万（M）Credit 为单位格式化，与官方套餐档位展示一致 */
export function formatStepFunCredits(credits: number): string {
    if (!Number.isFinite(credits)) {
        return '-';
    }
    const millions = credits / CREDITS_PER_MILLION;
    const absolute = Math.abs(millions);
    const decimals =
        absolute >= 100 ? 0
        : absolute >= 1 ? 1
        : 2;
    const formatted = millions.toFixed(decimals);
    return credits > 0 && Number(formatted) === 0 ? '<0.01M' : `${groupThousands(formatted)}M`;
}

function groupThousands(value: string): string {
    const [integer, fraction] = value.split('.');
    const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return fraction && Number(fraction) > 0 ? `${grouped}.${fraction}` : grouped;
}

/** 时间戳格式化为 YYYY/MM/DD HH:mm（本地时区），无法解析时返回 '-' */
export function formatStepFunTimestamp(timestampMs: number | undefined): string {
    if (timestampMs === undefined || !Number.isFinite(timestampMs)) {
        return '-';
    }
    const date = new Date(timestampMs);
    if (Number.isNaN(date.getTime())) {
        return '-';
    }
    const pad = (value: number) => String(value).padStart(2, '0');
    return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

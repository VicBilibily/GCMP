import type { QuotaTable } from '../types';

type Translate = (english: string, chinese: string) => string;

export interface ZhipuLimit {
    type: 'TIME_LIMIT' | 'TOKENS_LIMIT' | 'CREDIT_LIMIT';
    unit: number;
    percentage: number;
    usage?: number;
    remaining?: number;
    nextResetTime?: number;
}

export interface ZhipuAccountBalance {
    balance: number;
    rechargeAmount?: number;
    giveAmount?: number;
    totalSpendAmount?: number;
    availableBalance?: number;
}

export interface ZhipuBoosterOrder {
    /** 加油包商品名称，旧快照可能缺少。 */
    productName?: string;
    totalQuota?: number;
    remainingQuota?: number;
    expiresAtMs?: number;
    /** 兼容仅保存了格式化时间的历史快照。 */
    expireTime?: string;
}

export interface ZhipuUsageSnapshot {
    limits: ZhipuLimit[];
    boosterOrders?: ZhipuBoosterOrder[];
    /** 查询时全部未到期包的剩余额度，包含尚未开始扣减的包。 */
    boosterRemainingQuota?: number;
    account?: ZhipuAccountBalance;
}

export interface ZhipuLiveUsage extends ZhipuUsageSnapshot {
    /** 用于实时重算的逐包余额，不写入历史快照。 */
    boosterBalances?: Array<{ remainingQuota: number; expiresAtMs?: number }>;
}

type BoosterUsage = Pick<ZhipuLiveUsage, 'boosterOrders' | 'boosterRemainingQuota' | 'boosterBalances'>;
type FormatDate = (timestamp: number) => string;

export function getZhipuLiveBoosterOrders(
    orders: ZhipuBoosterOrder[] | undefined,
    now = Date.now()
): ZhipuBoosterOrder[] | undefined {
    return orders?.filter(order => isZhipuBoosterCurrent(order.expiresAtMs, now));
}

function isZhipuBoosterCurrent(expiresAtMs: number | undefined, now: number): boolean {
    return expiresAtMs === undefined || expiresAtMs > now;
}

export function getZhipuLiveBoosterUsage(data: BoosterUsage, now = Date.now()): BoosterUsage {
    const boosterOrders = getZhipuLiveBoosterOrders(data.boosterOrders, now);
    const boosterBalances = data.boosterBalances?.filter(order => isZhipuBoosterCurrent(order.expiresAtMs, now));
    let boosterRemainingQuota = data.boosterRemainingQuota;
    if (boosterBalances) {
        boosterRemainingQuota = undefined;
        for (const { remainingQuota } of boosterBalances) {
            const sum: number = (boosterRemainingQuota ?? 0) + remainingQuota;
            if (Number.isFinite(sum)) {
                boosterRemainingQuota = sum;
            }
        }
    }
    return { boosterOrders, boosterBalances, boosterRemainingQuota };
}

export function getZhipuBoosterExpiryTimes(data: ZhipuLiveUsage): number[] {
    const times = new Set<number>();
    for (const order of [...(data.boosterOrders ?? []), ...(data.boosterBalances ?? [])]) {
        if (order.expiresAtMs !== undefined) {
            times.add(order.expiresAtMs);
        }
    }
    return [...times];
}

function formatCredits(value: number): string {
    return value > 0 && value < 0.005 ?
            `<${(0.01).toLocaleString()}`
        :   value.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

/** 表格内剩余积分固定一位小数；极小正值避免显示成 0.0。 */
function formatCreditAmount(value: number): string {
    const options: Intl.NumberFormatOptions = { minimumFractionDigits: 1, maximumFractionDigits: 1 };
    const rounded = Number(value.toFixed(1));
    return rounded === 0 && value > 0 ?
            `<${(0.1).toLocaleString(undefined, options)}`
        :   rounded.toLocaleString(undefined, options);
}

/** 旧快照没有总额，只能按已保存的在用列表回退。 */
function getZhipuBoosterRemaining(data: ZhipuUsageSnapshot): number | undefined {
    if (data.boosterRemainingQuota !== undefined) {
        return data.boosterRemainingQuota;
    }
    let total: number | undefined;
    for (const order of data.boosterOrders ?? []) {
        if (order.remainingQuota !== undefined) {
            total = (total ?? 0) + order.remainingQuota;
        }
    }
    return total;
}

function remainingPercent(limit: ZhipuLimit): number {
    return Math.max(0, Math.min(100, 100 - (limit.percentage ?? 0)));
}

function formatPercent(remaining: number): string {
    const rounded = Number(remaining.toFixed(2));
    return remaining > 0 && rounded === 0 ? '<0.01%' : `${rounded}%`;
}

function buildPlanSummary(limits: ZhipuLimit[], compact: boolean, boosterCredits: string | undefined): string {
    const credits = limits.filter(limit => limit.type === 'CREDIT_LIMIT');
    const windows = credits.length > 0 ? credits : limits.filter(limit => limit.type === 'TOKENS_LIMIT');
    const weekly = windows.find(limit => limit.unit === 6);
    const hourly = windows.find(limit => limit.unit === 3);
    const primary = weekly ?? hourly ?? windows[0];
    if (!primary) {
        const mcp = limits.find(limit => limit.type === 'TIME_LIMIT');
        return mcp ? `MCP: ${mcp.remaining ?? '-'}` : '';
    }

    const primaryRemaining = remainingPercent(primary);
    if (compact && (weekly || hourly) && primaryRemaining === 0) {
        return boosterCredits ? `0% (${boosterCredits})` : '0%';
    }
    const primaryText = formatPercent(primaryRemaining);
    if (weekly && hourly) {
        const hourlyRemaining = remainingPercent(hourly);
        const short = compact && hourlyRemaining === 0 ? (boosterCredits ?? '0%') : formatPercent(hourlyRemaining);
        return `${primaryText} (${short})`;
    }
    return primaryText;
}

/** 状态栏采用紧凑摘要；面板和历史记录采用带积分单位的摘要。 */
export function buildZhipuSummary(data: ZhipuUsageSnapshot, translate: Translate, mode: 'status' | 'usage'): string {
    const { limits, account } = data;
    const balance = account?.balance;
    const hasBalance = balance !== undefined && Number.isFinite(balance);
    if (!limits.length) {
        return hasBalance ? `¥${balance.toFixed(2)}` : '-';
    }

    const boosterRemaining = getZhipuBoosterRemaining(data);
    const hasUsableBooster = (boosterRemaining ?? 0) > 0;
    const showBalance = hasBalance && balance >= 0.01;
    const balanceText = showBalance ? `¥${balance.toFixed(2)}` : '';
    const credits = boosterRemaining !== undefined ? formatCredits(boosterRemaining) : undefined;
    const availableCredits = hasUsableBooster ? credits : undefined;
    const compact = mode === 'status';
    const plan = buildPlanSummary(limits, compact, availableCredits);
    const boosterText = hasUsableBooster || (!plan && !balanceText) ? credits : undefined;
    const creditsText = boosterText !== undefined ? `${boosterText} ${translate('credits', '积分')}` : '';
    const usage = compact ? plan || boosterText || '' : [plan, creditsText].filter(Boolean).join(' ');
    return [usage, balanceText].filter(Boolean).join(' ') || '-';
}

export function buildZhipuDetails(data: ZhipuUsageSnapshot, translate: Translate): string[] {
    const details: string[] = [];
    if (!data.limits.length && !data.account) {
        details.push(translate('Account balance query failed', '账户余额查询失败'));
    }
    return details;
}

function formatDateCell(timestamp: number | undefined, formatDate: FormatDate): string | undefined {
    if (timestamp === undefined || !Number.isFinite(new Date(timestamp).getTime())) {
        return undefined;
    }
    return formatDate(timestamp);
}

export function buildZhipuLimitsTable(limits: ZhipuLimit[], translate: Translate, formatDate: FormatDate): QuotaTable {
    return {
        columns: [
            translate('Window', '限频类型'),
            translate('Quota', '上限值'),
            translate('Remaining', '剩余量'),
            translate('Reset Time', '重置时间')
        ],
        rows: limits.map(limit => [
            limit.type === 'TIME_LIMIT' ? translate('MCP Monthly', 'MCP每月')
            : limit.unit === 3 ? translate('Every 5 Hours', '每 5 小时')
            : limit.unit === 6 ? translate('Weekly quota', '每周限额')
            : translate('Quota', '限额'),
            limit.type === 'TIME_LIMIT' ? String(limit.usage ?? '-') : '-',
            limit.type === 'TIME_LIMIT' ? String(limit.remaining ?? '-') : formatPercent(remainingPercent(limit)),
            formatDateCell(limit.nextResetTime || undefined, formatDate) ?? '-'
        ])
    };
}

/** 每行一个使用中的加油包，不显示状态列。 */
export function buildZhipuBoosterOrdersTable(
    orders: ZhipuBoosterOrder[],
    translate: Translate,
    formatDate: FormatDate
): QuotaTable {
    return {
        columns: [
            '#',
            translate('Pack', '加油包名称'),
            translate('Available Credits', '可用积分'),
            translate('Expiry Time', '过期时间')
        ],
        rows: orders.map((order, index) => [
            String(index + 1),
            order.productName ?? translate('Booster pack', '加油包'),
            order.remainingQuota !== undefined ? formatCreditAmount(order.remainingQuota) : '-',
            formatDateCell(order.expiresAtMs, formatDate) ?? order.expireTime ?? '-'
        ]),
        align: ['center', 'left', 'right', 'center']
    };
}

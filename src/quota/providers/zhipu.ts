/*---------------------------------------------------------------------------------------------
 *  ZhipuAI (智谱) 配额查询与格式化
 *  订阅限额（quota/limit）+ 使用中的加油包列表（boosterPack/orders?tab=ACTIVE）+
 *  账户余额明细（query-customer-account-report）三源组合。
 *---------------------------------------------------------------------------------------------*/

import { VersionManager } from '../../utils/runtime/versionManager';
import { StatusLogger } from '../../utils/runtime/statusLogger';
import { t } from '../../utils/runtime/l10n';
import { formatCurrency, formatQuotaDateForSlot } from '../common';
import {
    buildZhipuBoosterOrdersTable as formatBoosterOrdersTable,
    buildZhipuDetails,
    buildZhipuLimitsTable as formatLimitsTable,
    buildZhipuSummary,
    getZhipuLiveBoosterUsage,
    type ZhipuAccountBalance,
    type ZhipuBoosterOrder,
    type ZhipuLimit,
    type ZhipuLiveUsage,
    type ZhipuUsageSnapshot
} from '../parsers/zhipuDisplay';
import { QuotaProviderBase } from './base';
import type { QuotaQueryResult, QuotaTable } from '../types';

type ZhipuBoosterUsage = Pick<ZhipuLiveUsage, 'boosterOrders' | 'boosterRemainingQuota' | 'boosterBalances'>;

export type { ZhipuAccountBalance, ZhipuBoosterOrder, ZhipuLimit, ZhipuUsageSnapshot } from '../parsers/zhipuDisplay';

/** 智谱 API 响应 */
interface ZhipuQuotaLimitResponse {
    code: number;
    msg: string;
    data?: { limits?: unknown[] };
    success: boolean;
}

/** 智谱账户报告响应（余额明细展示） */
interface ZhipuAccountReportResponse {
    code: number;
    msg: string;
    data: {
        balance?: number;
        rechargeAmount?: number;
        giveAmount?: number;
        totalSpendAmount?: number;
        availableBalance?: number;
    };
    success: boolean;
}

/** ACTIVE 订单中，仅 inUse 为 true 的订单正在使用。 */
interface ZhipuBoosterOrdersResponse {
    code: number;
    msg: string;
    data?: Array<{
        inUse?: boolean | null;
        usedQuota?: number | string | null;
        totalQuota?: number | string | null;
        expireTime?: number | string | null;
    }> | null;
    success: boolean;
}

function toFiniteNumber(value: unknown): number | undefined {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : undefined;
    }
    if (typeof value === 'string' && value.trim()) {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : undefined;
    }
    return undefined;
}

function parseZhipuBoosterExpiry(value: unknown): number | undefined {
    const timestamp = toFiniteNumber(value);
    // 保持旧逻辑：无时区的日期字符串按扩展宿主的本地时间解析。
    const expiresAtMs =
        timestamp !== undefined ? new Date(timestamp < 1e12 ? timestamp * 1000 : timestamp).getTime()
        : typeof value === 'string' && value.trim() ? Date.parse(value.trim())
        : NaN;
    return Number.isFinite(expiresAtMs) ? expiresAtMs : undefined;
}

const formatZhipuDate = (timestamp: number) => formatQuotaDateForSlot('zhipu', new Date(timestamp));

/** 配置面板摘要。 */
export function buildZhipuUsageSummary(data: ZhipuUsageSnapshot): string {
    return buildZhipuSummary(data, t, 'usage');
}

/** 状态栏摘要。 */
export function buildZhipuStatusSummary(data: ZhipuLiveUsage): string {
    return buildZhipuSummary({ ...data, ...getZhipuLiveBoosterUsage(data) }, t, 'status');
}

/** 账户余额明细表（存在充值/赠送金额或欠费时显示：横向标题 + 下一行明细，人民币；否则 undefined） */
export function buildZhipuBalanceTable(account: ZhipuAccountBalance): QuotaTable | undefined {
    if (!((account.rechargeAmount ?? 0) > 0) && !((account.giveAmount ?? 0) > 0) && !(account.balance < 0)) {
        return undefined;
    }
    const cny = (value: number | undefined) => formatCurrency('CNY', value ?? Number.NaN);
    return {
        columns: [
            t('Recharge', '累计充值'),
            t('Granted', '赠送金额'),
            t('Spends', '消费金额'),
            t('Available', '可用余额')
        ],
        rows: [
            [
                cny(account.rechargeAmount),
                cny(account.giveAmount),
                cny(account.totalSpendAmount),
                cny(account.availableBalance ?? account.balance)
            ]
        ],
        align: ['right', 'right', 'right', 'right']
    };
}

/** 使用中的加油包列表。 */
export function buildZhipuBoosterOrdersTable(orders: ZhipuBoosterOrder[]): QuotaTable {
    return formatBoosterOrdersTable(orders, t, formatZhipuDate);
}

/** 订阅限额表；对齐和加粗由调用方指定。 */
export function buildZhipuLimitsTable(limits: ZhipuLimit[]): QuotaTable {
    return formatLimitsTable(limits, t, formatZhipuDate);
}

/** bigmodel / api.z.ai 双站点请求构建（Authorization 直传 API Key） */
function buildZhipuRequest(apiKey: string, site: string | undefined, path: string): { url: string; init: RequestInit } {
    const baseUrl = site === 'api.z.ai' ? 'https://api.z.ai' : 'https://bigmodel.cn';
    return {
        url: `${baseUrl}${path}`,
        init: {
            method: 'GET',
            headers: {
                Authorization: apiKey,
                'Content-Type': 'application/json',
                'User-Agent': VersionManager.getUserAgent('Zhipu')
            }
        }
    };
}

function parseZhipuLimit(value: unknown): ZhipuLimit | undefined {
    if (value === null || typeof value !== 'object') {
        return undefined;
    }
    const {
        type,
        unit: rawUnit,
        percentage: rawPercentage,
        usage,
        remaining: rawRemaining,
        nextResetTime
    } = value as Record<string, unknown>;
    if (type !== 'TIME_LIMIT' && type !== 'TOKENS_LIMIT' && type !== 'CREDIT_LIMIT') {
        return undefined;
    }
    const unit = toFiniteNumber(rawUnit);
    const percentage = toFiniteNumber(rawPercentage);
    const remaining = toFiniteNumber(rawRemaining);
    if (unit === undefined || (percentage === undefined && (type !== 'TIME_LIMIT' || remaining === undefined))) {
        return undefined;
    }
    return {
        type,
        unit,
        percentage: percentage ?? 0,
        usage: toFiniteNumber(usage),
        remaining,
        nextResetTime: toFiniteNumber(nextResetTime)
    };
}

class ZhipuQuotaProvider extends QuotaProviderBase<ZhipuLimit[]> {
    protected readonly providerKey = 'zhipu';

    protected buildRequest(apiKey: string, site: string | undefined): { url: string; init: RequestInit } {
        return buildZhipuRequest(apiKey, site, '/api/monitor/usage/quota/limit');
    }

    protected parseAndValidate(payload: unknown, response: Response): ZhipuLimit[] {
        const parsedResponse = payload as ZhipuQuotaLimitResponse | null;

        if (!response.ok || parsedResponse?.success !== true || parsedResponse.code !== 200) {
            throw new Error(parsedResponse?.msg || `HTTP ${response.status}`);
        }

        const rawLimits: unknown = parsedResponse.data?.limits;
        if (Array.isArray(rawLimits)) {
            const limits = rawLimits.map(parseZhipuLimit).filter(limit => limit !== undefined);
            if (rawLimits.length === 0 || limits.length > 0) {
                return limits;
            }
        }
        throw new Error(t('Invalid quota limits response.', '限额查询响应格式错误'));
    }

    protected format(limits: ZhipuLimit[], lastUpdated: string): QuotaQueryResult {
        return formatZhipuUsage({ limits }, lastUpdated);
    }
}

class ZhipuBalanceProvider extends QuotaProviderBase<ZhipuAccountBalance> {
    protected readonly providerKey = 'zhipu';

    protected buildRequest(apiKey: string, site: string | undefined): { url: string; init: RequestInit } {
        return buildZhipuRequest(apiKey, site, '/api/biz/account/query-customer-account-report');
    }

    protected parseAndValidate(payload: unknown, response: Response): ZhipuAccountBalance {
        const parsedResponse = payload as ZhipuAccountReportResponse;

        if (!response.ok || !parsedResponse.success || parsedResponse.code !== 200) {
            throw new Error(parsedResponse.msg || `HTTP ${response.status}`);
        }

        // 报告中部分金额字段可能为 null（如 frozenBalance 的科学计数法 0、todaySpendAmount）
        const balance = toFiniteNumber(parsedResponse.data?.balance);
        if (balance === undefined) {
            throw new Error(t('No balance data was returned.', '未获取到余额数据'));
        }

        return {
            balance,
            rechargeAmount: toFiniteNumber(parsedResponse.data?.rechargeAmount),
            giveAmount: toFiniteNumber(parsedResponse.data?.giveAmount),
            totalSpendAmount: toFiniteNumber(parsedResponse.data?.totalSpendAmount),
            availableBalance: toFiniteNumber(parsedResponse.data?.availableBalance)
        };
    }

    protected format(account: ZhipuAccountBalance, lastUpdated: string): QuotaQueryResult {
        return formatZhipuUsage({ limits: [], account }, lastUpdated);
    }
}

class ZhipuBoosterOrdersProvider extends QuotaProviderBase<ZhipuBoosterUsage> {
    protected readonly providerKey = 'zhipu';

    protected buildRequest(apiKey: string, site: string | undefined): { url: string; init: RequestInit } {
        return buildZhipuRequest(apiKey, site, '/api/biz/boosterPack/orders?tab=ACTIVE');
    }

    protected parseAndValidate(payload: unknown, response: Response): ZhipuBoosterUsage {
        const parsedResponse = payload as ZhipuBoosterOrdersResponse | null;

        if (!response.ok || parsedResponse?.success !== true || parsedResponse.code !== 200) {
            throw new Error(parsedResponse?.msg || `HTTP ${response.status}`);
        }
        if (parsedResponse.data === null) {
            return { boosterOrders: [] };
        }
        if (!Array.isArray(parsedResponse.data)) {
            throw new Error(t('Invalid booster pack orders response.', '加油包订单响应格式错误'));
        }

        const boosterOrders: ZhipuBoosterOrder[] = [];
        const boosterBalances: NonNullable<ZhipuBoosterUsage['boosterBalances']> = [];
        for (const raw of parsedResponse.data) {
            const usedQuota = toFiniteNumber(raw?.usedQuota);
            const totalQuota = toFiniteNumber(raw?.totalQuota);
            const quota = totalQuota !== undefined && totalQuota >= 0 ? totalQuota : undefined;
            const remainingQuota =
                usedQuota !== undefined && usedQuota >= 0 && quota !== undefined ?
                    Math.max(0, quota - usedQuota)
                :   undefined;
            const expiresAtMs = parseZhipuBoosterExpiry(raw?.expireTime);
            if (remainingQuota !== undefined) {
                boosterBalances.push({ remainingQuota, expiresAtMs });
            }
            if (raw?.inUse === true && (quota !== undefined || expiresAtMs !== undefined)) {
                boosterOrders.push({ totalQuota: quota, remainingQuota, expiresAtMs });
            }
        }
        if (parsedResponse.data.length && !boosterOrders.length && !boosterBalances.length) {
            throw new Error(t('Invalid booster pack orders response.', '加油包订单响应格式错误'));
        }
        return { boosterOrders, boosterBalances };
    }

    protected format(usage: ZhipuBoosterUsage, lastUpdated: string): QuotaQueryResult {
        return formatZhipuUsage({ limits: [], ...usage }, lastUpdated);
    }
}

// ============= 格式化 =============

/** 面板格式化：订阅限额表在前，随后追加加油包与账户余额明细 */
export function formatZhipuUsage(data: ZhipuUsageSnapshot, lastUpdated: string): QuotaQueryResult {
    const tables: QuotaTable[] = [];
    if (data.limits.length > 0) {
        tables.push(buildZhipuLimitsTable(data.limits));
    }
    if (data.boosterOrders?.length) {
        tables.push(buildZhipuBoosterOrdersTable(data.boosterOrders));
    }
    const balanceTable = data.account ? buildZhipuBalanceTable(data.account) : undefined;
    if (balanceTable) {
        tables.push(balanceTable);
    }

    const showsBoosterUsage =
        data.planQueryFailed === true &&
        ((data.boosterRemainingQuota ?? 0) > 0 ||
            (!data.account && ((data.boosterOrders?.length ?? 0) > 0 || data.boosterRemainingQuota !== undefined)));
    const details = buildZhipuDetails(data, t);
    return {
        metricType: data.limits.length > 0 || showsBoosterUsage ? 'usage' : 'balance',
        summary: buildZhipuUsageSummary(data),
        tables,
        ...(details.length ? { details } : {}),
        lastUpdated
    };
}

// ============= 查询出口 =============

const BOOSTER_ORDERS_DEADLINE_MS = 3_000;
const zhipuProvider = new ZhipuQuotaProvider();
const zhipuBalanceProvider = new ZhipuBalanceProvider();
const zhipuBoosterOrdersProvider = new ZhipuBoosterOrdersProvider();

/** 三源并行查询；配额请求失败时仅使用已查到的账户或加油包数据。 */
export async function fetchZhipuUsage(apiKey: string, site: string | undefined): Promise<ZhipuLiveUsage> {
    const [limitsResult, accountResult, boosterOrdersResult] = await Promise.allSettled([
        zhipuProvider.fetch(apiKey, site),
        zhipuBalanceProvider.fetch(apiKey, site),
        site === 'api.z.ai' ?
            Promise.resolve({ boosterOrders: [] })
        :   zhipuBoosterOrdersProvider.fetch(apiKey, site, BOOSTER_ORDERS_DEADLINE_MS)
    ]);
    if (limitsResult.status === 'rejected') {
        StatusLogger.debug(`[Zhipu] Plan quota query failed: ${String(limitsResult.reason)}`);
    }
    if (accountResult.status === 'rejected') {
        StatusLogger.debug(`[Zhipu] Balance query failed: ${String(accountResult.reason)}`);
    }
    if (boosterOrdersResult.status === 'rejected') {
        StatusLogger.debug(`[Zhipu] Booster pack orders query failed: ${String(boosterOrdersResult.reason)}`);
    }
    const limits = limitsResult.status === 'fulfilled' ? limitsResult.value : [];
    const account = accountResult.status === 'fulfilled' ? accountResult.value : undefined;
    const booster =
        boosterOrdersResult.status === 'fulfilled' ? getZhipuLiveBoosterUsage(boosterOrdersResult.value) : {};
    const hasBoosterUsage = (booster.boosterOrders?.length ?? 0) > 0 || booster.boosterRemainingQuota !== undefined;
    if (limitsResult.status === 'rejected' && !account && !hasBoosterUsage) {
        throw limitsResult.reason;
    }
    return {
        limits,
        ...booster,
        account,
        ...(limitsResult.status === 'rejected' ? { planQueryFailed: true } : {}),
        ...(boosterOrdersResult.status === 'rejected' ? { boosterQueryFailed: true } : {})
    };
}

export const queryZhipuQuota = async (
    apiKey: string,
    site: string | undefined,
    lastUpdated: string
): Promise<QuotaQueryResult> => formatZhipuUsage(await fetchZhipuUsage(apiKey, site), lastUpdated);

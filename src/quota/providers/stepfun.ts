/*---------------------------------------------------------------------------------------------
 *  StepFun Step Plan 套餐用量与平台账户余额查询
 *  接口：GET https://api.stepfun.com/step_plan/v1/usage（套餐额度快照）
 *        GET https://api.stepfun.com/v1/accounts（账户信息与可用余额）
 *  解析与纯格式化见 ../parsers/stepfunPlanUsage、../parsers/stepfunAccount；
 *  表格/摘要/说明文案统一由 ../parsers/stepfunDisplay 构建（与状态栏、历史快照共用）。
 *---------------------------------------------------------------------------------------------*/

import { VersionManager } from '../../utils/runtime/versionManager';
import { StatusLogger } from '../../utils/runtime/statusLogger';
import { t } from '../../utils/runtime/l10n';
import { formatQuotaDate } from '../format';
import {
    computeStepFunRemainingPercent,
    parseStepFunPlanUsage,
    type StepFunPlanUsageData
} from '../parsers/stepfunPlanUsage';
import { parseStepFunAccount, type StepFunAccountBalance } from '../parsers/stepfunAccount';
import {
    buildStepFunBalanceTable,
    buildStepFunDetails,
    buildStepFunLimitsTable,
    buildStepFunSummary,
    type StepFunUsageSnapshot
} from '../parsers/stepfunDisplay';
import { QuotaProviderBase } from './base';
import type { QuotaQueryResult, QuotaTable } from '../types';

const STEPFUN_PLAN_USAGE_URL = 'https://api.stepfun.com/step_plan/v1/usage';
const STEPFUN_ACCOUNT_URL = 'https://api.stepfun.com/v1/accounts';

export type { StepFunUsageSnapshot } from '../parsers/stepfunDisplay';

function extractErrorMessage(responseText: string): string | undefined {
    try {
        const payload = JSON.parse(responseText) as { error?: { message?: unknown } | string };
        if (typeof payload.error === 'string') {
            return payload.error;
        }
        if (payload.error && typeof payload.error.message === 'string' && payload.error.message.trim()) {
            return payload.error.message;
        }
    } catch {
        // ignore malformed error payload
    }
    return undefined;
}

class StepFunQuotaProvider extends QuotaProviderBase<StepFunPlanUsageData> {
    protected readonly providerKey = 'stepfun';

    protected buildRequest(apiKey: string): { url: string; init: RequestInit } {
        return {
            url: STEPFUN_PLAN_USAGE_URL,
            init: {
                method: 'GET',
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    Accept: 'application/json',
                    'User-Agent': VersionManager.getUserAgent('StepFun')
                }
            }
        };
    }

    protected override createInvalidJsonError(): Error {
        return new Error(t('Step Plan usage response is not valid JSON.', 'Step Plan 用量响应不是有效 JSON'));
    }

    protected parseAndValidate(payload: unknown, response: Response, responseText: string): StepFunPlanUsageData {
        if (!response.ok) {
            if (response.status === 401 || response.status === 403) {
                throw new Error(
                    t(
                        'Step Plan quota query failed: the API key is invalid or the account has no active Step Plan subscription.',
                        'Step Plan 用量查询失败：API Key 无效或当前账户未订阅 Step Plan 套餐'
                    )
                );
            }
            throw new Error(
                extractErrorMessage(responseText) ||
                    t(
                        'Step Plan quota query failed with HTTP {0}.',
                        'Step Plan 用量查询失败，HTTP {0}',
                        response.status
                    )
            );
        }

        const parsed = parseStepFunPlanUsage(payload);
        if (parsed.kind === 'invalid') {
            throw new Error(t('Invalid Step Plan usage response: {0}', 'Step Plan 用量响应无效: {0}', parsed.error));
        }
        if (parsed.usage.creditBuckets.length === 0 && parsed.usage.allowed) {
            throw new Error(
                t(
                    'No Step Plan quota data was returned. Check that the API key belongs to an active Step Plan subscription.',
                    '未获取到 Step Plan 套餐额度数据，请确认 API Key 属于已订阅的 Step Plan 套餐'
                )
            );
        }

        return parsed.usage;
    }

    protected format(data: StepFunPlanUsageData, lastUpdated: string): QuotaQueryResult {
        return formatStepFunUsage({ plan: data }, lastUpdated);
    }
}

class StepFunAccountProvider extends QuotaProviderBase<StepFunAccountBalance> {
    protected readonly providerKey = 'stepfun';

    protected buildRequest(apiKey: string): { url: string; init: RequestInit } {
        return {
            url: STEPFUN_ACCOUNT_URL,
            init: {
                method: 'GET',
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    Accept: 'application/json',
                    'User-Agent': VersionManager.getUserAgent('StepFun')
                }
            }
        };
    }

    protected override createInvalidJsonError(): Error {
        return new Error(t('StepFun account response is not valid JSON.', 'StepFun 账户响应不是有效 JSON'));
    }

    protected parseAndValidate(payload: unknown, response: Response, responseText: string): StepFunAccountBalance {
        if (!response.ok) {
            if (response.status === 401 || response.status === 403) {
                throw new Error(
                    t(
                        'StepFun account query failed: the API key is invalid or lacks account access.',
                        'StepFun 账户查询失败：API Key 无效或无权访问账户信息'
                    )
                );
            }
            throw new Error(
                extractErrorMessage(responseText) ||
                    t('StepFun account query failed with HTTP {0}.', 'StepFun 账户查询失败，HTTP {0}', response.status)
            );
        }

        const parsed = parseStepFunAccount(payload);
        if (parsed.kind === 'invalid') {
            throw new Error(t('Invalid StepFun account response: {0}', 'StepFun 账户响应无效: {0}', parsed.error));
        }
        return parsed.account;
    }

    protected format(account: StepFunAccountBalance, lastUpdated: string): QuotaQueryResult {
        return formatStepFunUsage({ account }, lastUpdated);
    }
}

/** 面板格式化：套餐额度表在前，余额明细表按需追加（与智谱用量+余额组合一致） */
export function formatStepFunUsage(snapshot: StepFunUsageSnapshot, lastUpdated: string): QuotaQueryResult {
    const tables: QuotaTable[] = [];
    if (snapshot.plan && snapshot.plan.creditBuckets.length > 0) {
        tables.push(buildStepFunLimitsTable(snapshot.plan, t, formatQuotaDate));
    }
    const balanceTable = snapshot.account ? buildStepFunBalanceTable(snapshot.account, t) : undefined;
    if (balanceTable) {
        tables.push(balanceTable);
    }

    return {
        metricType:
            snapshot.plan && (!snapshot.account || computeStepFunRemainingPercent(snapshot.plan) !== undefined) ?
                'usage'
            :   'balance',
        summary: buildStepFunSummary(snapshot),
        tables,
        details: buildStepFunDetails(snapshot, t, { includePlanName: true }),
        lastUpdated
    };
}

const stepfunProvider = new StepFunQuotaProvider();
const stepfunAccountProvider = new StepFunAccountProvider();

export const fetchStepFunPlanUsage = (apiKey: string): Promise<StepFunPlanUsageData> => stepfunProvider.fetch(apiKey);

export const fetchStepFunAccountBalance = (apiKey: string): Promise<StepFunAccountBalance> =>
    stepfunAccountProvider.fetch(apiKey);

/**
 * 并行查询套餐用量和账户余额；一路失败或超时不影响另一路的成功结果，全部失败时抛套餐查询错误。
 */
export async function fetchStepFunUsage(apiKey: string): Promise<StepFunUsageSnapshot> {
    const [planResult, accountResult] = await Promise.allSettled([
        stepfunProvider.fetch(apiKey),
        stepfunAccountProvider.fetch(apiKey)
    ]);
    if (planResult.status === 'rejected') {
        StatusLogger.debug(`[StepFun] Step Plan usage query failed: ${String(planResult.reason)}`);
    }
    if (accountResult.status === 'rejected') {
        StatusLogger.debug(`[StepFun] Account balance query failed: ${String(accountResult.reason)}`);
    }
    const account = accountResult.status === 'fulfilled' ? accountResult.value : undefined;
    if (planResult.status === 'fulfilled') {
        return { plan: planResult.value, ...(account ? { account } : {}) };
    }
    if (account) {
        return { account };
    }
    throw planResult.reason;
}

export const queryStepFunQuota = async (apiKey: string, lastUpdated: string): Promise<QuotaQueryResult> =>
    formatStepFunUsage(await fetchStepFunUsage(apiKey), lastUpdated);

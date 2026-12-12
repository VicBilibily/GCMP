/*---------------------------------------------------------------------------------------------
 *  StepFun Step Plan 套餐用量与平台账户余额状态栏适配器
 *---------------------------------------------------------------------------------------------*/

import { t, type QuotaStatusAdapter, type QuotaTable } from './types';
import { formatLocaleDateTime, formatQuotaDate } from '../format';
import { fetchStepFunUsage } from '../providers/stepfun';
import { computeStepFunUsedPercent } from '../parsers/stepfunPlanUsage';
import {
    buildStepFunBalanceTable,
    buildStepFunDetails,
    buildStepFunLimitsTable,
    buildStepFunSummary,
    type StepFunUsageSnapshot
} from '../parsers/stepfunDisplay';

export interface StepFunStatusData extends StepFunUsageSnapshot {
    lastUpdated: string;
}

export const stepfunStatusAdapter: QuotaStatusAdapter<StepFunStatusData> = {
    async query(apiKey) {
        const snapshot = await fetchStepFunUsage(apiKey);
        return { ...snapshot, lastUpdated: formatLocaleDateTime(new Date()) };
    },
    requestStatus: data => ({ provider: 'stepfun', data }),
    summary: data => buildStepFunSummary(data),
    balance: data =>
        data.plan && computeStepFunUsedPercent(data.plan) !== undefined ? undefined : data.account?.balance,
    requestBalance: data =>
        data.account ?
            [
                {
                    id: 'stepfun',
                    balance: data.account.balance,
                    currency: 'CNY',
                    ...(data.account.totalCashBalance !== undefined ? { paid: data.account.totalCashBalance } : {}),
                    ...(data.account.totalVoucherBalance !== undefined ?
                        { granted: data.account.totalVoucherBalance }
                    :   {})
                }
            ]
        :   [],
    tables: data => {
        const tables: QuotaTable[] = [];
        if (data.plan && data.plan.creditBuckets.length > 0) {
            tables.push({
                ...buildStepFunLimitsTable(data.plan, t, formatQuotaDate),
                align: ['center', 'right', 'right', 'center'],
                boldColumns: [0]
            });
        }
        const balanceTable = data.account ? buildStepFunBalanceTable(data.account, t) : undefined;
        if (balanceTable) {
            tables.push(balanceTable);
        }
        return tables;
    },
    details: data => buildStepFunDetails(data, t),
    highlightWarning: (data, threshold) => {
        const usedPercent = data.plan ? computeStepFunUsedPercent(data.plan) : undefined;
        return usedPercent !== undefined && usedPercent >= threshold;
    },
    refreshHints: data => {
        if (!data.plan) {
            return [];
        }
        return [
            ...data.plan.creditBuckets.flatMap(bucket => [bucket.resetsAtMs, bucket.expiresAtMs]),
            data.plan.expiresAtMs
        ].filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0);
    }
};

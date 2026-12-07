/*---------------------------------------------------------------------------------------------
 *  智谱状态栏适配器
 *--------------------------------------------------------------------------------------------*/

import type { QuotaStatusAdapter, QuotaTable } from './types';
import { t } from '../../utils/runtime/l10n';
import { resolveQuotaSite } from '../common';
import {
    buildZhipuDetails,
    getZhipuBoosterExpiryTimes,
    getZhipuLiveBoosterOrders,
    type ZhipuLiveUsage
} from '../parsers/zhipuDisplay';
import {
    buildZhipuBalanceTable,
    buildZhipuBoosterOrdersTable,
    buildZhipuLimitsTable,
    buildZhipuStatusSummary,
    fetchZhipuUsage
} from '../providers/zhipu';

/** 智谱状态数据；nextResetTime 兼容此前的缓存。 */
export interface ZhipuStatusData extends ZhipuLiveUsage {
    nextResetTime?: number;
}

export const zhipuStatusAdapter: QuotaStatusAdapter<ZhipuStatusData> = {
    query(apiKey, context) {
        const site = resolveQuotaSite('zhipu', context?.site) === 'api.z.ai' ? 'api.z.ai' : undefined;
        return fetchZhipuUsage(apiKey, site);
    },
    summary: data => buildZhipuStatusSummary(data),
    details: data => buildZhipuDetails(data, t),
    balance: data => (data.limits.length === 0 && !data.planQueryFailed ? data.account?.balance : undefined),
    requestStatus: data => ({ provider: 'zhipu', data }),
    requestBalance: data =>
        data.account ?
            [
                {
                    id: 'zhipu',
                    balance: data.account.availableBalance ?? data.account.balance,
                    currency: 'CNY',
                    paid: data.account.rechargeAmount,
                    granted: data.account.giveAmount
                }
            ]
        :   [],
    tables: data => {
        const tables: QuotaTable[] = [];
        if (data.limits.length > 0) {
            // tooltip 专属展示元数据：对齐与首列加粗（面板侧不带）
            tables.push({
                ...buildZhipuLimitsTable(data.limits),
                align: ['center', 'right', 'right', 'center'],
                boldColumns: [0]
            });
        }
        const boosterOrders = getZhipuLiveBoosterOrders(data.boosterOrders);
        if (boosterOrders?.length) {
            tables.push(buildZhipuBoosterOrdersTable(boosterOrders));
        }
        const balanceTable = data.account ? buildZhipuBalanceTable(data.account) : undefined;
        if (balanceTable) {
            tables.push(balanceTable);
        }
        return tables;
    },
    highlightWarning: (data, threshold) => {
        const percentages = data.limits
            .map(limit => limit.percentage)
            .filter((value): value is number => Number.isFinite(value));
        return percentages.length > 0 && Math.max(...percentages) >= threshold;
    },
    refreshHints: data => [
        ...new Set([
            ...data.limits.flatMap(limit => (limit.nextResetTime ? [limit.nextResetTime] : [])),
            ...(data.nextResetTime ? [data.nextResetTime] : []),
            ...getZhipuBoosterExpiryTimes(data)
        ])
    ],
    redrawHints: getZhipuBoosterExpiryTimes
};

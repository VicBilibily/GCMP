/*---------------------------------------------------------------------------------------------
 *  Volcengine 火山方舟 Agent Plan 套餐用量与账户余额状态栏适配器
 *---------------------------------------------------------------------------------------------*/

import { t, type QuotaStatusAdapter, type QuotaTable } from './types';
import { formatLocaleDateTime, formatQuotaDate } from '../format';
import { fetchVolcengineUsage } from '../providers/volcengine';
import { VolcengineQuotaCredentialManager } from '../../utils/config/volcengineQuotaCredential';
import {
    buildVolcengineBalanceTable,
    buildVolcengineDetails,
    buildVolcengineLimitsTable,
    buildVolcengineSummary,
    computeVolcengineUsedPercent,
    VOLCENGINE_WINDOW_ORDER,
    type VolcengineUsageSnapshot
} from '../parsers/volcengineDisplay';

export interface VolcengineStatusData extends VolcengineUsageSnapshot {
    lastUpdated: string;
}

function hasVolcengineWindows(data: VolcengineUsageSnapshot): boolean {
    return !!data.usage && VOLCENGINE_WINDOW_ORDER.some(({ key }) => data.usage?.[key] !== undefined);
}

export const volcengineStatusAdapter: QuotaStatusAdapter<VolcengineStatusData> = {
    async query() {
        const credential = await VolcengineQuotaCredentialManager.getCredential();
        if (!credential) {
            throw new Error(
                t('Volcengine quota Access Key is not configured.', '未配置火山方舟配额的 Access Key')
            );
        }
        const snapshot = await fetchVolcengineUsage(credential);
        return { ...snapshot, lastUpdated: formatLocaleDateTime(new Date()) };
    },
    summary: data => buildVolcengineSummary(data),
    tables: data => {
        const tables: QuotaTable[] = [];
        if (data.usage && hasVolcengineWindows(data)) {
            tables.push({
                ...buildVolcengineLimitsTable(data.usage, t, formatQuotaDate),
                align: ['center', 'right', 'right', 'center'],
                boldColumns: [0]
            });
        }
        const balanceTable = data.account ? buildVolcengineBalanceTable(data.account, t) : undefined;
        if (balanceTable) {
            tables.push(balanceTable);
        }
        return tables;
    },
    details: data => buildVolcengineDetails(data, t),
    highlightWarning: (data, threshold) => {
        const usedPercent = data.usage ? computeVolcengineUsedPercent(data.usage) : undefined;
        return usedPercent !== undefined && usedPercent >= threshold;
    },
    balance: data => (hasVolcengineWindows(data) ? undefined : data.account?.availableBalance),
    requestBalance: data =>
        data.account ?
            [
                {
                    id: 'volcengine',
                    balance: data.account.availableBalance ?? 0,
                    currency: data.account.currency ?? 'CNY',
                    ...(data.account.cashBalance !== undefined ? { paid: data.account.cashBalance } : {})
                }
            ]
        :   [],
    requestStatus: data => ({ provider: 'volcengine', data }),
    refreshHints: data => {
        if (!data.usage) {
            return [];
        }
        return VOLCENGINE_WINDOW_ORDER.flatMap(({ key }) => {
            const resetTime = data.usage?.[key]?.resetTime;
            return resetTime !== undefined && Number.isFinite(resetTime) && resetTime > 0 ? [resetTime] : [];
        });
    }
};

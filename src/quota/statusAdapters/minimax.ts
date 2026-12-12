/*---------------------------------------------------------------------------------------------
 *  MiniMax 状态栏适配器
 *--------------------------------------------------------------------------------------------*/

import { t, type QuotaStatusAdapter } from './types';
import { formatQuotaDateForSlot } from '../format';
import { resolveQuotaSite } from '../common';
import {
    formatMiniMaxQuotaRemaining,
    formatMiniMaxQuotaSummary,
    formatMiniMaxQuotaWindowLabel
} from '../parsers/minimaxDisplay';
import { fetchMiniMaxLimits, type MiniMaxLimit } from '../providers/minimax';

export interface MiniMaxStatusData {
    limits: MiniMaxLimit[];
}

export const minimaxStatusAdapter: QuotaStatusAdapter<MiniMaxStatusData> = {
    async query(apiKey, context) {
        const site = resolveQuotaSite('minimax-token', context?.site) === 'minimax.io' ? 'minimax.io' : undefined;
        const data = { limits: await fetchMiniMaxLimits(apiKey, site) };
        return data;
    },
    requestStatus: data => ({ provider: 'minimax-token', data }),
    summary: data => formatMiniMaxQuotaSummary(data.limits),
    tables: data => [
        {
            columns: [t('Window', '限频类型'), t('Remain', '剩余'), t('Reset Time', '重置时间')],
            rows: data.limits.map(item => [
                formatMiniMaxQuotaWindowLabel(item, t),
                formatMiniMaxQuotaRemaining(item.remaining),
                item.resetTime ? formatQuotaDateForSlot('minimax-token', new Date(item.resetTime)) : '-'
            ]),
            align: ['left', 'right', 'center'],
            boldColumns: [0]
        }
    ],
    highlightWarning: (data, threshold) =>
        data.limits.some(limit => {
            const remaining = limit.baseRemaining ?? limit.remaining;
            return remaining !== undefined && 100 - remaining >= threshold;
        }),
    refreshHints: (data, cachedAt) =>
        data.limits.map(l => ((l.remainMs ?? 0) > 0 ? cachedAt + (l.remainMs as number) : 0)).filter(v => v > 0)
};

/*---------------------------------------------------------------------------------------------
 *  MiniMax 订阅配额查询与格式化
 *---------------------------------------------------------------------------------------------*/

import { VersionManager } from '../../utils/runtime/versionManager';
import { t } from '../../utils/runtime/l10n';
import { formatQuotaDateForSlot } from '../format';
import {
    formatMiniMaxQuotaRemaining,
    formatMiniMaxQuotaSummary,
    formatMiniMaxQuotaWindowLabel,
    type MiniMaxQuotaWindow
} from '../parsers/minimaxDisplay';
import { QuotaProviderBase } from './base';
import type { QuotaQueryResult } from '../types';

export { formatMiniMaxQuotaSummary } from '../parsers/minimaxDisplay';

export interface MiniMaxLimit extends MiniMaxQuotaWindow {
    label: string;
    /** 加成前的剩余比例，仅在与显示值不同时保留。 */
    baseRemaining?: number;
    remainMs?: number;
    resetTime?: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ?
            (value as Record<string, unknown>)
        :   undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function readQuotaWindow(
    row: Record<string, unknown>,
    modelName: string | undefined,
    limitType: MiniMaxLimit['limitType']
): MiniMaxLimit | undefined {
    const weekly = limitType === 'weekly';
    const prefix = weekly ? 'current_weekly' : 'current_interval';
    const status = row[`${prefix}_status`];
    const percent = nonNegativeNumber(row[`${prefix}_remaining_percent`]);
    const total = nonNegativeNumber(row[`${prefix}_total_count`]);
    const active =
        status === 1 ||
        status === 2 ||
        ((status === undefined || status === null) && ((total ?? 0) > 0 || percent !== undefined));
    if (!active) {
        return undefined;
    }

    // 旧接口在无百分比时将 usage_count 用作剩余次数；新接口以明确返回的百分比为准。
    const count = nonNegativeNumber(row[`${prefix}_usage_count`]);
    const countPermille = total && count !== undefined && count <= total ? (count / total) * 1000 : undefined;
    const baseRemaining =
        status === 2 ? 0 : (percent ?? (countPermille === undefined ? undefined : Math.round(countPermille) / 10));
    const boost = weekly ? (nonNegativeNumber(row.weekly_boost_permille) ?? 1000) / 1000 : 1;
    const remaining =
        boost === 1 || status === 2 ? baseRemaining
        : percent !== undefined ? nonNegativeNumber(Math.round(percent * boost * 10) / 10)
        : countPermille !== undefined ? nonNegativeNumber(Math.round(countPermille * boost) / 10)
        : undefined;
    return {
        label: formatMiniMaxQuotaWindowLabel({ limitType, modelName }, t),
        limitType,
        modelName,
        remaining,
        ...(baseRemaining !== remaining ? { baseRemaining } : {}),
        remainMs: nonNegativeNumber(row[weekly ? 'weekly_remains_time' : 'remains_time']),
        resetTime: nonNegativeNumber(row[weekly ? 'weekly_end_time' : 'end_time'])
    };
}

class MiniMaxQuotaProvider extends QuotaProviderBase<MiniMaxLimit[]> {
    protected readonly providerKey = 'minimax-token';

    protected buildRequest(apiKey: string, site: string | undefined): { url: string; init: RequestInit } {
        let requestUrl = 'https://www.minimaxi.com/v1/token_plan/remains';
        if (site === 'minimax.io') {
            requestUrl = requestUrl.replace('.minimaxi.com', '.minimax.io');
        }

        return {
            url: requestUrl,
            init: {
                method: 'GET',
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    'Content-Type': 'application/json',
                    'User-Agent': VersionManager.getUserAgent('MiniMax')
                }
            }
        };
    }

    protected parseAndValidate(payload: unknown, response: Response): MiniMaxLimit[] {
        const parsed = asRecord(payload);
        const base = asRecord(parsed?.base_resp);
        const message = typeof base?.status_msg === 'string' ? base.status_msg : undefined;
        if (!response.ok) {
            throw new Error(message || `HTTP ${response.status}`);
        }
        if (parsed?.base_resp !== undefined && base?.status_code !== 0) {
            throw new Error(message || t('Unknown business error', '未知业务错误'));
        }

        const rows: readonly unknown[] = Array.isArray(parsed?.model_remains) ? parsed.model_remains : [];
        const models = rows.flatMap(value => {
            const row = asRecord(value);
            const name = row?.model_name;
            if (!row || typeof name !== 'string' || !/^(?:general|MiniMax-M(?:\*|\d[\w.-]*))$/i.test(name)) {
                return [];
            }
            return [{ row, modelName: name.toLowerCase() === 'general' ? undefined : name }];
        });
        const limits = models.flatMap(({ row, modelName }) =>
            (['5h', 'weekly'] as const)
                .map(limitType => readQuotaWindow(row, modelName, limitType))
                .filter(limit => limit !== undefined)
        );
        // 没有有限窗口时，明确的不限额状态仍是有效结果。
        const unlimitedOnly =
            limits.length === 0 &&
            models.some(({ row }) => row.current_interval_status === 3 || row.current_weekly_status === 3);
        if (!unlimitedOnly && !limits.some(limit => limit.remaining !== undefined)) {
            throw new Error(t('No model remaining quota data was returned.', '未获取到模型剩余额度数据'));
        }
        return limits;
    }

    protected format(limits: MiniMaxLimit[], lastUpdated: string): QuotaQueryResult {
        return {
            metricType: 'usage',
            summary: formatMiniMaxQuotaSummary(limits),
            tables: [
                {
                    columns: [t('Window', '限频类型'), t('Remain', '剩余'), t('Reset Time', '重置时间')],
                    rows: limits.map(item => [
                        item.label,
                        formatMiniMaxQuotaRemaining(item.remaining),
                        item.resetTime ? formatQuotaDateForSlot('minimax-token', new Date(item.resetTime)) : '-'
                    ])
                }
            ],
            lastUpdated
        };
    }
}

const minimaxProvider = new MiniMaxQuotaProvider();

export const fetchMiniMaxLimits = (apiKey: string, site: string | undefined): Promise<MiniMaxLimit[]> =>
    minimaxProvider.fetch(apiKey, site);

export const queryMiniMaxQuota = (
    apiKey: string,
    site: string | undefined,
    lastUpdated: string
): Promise<QuotaQueryResult> => minimaxProvider.query(apiKey, site, lastUpdated);

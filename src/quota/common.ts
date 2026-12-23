/*---------------------------------------------------------------------------------------------
 *  Provider 配额查询共享层 - 通用工具
 *  槽位能力判定；日期/货币/倒计时等纯格式化见 ./format。
 *---------------------------------------------------------------------------------------------*/

import { BalanceQueryManager } from './compatible/balanceQueryManager';
import { getSiteOwnerProvider, readCurrentSite } from '../utils/config/configSetCommands';
import type { QuotaMetricDisplayType, QuotaQueryResult } from './types';

// 纯格式化工具（状态栏与面板共用）
export * from './format';

/** 支持配额/余额查询的内置槽位 */
const SUPPORTED_QUOTA_SLOTS = new Set([
    'zhipu',
    'minimax-token',
    'moonshot',
    'kimi',
    'deepseek',
    'clinepass',
    'opencode',
    'commandcode',
    'stepfun',
    'volcengine',
    'volcengine-agent'
]);

// ============= 槽位能力判定 =============

export function isQuotaSupportedSlot(slot: string): boolean {
    return (
        SUPPORTED_QUOTA_SLOTS.has(slot) ||
        BalanceQueryManager.hasHandler(slot) ||
        BalanceQueryManager.hasCustomUsageEntries(slot)
    );
}

export function getQuotaMetricType(slot: string): QuotaQueryResult['metricType'] {
    if (
        slot === 'moonshot' ||
        slot === 'deepseek' ||
        BalanceQueryManager.hasHandler(slot) ||
        BalanceQueryManager.hasCustomUsageEntries(slot)
    ) {
        return 'balance';
    }
    return 'usage';
}

/** 面板初始展示类型：双指标槽位在查询前标记为 both，成功后再由结果收敛 */
export function getQuotaMetricDisplayType(slot: string): QuotaMetricDisplayType {
    return slot === 'stepfun' || slot === 'volcengine' || slot === 'volcengine-agent' ?
            'both'
        :   getQuotaMetricType(slot);
}

export function resolveQuotaSite(slot: string, site: string | undefined): string | undefined {
    const siteProvider = getSiteOwnerProvider(slot);
    return site ?? (siteProvider ? readCurrentSite(siteProvider) : undefined);
}

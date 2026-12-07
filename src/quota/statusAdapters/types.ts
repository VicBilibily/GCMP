/*---------------------------------------------------------------------------------------------
 *  状态栏展示适配器（纯逻辑，无 UI 依赖）
 *  为通用 ProviderQuotaStatusBar 提供 query / summary / tables / 高亮 / 刷新提示。
 *  tables 逐字还原各状态栏重构前的 tooltip 表格（对齐/加粗元数据与重构前一致），
 *  与面板使用的 provider.format 表格是两套独立文案，禁止互相替换。
 *---------------------------------------------------------------------------------------------*/

import { t } from '../../utils/runtime/l10n';
import type { QuotaTable } from '../types';
import type { RequestBalanceLog, RequestStatusData } from '../../usages/fileLogger/types';

/** 状态查询上下文：多 key 模式按配置项查询时携带该配置的站点 */
export interface QuotaQueryContext {
    site?: string;
}

/** 状态栏适配器：数据查询与展示决策，UI 渲染在 status 层通用类 */
export interface QuotaStatusAdapter<TRaw> {
    /** 查询状态数据（站点等上下文在此读取；多 key 模式传入配置项站点） */
    query(apiKey: string, context?: QuotaQueryContext): Promise<TRaw>;
    /** 状态栏摘要文本（不含图标） */
    summary(data: TRaw): string;
    /** tooltip 表格（对齐/加粗元数据与重构前一致） */
    tables(data: TRaw): QuotaTable[];
    /** tooltip 补充行（markdown 原样输出） */
    details?(data: TRaw): string[];
    /** 高亮警告判定（缺省不高亮） */
    highlightWarning?(data: TRaw, threshold: number): boolean;
    /** 当前可用余额；提供时由状态栏按 provider 的金额阈值判定红黄背景 */
    balance?(data: TRaw): number | undefined;
    /** 账户余额映射；仅由成功的状态栏查询快照写入 usage 日志缓存 */
    requestBalance?(data: TRaw): RequestBalanceLog['entries'];
    requestStatus?(data: TRaw): RequestStatusData;
    /** 缓存查询早于某个重置或到期点且当前已越过时，允许定时刷新。 */
    refreshHints?(data: TRaw, cachedAt: number): number[];
    /** 这些时间点会改变已缓存数据的展示；越过时只重绘，不额外发起查询。 */
    redrawHints?(data: TRaw): number[];
}

export { t };
export type { QuotaTable };

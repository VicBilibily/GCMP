/*---------------------------------------------------------------------------------------------
 *  Config Set Manager - 用量/余额渲染
 *  renderUsageTables / renderConfigUsage / renderCliUsage / 合并状态工具
 *--------------------------------------------------------------------------------------------*/

import type { QuotaMetricDisplayType } from '../../../quota/types';
import type {
    ConfigUsageTable,
    ConfigUsageState,
    SlotState,
    ConfigSetRow,
    CliProviderOption,
    CliUsageState
} from '../types';
import { el, t, state, postToVSCode, clearMessage } from './state';

// ============= 表格单元格样式 =============

export function getUsageTableCellClass(table: ConfigUsageTable, columnIndex: number): string {
    const isResetTime = table.columns[columnIndex] === t('Reset Time', '重置时间');
    const alignment =
        table.align?.[columnIndex] ??
        (isResetTime ? 'center'
        : columnIndex === 0 ? 'left'
        : 'right');
    const isBold = table.boldColumns?.includes(columnIndex) ?? (!isResetTime && columnIndex === 0);
    const classes: string[] = [];
    if (isBold) {
        classes.push('csm-slot-usage-table-cell-label');
    }
    if (alignment === 'center') {
        classes.push('csm-slot-usage-table-cell-center');
    } else if (alignment === 'right') {
        classes.push('csm-slot-usage-table-cell-value');
    }
    return classes.join(' ');
}

// ============= 表格渲染 =============

export function renderUsageTables(tables: ConfigUsageTable[]): HTMLElement {
    const tablesWrap = el('div', 'csm-slot-usage-tables');
    for (const tableState of tables) {
        const section = el('div', 'csm-slot-usage-table-section');
        if (tableState.title) {
            section.appendChild(el('div', 'csm-slot-usage-table-title', tableState.title));
        }

        const table = el('table', 'csm-slot-usage-table') as HTMLTableElement;
        const thead = document.createElement('thead');
        const headRow = document.createElement('tr');
        tableState.columns.forEach((column, columnIndex) => {
            const th = document.createElement('th');
            th.className = getUsageTableCellClass(tableState, columnIndex);
            th.textContent = column;
            headRow.appendChild(th);
        });
        thead.appendChild(headRow);
        table.appendChild(thead);

        const tbody = document.createElement('tbody');
        for (const rowValues of tableState.rows) {
            const tr = document.createElement('tr');
            rowValues.forEach((value, columnIndex) => {
                const td = document.createElement('td');
                td.className = getUsageTableCellClass(tableState, columnIndex);
                td.textContent = value;
                tr.appendChild(td);
            });
            tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        section.appendChild(table);
        if (tableState.details?.length) {
            const details = el('div', 'csm-slot-usage-table-details');
            for (const detail of tableState.details) {
                details.appendChild(el('div', 'csm-slot-usage-table-detail', detail));
            }
            section.appendChild(details);
        }
        tablesWrap.appendChild(section);
    }
    return tablesWrap;
}

// ============= 用量状态合并工具 =============

function shouldPreserveUsageDisplay(next: ConfigUsageState): boolean {
    return (
        (next.loading || next.queued === true) &&
        next.summary === undefined &&
        next.tables === undefined &&
        next.usageEntries === undefined &&
        next.details === undefined &&
        next.error === undefined &&
        next.lastUpdated === undefined
    );
}

export function mergeConfigUsageState(
    previous: ConfigUsageState | undefined,
    next: ConfigUsageState
): ConfigUsageState {
    if (!previous) {
        return next;
    }

    const metricType = next.metricType ?? previous.metricType;
    if (!shouldPreserveUsageDisplay(next)) {
        return { ...next, metricType };
    }

    return {
        ...next,
        metricType,
        summary: previous.summary,
        tables: previous.tables,
        usageEntries: previous.usageEntries,
        details: previous.details,
        error: previous.error,
        lastUpdated: previous.lastUpdated
    };
}

/**
 * CLI 余量状态合并：刷新期间仅下发 { loading: true } 时，保留之前的展示数据。
 * 与 mergeConfigUsageState 同思路：next 只声明了 loading 而缺数据字段时，
 * 用 previous 的数据填充，避免刷新时已有数据闪掉。
 */
export function mergeCliUsageState(previous: CliUsageState | undefined, next: CliUsageState): CliUsageState {
    if (!previous || !next.loading) {
        return next;
    }
    const onlyLoading =
        next.summary === undefined &&
        next.table === undefined &&
        next.planType === undefined &&
        next.email === undefined &&
        next.error === undefined &&
        next.lastUpdated === undefined;
    if (!onlyLoading) {
        return next;
    }
    return {
        ...next,
        summary: previous.summary,
        table: previous.table,
        planType: previous.planType,
        email: previous.email,
        lastUpdated: previous.lastUpdated
    };
}

// ============= Slot 用量卡片 =============

function getConfigUsageSummary(usage: ConfigUsageState, metricType: QuotaMetricDisplayType): string {
    if (usage.summary !== undefined) {
        return usage.summary;
    }
    if (usage.loading) {
        return (
            metricType === 'balance' ? t('Loading balance data...', '正在加载余额数据...')
            : metricType === 'both' ? t('Loading usage and balance data...', '正在加载用量与余额数据...')
            : t('Loading remaining data...', '正在加载剩余额度数据...')
        );
    }
    if (usage.queued) {
        return t('Waiting to refresh in order...', '正在等待依次刷新...');
    }
    if (usage.error !== undefined) {
        const metric =
            metricType === 'balance' ? t('balance', '余额')
            : metricType === 'both' ? t('usage/balance', '用量/余额')
            : t('remaining quota', '剩余额度');
        return t('Unable to load {0} data', '暂时无法加载{0}数据', metric);
    }
    return (
        metricType === 'balance' ? t('No balance data available', '暂无余额数据')
        : metricType === 'both' ? t('No usage or balance data available', '暂无用量或余额数据')
        : t('No remaining data available', '暂无剩余额度数据')
    );
}

export function renderConfigUsage(slotState: SlotState, row: ConfigSetRow, usageState: ConfigUsageState): HTMLElement {
    const metricType = usageState.metricType ?? slotState.usageMetricType ?? 'usage';
    const metricLabel =
        metricType === 'balance' ? t('Balance', '账号余额')
        : metricType === 'both' ? t('Usage / Balance', '用量 / 余额')
        : t('Remaining', '剩余');
    const summary = getConfigUsageSummary(usageState, metricType);
    const panel = el(
        'div',
        `csm-slot-usage csm-config-card-usage${slotState.slot === 'stepfun' ? ' csm-stepfun-usage' : ''}`
    );
    const head = el('div', 'csm-slot-usage-head');
    const titleWrap = el('div', 'csm-slot-usage-titlewrap');
    titleWrap.appendChild(el('div', 'csm-slot-usage-title', metricLabel));
    titleWrap.appendChild(el('div', 'csm-slot-usage-summary', summary));
    head.appendChild(titleWrap);

    const actions = el('div', 'csm-slot-usage-actions');
    if (usageState.loading) {
        actions.appendChild(el('span', 'csm-slot-usage-loading', t('Refreshing...', '刷新中...')));
    } else if (usageState.queued) {
        actions.appendChild(el('span', 'csm-slot-usage-loading', t('Queued...', '排队中...')));
    }
    const refreshBtn = el('button', 'csm-btn csm-btn-sm', t('Refresh', '刷新'));
    refreshBtn.disabled = state.busy || usageState.loading;
    refreshBtn.addEventListener('click', () => {
        clearMessage();
        postToVSCode({ command: 'refreshConfigUsage', slot: slotState.slot, id: row.id });
    });
    actions.appendChild(refreshBtn);
    head.appendChild(actions);
    panel.appendChild(head);

    if (usageState.tables && usageState.tables.length > 0) {
        panel.appendChild(renderUsageTables(usageState.tables));
    }

    if (usageState.usageEntries && usageState.usageEntries.length > 0) {
        const entriesWrap = el('div', 'csm-slot-usage-entries');
        const singleEntry = usageState.usageEntries.length === 1 && !usageState.usageEntries[0].label;
        for (const entry of usageState.usageEntries) {
            const item = singleEntry ? entriesWrap : el('div', 'csm-slot-usage-entry');
            if (!singleEntry) {
                const entryHead = el('div', 'csm-slot-usage-entry-head');
                if (entry.label) {
                    entryHead.appendChild(el('div', 'csm-slot-usage-entry-label', entry.label));
                }
                entryHead.appendChild(el('div', 'csm-slot-usage-entry-summary', entry.summary));
                item.appendChild(entryHead);
            }

            if (entry.tables && entry.tables.length > 0 && (!singleEntry || !usageState.tables?.length)) {
                item.appendChild(renderUsageTables(entry.tables));
            }

            if (!singleEntry) {
                entriesWrap.appendChild(item);
            }
        }
        panel.appendChild(entriesWrap);
    }

    if (usageState.details?.length) {
        const details = el('div', 'csm-slot-usage-details');
        for (const detail of usageState.details) {
            details.appendChild(el('div', 'csm-slot-usage-detail', detail));
        }
        panel.appendChild(details);
    }

    if (usageState.error) {
        panel.appendChild(el('div', 'csm-slot-usage-error', usageState.error));
    }

    if (usageState.lastUpdated) {
        panel.appendChild(
            el('div', 'csm-slot-usage-meta', t('Last updated: {0}', '最后更新：{0}', usageState.lastUpdated))
        );
    }

    return panel;
}

// ============= CLI 余量区块 =============

export function renderCliUsage(cli: CliProviderOption): HTMLElement {
    const usage = cli.usage!;
    const panel = el('div', 'csm-slot-usage csm-config-card-usage');

    const head = el('div', 'csm-slot-usage-head');
    const titleWrap = el('div', 'csm-slot-usage-titlewrap');
    titleWrap.appendChild(el('div', 'csm-slot-usage-title', t('Usage Quota', '用量额度')));
    if (usage.summary) {
        titleWrap.appendChild(el('div', 'csm-slot-usage-summary', usage.summary));
    }
    head.appendChild(titleWrap);

    const actions = el('div', 'csm-slot-usage-actions');
    if (usage.loading) {
        actions.appendChild(el('span', 'csm-slot-usage-loading', t('Refreshing...', '刷新中...')));
    }
    const refreshBtn = el('button', 'csm-btn csm-btn-sm', t('Refresh', '刷新'));
    refreshBtn.disabled = state.busy || usage.loading;
    refreshBtn.addEventListener('click', () => {
        clearMessage();
        postToVSCode({ command: 'refreshCliUsage', provider: cli.provider });
    });
    actions.appendChild(refreshBtn);
    head.appendChild(actions);
    panel.appendChild(head);

    if (usage.table) {
        panel.appendChild(renderUsageTables([usage.table]));
    }

    if (usage.error) {
        panel.appendChild(el('div', 'csm-slot-usage-error', usage.error));
    }

    if (usage.lastUpdated) {
        panel.appendChild(el('div', 'csm-slot-usage-meta', t('Last updated: {0}', '最后更新：{0}', usage.lastUpdated)));
    }

    return panel;
}

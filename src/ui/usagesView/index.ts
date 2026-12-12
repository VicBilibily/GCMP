/*---------------------------------------------------------------------------------------------
 *  Token Usages View
 *  Token 用量详细视图
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { TokenUsagesManager } from '../../usages/usagesManager';
import { StatusLogger } from '../../utils/runtime/statusLogger';
import { t } from '../../utils/runtime/l10n';
import {
    DateLoadErrorMessage,
    DetailLoadErrorMessage,
    RecordsPageMessage,
    TrackRecordsMessage,
    UpdateDateDetailsMessage,
    UpdateDateStatsMessage,
    UpdateDateListMessage,
    UpdateLiveMetricsMessage
} from './types';
import type { WebViewMessage } from './types';
import { getTodayDateString } from './utils';
import { MultiDayView } from '../multiDayView';
import { onLiveMetrics, getActiveMetricsSnapshot, type LiveStreamMetricEvent } from '../../handlers/liveMetrics';
import { InterInstanceBus } from '../../interInstance';

/** 明细分页大小（与前端 requestRecords PAGE_SIZE 保持一致） */
const PAGE_SIZE = 20;

interface QueuedDetailQuery {
    run: () => Promise<void>;
    resolve: () => void;
}

interface DetailQueryQueue {
    running: boolean;
    queued?: QueuedDetailQuery;
}

/**
 * Token 用量 WebView 视图
 */
export class TokenUsagesView {
    private panel: vscode.WebviewPanel | undefined;
    private usagesManager: TokenUsagesManager;
    private updateDisposable: vscode.Disposable | undefined;
    private crossInstanceUsageUpdateDisposable: vscode.Disposable | undefined;
    private liveMetricsDisposable: vscode.Disposable | undefined;
    private currentSelectedDate: string | undefined; // 当前查看的日期
    private hasCheckedOutdatedStats: boolean = false; // 是否已检查过过期统计
    // smartRefresh 防抖：合并短时间内的多次刷新请求，避免并发读到不一致中间状态
    private smartRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    private smartRefreshInFlight: Promise<void> | null = null;
    private smartRefreshPending: boolean = false; // 执行期间又有新请求，需再刷一次
    private reconcileTimer: ReturnType<typeof setInterval> | undefined;
    private reconcileInFlight = false;
    private reconciledVersion: string | undefined;
    // 摘要单调递增序列号，随每次摘要推送递增，页响应携带用于前端防竞态
    private detailSeq: number = 0;
    private detailRequestGeneration: number = 0;
    private detailRefreshGeneration: number = 0;
    private failedDetailGeneration = 0;
    private readonly detailRefreshQueues = new Map<string, Promise<void>>();
    private readonly detailQueryQueues = new Map<string, DetailQueryQueue>();

    constructor(private context: vscode.ExtensionContext) {
        this.usagesManager = TokenUsagesManager.instance;
    }

    /**
     * 显示 WebView
     */
    show(): void {
        // 如果面板已存在，直接显示
        if (this.panel) {
            this.panel.reveal();
            void this.reconcileView();
            return;
        }

        // 重置检查标志，每次打开时都检查过期统计
        this.hasCheckedOutdatedStats = false;

        // 获取今日日期作为标题
        const today = getTodayDateString();
        this.panel = vscode.window.createWebviewPanel(
            'gcmpTokenStats',
            `${t('GCMP Token Usage', 'GCMP Token 消耗统计')} - ${today}`,
            vscode.ViewColumn.One,
            {
                enableScripts: true,
                retainContextWhenHidden: true
            }
        );

        this.updateView();
        this.reconciledVersion = undefined;
        this.reconcileTimer = setInterval(() => void this.reconcileView(), 60000);
        this.panel.onDidChangeViewState(() => {
            if (this.panel?.visible) {
                void this.reconcileView();
            }
        });

        // 监听消息
        this.panel.webview.onDidReceiveMessage(
            message => this.handleMessage(message),
            undefined,
            this.context.subscriptions
        );

        // 监听统计更新事件，智能刷新视图（带防抖）
        this.updateDisposable = this.usagesManager.onStatsUpdate(() => {
            if (this.panel) {
                this.smartRefresh();
            }
        });

        // 监听来自其他实例的统计更新事件，确保 Follower 打开的视图也能刷新今日/日期列表
        this.crossInstanceUsageUpdateDisposable = InterInstanceBus.subscribe('tokenUsageUpdated', () => {
            if (this.panel) {
                this.smartRefresh();
            }
        });

        // 监听实时流式指标事件（retainContextWhenHidden 下隐藏面板仍可接收消息）
        // 仅在查看今天时转发给 WebView，非今天直接跳过 postMessage（IPC 序列化开销）
        // requestStarted / streamEnd 会触发请求记录立即刷新，避免状态长时间停留在 estimated
        this.liveMetricsDisposable = onLiveMetrics((event: LiveStreamMetricEvent) => {
            this.handleLiveMetricsEvent(event);
        });

        // 监听关闭
        this.panel.onDidDispose(() => {
            this.panel = undefined;
            clearInterval(this.reconcileTimer);
            this.reconcileTimer = undefined;
            this.reconciledVersion = undefined;
            this.updateDisposable?.dispose();
            this.updateDisposable = undefined;
            this.crossInstanceUsageUpdateDisposable?.dispose();
            this.crossInstanceUsageUpdateDisposable = undefined;
            this.liveMetricsDisposable?.dispose();
            this.liveMetricsDisposable = undefined;
            if (this.smartRefreshTimer) {
                clearTimeout(this.smartRefreshTimer);
                this.smartRefreshTimer = null;
            }
            this.smartRefreshPending = false;
            this.detailRefreshGeneration += 1;
            this.detailRefreshQueues.clear();
            this.clearQueuedDetailQueries();
        });
    }

    /**
     * 更新视图内容
     */
    private async updateView(selectedDate?: string): Promise<void> {
        if (!this.panel) {
            return;
        }

        try {
            // 确定要显示的日期（默认为今日）
            const today = getTodayDateString();
            const displayDate = selectedDate || today;

            // 记录当前查看的日期
            this.currentSelectedDate = displayDate;

            // 先把 HTML 设置好，让 WebView 立即可见，避免 regenerateOutdatedStats 阻塞加载
            this.panel.webview.html = this.getWebviewContent();

            // 异步检查并重新生成过期的统计数据（仅在首次打开时执行，不阻塞 HTML 渲染）
            if (!this.hasCheckedOutdatedStats) {
                this.hasCheckedOutdatedStats = true;
                const panel = this.panel;
                this.usagesManager
                    .getFileLogger()
                    .regenerateOutdatedStats()
                    .catch(err => {
                        StatusLogger.warn('[TokenUsagesView] Failed to regenerate outdated stats:', err);
                        return {};
                    })
                    .then(async regenerated => {
                        // 仅首次打开时对账；日常刷新继续走快索引。
                        try {
                            await this.usagesManager.getFileLogger().getIndex();
                        } catch (err) {
                            StatusLogger.warn('[TokenUsagesView] Failed to reconcile date index:', err);
                        }
                        if (this.panel !== panel) {
                            return;
                        }
                        if (Object.keys(regenerated).length > 0) {
                            await this.refreshAfterOutdatedStatsRegenerated(new Set(Object.keys(regenerated)), panel);
                        } else {
                            await this.updateDateListOnly(panel);
                        }
                    })
                    .catch(err =>
                        StatusLogger.warn('[TokenUsagesView] Failed to refresh after index reconciliation:', err)
                    );
            }
        } catch (err) {
            StatusLogger.error('[TokenUsagesView] Failed to update view:', err);
        }
    }

    /**
     * 后台重建过期统计后刷新当前视图。
     * 若当前正在查看的日期刚被重建，需要刷新右侧详情；否则只刷新左侧日期列表。
     */
    private async refreshAfterOutdatedStatsRegenerated(
        regeneratedDates: Set<string>,
        expectedPanel?: vscode.WebviewPanel
    ): Promise<void> {
        const panel = expectedPanel ?? this.panel;
        if (!panel || this.panel !== panel) {
            return;
        }

        const today = getTodayDateString();
        const selectedDate = this.currentSelectedDate || today;
        if (regeneratedDates.has(selectedDate)) {
            await this.updateDateDetails(selectedDate, panel);
        }
        await this.updateDateListOnly(panel);
    }

    /**
     * 智能刷新 - 数据变更时通知页面更新（带防抖 + 去重）
     *
     * 防抖理由：recordEstimatedTokens 和 updateActualTokens 都会触发 notifyUpdate，
     * 短时间内多次刷新会并发读到不一致中间状态（estimated 写入但 completed 未写入等），
     * 且后发的可能先到 webview 造成闪烁/错乱。
     * 合并为 50ms 窗口内的一次刷新，确保读到一致状态。
     * 执行期间若有新请求，会在当前完成后再刷一次（避免漏掉最新数据）。
     */
    private async reconcileView(): Promise<void> {
        const panel = this.panel;
        if (!panel || panel.visible === false || this.reconcileInFlight) {
            return;
        }
        const date = this.currentSelectedDate ?? getTodayDateString();
        const logger = this.usagesManager.getFileLogger();
        this.reconcileInFlight = true;
        try {
            const version = `${date}:${logger.getStatisticsVersion(date)}`;
            if (this.reconciledVersion === version) {
                return;
            }
            const failedDetailGeneration = this.failedDetailGeneration;
            await logger.getIndex();
            const detailsUpdated = await this.updateDateDetails(date, panel);
            const listUpdated = await this.updateDateListOnly(panel);
            if (
                detailsUpdated &&
                listUpdated &&
                this.panel === panel &&
                this.currentSelectedDate === date &&
                this.failedDetailGeneration === failedDetailGeneration &&
                `${date}:${logger.getStatisticsVersion(date)}` === version
            ) {
                this.reconciledVersion = version;
            }
        } catch (error) {
            StatusLogger.warn('[TokenUsagesView] Statistics reconciliation failed', error);
        } finally {
            this.reconcileInFlight = false;
        }
    }

    private smartRefresh(): void {
        // 已有待执行的任务（在防抖窗口内），新请求会被它覆盖，无需再加
        if (this.smartRefreshTimer) {
            return;
        }
        this.smartRefreshTimer = setTimeout(() => {
            this.smartRefreshTimer = null;
            void this.runSmartRefresh();
        }, 50);
    }

    private async runSmartRefresh(): Promise<void> {
        // 已有刷新在执行：标记需要在完成后追加一次
        if (this.smartRefreshInFlight) {
            this.smartRefreshPending = true;
            return;
        }
        this.smartRefreshInFlight = this.doSmartRefresh();
        try {
            await this.smartRefreshInFlight;
        } finally {
            this.smartRefreshInFlight = null;
            // 执行期间有新请求到来，再刷一次
            if (this.smartRefreshPending) {
                this.smartRefreshPending = false;
                void this.runSmartRefresh();
            }
        }
    }

    private async doSmartRefresh(): Promise<void> {
        const panel = this.panel;
        if (!panel) {
            return;
        }

        const today = getTodayDateString();
        const isViewingToday = this.currentSelectedDate === today;

        if (isViewingToday) {
            StatusLogger.debug("[TokenUsagesView] Refreshing today's details + date list");
            // 顺序执行：updateDateDetails 内部 getDateStatsFromFile 会触发 saveDateStats →
            // indexManager.updateIndex 更新日期索引；先完成详情刷新，updateDateListOnly 才能读到最新索引，
            // 避免左侧日期列表统计比右侧详情慢一拍。
            await this.updateDateDetails(today, panel);
            await this.updateDateListOnly(panel);
        } else {
            StatusLogger.debug('[TokenUsagesView] Refreshing date list only');
            await this.updateDateListOnly(panel);
        }
    }

    /**
     * 只更新日期列表的统计数字，不刷新右侧详情
     */
    private async updateDateListOnly(expectedPanel?: vscode.WebviewPanel): Promise<boolean | undefined> {
        const panel = expectedPanel ?? this.panel;
        if (!panel || this.panel !== panel) {
            return;
        }

        try {
            const dateSummaries = await this.usagesManager.getAllDateSummaries();
            if (this.panel !== panel) {
                return;
            }
            const today = getTodayDateString();
            // 直接发送原始数据，让组件自己处理格式化
            return await panel.webview.postMessage({
                command: 'updateDateList',
                dateList: dateSummaries,
                selectedDate: this.currentSelectedDate || today,
                today
            } as UpdateDateListMessage);
        } catch (err) {
            StatusLogger.error('[TokenUsagesView] Failed to update date list:', err);
        }
    }

    /**
     * 发送初始数据给 WebView
     * 先推送详情摘要（stats 更新先行），再推日期列表，保证两侧口径一致。
     */
    private async sendInitialData(): Promise<void> {
        const panel = this.panel;
        if (!panel) {
            return;
        }

        try {
            const displayDate = getTodayDateString();
            this.currentSelectedDate = displayDate;
            const initialDateList = this.updateDateListOnly(panel);
            await Promise.all([initialDateList, this.updateDateDetails(displayDate, panel)]);
            await this.updateDateListOnly(panel);
            StatusLogger.debug('[TokenUsagesView] Initial data sent');
        } catch (err) {
            StatusLogger.error('[TokenUsagesView] Failed to send initial data:', err);
        }
    }

    /**
     * 处理来自 WebView 的消息
     */
    private async handleMessage(message: WebViewMessage): Promise<void> {
        switch (message.command) {
            case 'getInitialData': {
                const initialData = this.sendInitialData();
                this.pushActiveLiveMetricsSnapshot();
                await initialData;
                break;
            }

            case 'selectDate': {
                this.detailRequestGeneration += 1;
                this.clearQueuedDetailQueries();
                this.currentSelectedDate = message.date;
                const details = this.updateDateDetails(message.date);
                this.pushActiveLiveMetricsSnapshot();
                await details;
                break;
            }

            case 'getRecordsPage':
                await this.handleGetRecordsPage(message);
                break;

            case 'getTrackRecords':
                await this.handleGetTrackRecords(message);
                break;

            case 'openStorageDir':
                await this.openStorageDir();
                break;

            case 'openMultiDayTrend':
                this.showMultiDayTrend();
                break;
        }
    }

    /**
     * 统一处理实时流式指标事件：转发给 WebView，并在关键状态切换时立即刷新请求记录
     */
    private handleLiveMetricsEvent(event: LiveStreamMetricEvent): void {
        if (!this.shouldForwardLiveMetrics()) {
            return;
        }
        this.postLiveMetricEvent(event);
        // requestStarted 会被 estimated 落盘后的 onStatsUpdate 覆盖，
        // rateLimitWaiting 的实时状态完全由 liveMetricsRenderer 负责，
        // 两者都不值得触发一次 today 全量刷新。
        if (event.type === 'streamEnd') {
            this.smartRefresh();
        }
    }

    /**
     * 判断是否应转发实时流式指标给 WebView（面板已打开且正在查看今天）
     */
    private shouldForwardLiveMetrics(): boolean {
        return !!this.panel && this.currentSelectedDate === getTodayDateString();
    }

    /**
     * 将单个实时流式指标事件发送给 WebView
     */
    private postLiveMetricEvent(event: LiveStreamMetricEvent): void {
        const panel = this.panel;
        if (!panel) {
            return;
        }

        try {
            void panel.webview
                .postMessage({
                    command: 'updateLiveMetrics',
                    event
                } as UpdateLiveMetricsMessage)
                .then(
                    delivered => {
                        if (!delivered) {
                            StatusLogger.trace('[TokenUsagesView] live metric message dropped');
                        }
                    },
                    err => {
                        StatusLogger.warn('[TokenUsagesView] failed to post live metric message:', err);
                    }
                );
        } catch (err) {
            StatusLogger.warn('[TokenUsagesView] failed to post live metric message:', err);
        }
    }

    /**
     * 推送当前活跃请求的最新事件快照给 WebView。
     * 用于面板打开（getInitialData）和日期切换（selectDate）后补发实时状态。
     */
    private pushActiveLiveMetricsSnapshot(): void {
        if (!this.shouldForwardLiveMetrics()) {
            return;
        }
        for (const event of getActiveMetricsSnapshot()) {
            this.postLiveMetricEvent(event);
        }
    }

    /**
     * 打开多日消耗分析 WebView
     */
    private multiDayView: MultiDayView | undefined;
    private showMultiDayTrend(): void {
        if (!this.multiDayView) {
            this.multiDayView = new MultiDayView(this.context);
        }
        this.multiDayView.show();
    }

    /**
     * 更新日期详情（动态更新）
     * 聚合在扩展侧执行，WebView 只接收轻量摘要；明细由 WebView 按需拉取。
     */
    private async updateDateDetails(date: string, expectedPanel?: vscode.WebviewPanel): Promise<boolean | undefined> {
        const panel = expectedPanel ?? this.panel;
        if (!panel || this.panel !== panel) {
            return;
        }

        const requestGeneration = ++this.detailRefreshGeneration;
        const previous = this.detailRefreshQueues.get(date) ?? Promise.resolve();
        const refresh = previous.then(() => this.updateDateDetailsInternal(panel, date, requestGeneration));
        const chain = refresh.then(
            () => undefined,
            () => undefined
        );
        this.detailRefreshQueues.set(date, chain);
        void chain.then(() => {
            if (this.detailRefreshQueues.get(date) === chain) {
                this.detailRefreshQueues.delete(date);
            }
        });
        return refresh;
    }

    private async updateDateDetailsInternal(
        panel: vscode.WebviewPanel,
        date: string,
        requestGeneration: number
    ): Promise<boolean | undefined> {
        try {
            if (
                this.panel !== panel ||
                this.currentSelectedDate !== date ||
                requestGeneration !== this.detailRefreshGeneration
            ) {
                return;
            }
            const today = getTodayDateString();

            const overviewResult = this.usagesManager.getDateOverview(date).then(
                overview => ({ ok: true as const, overview }),
                error => ({ ok: false as const, error })
            );

            const dateStats = await this.usagesManager.getDateStatsFromFile(date);

            if (
                this.panel !== panel ||
                this.currentSelectedDate !== date ||
                requestGeneration !== this.detailRefreshGeneration
            ) {
                return;
            }

            // 转换 providers 为数组，同时添加 providerKey 字段（因为 Object.values 会丢失 key）
            const providers = Object.entries(dateStats.providers).map(([key, value]) => ({
                ...value,
                providerKey: key
            }));

            // 更新当前状态
            this.currentSelectedDate = date;

            // 更新面板标题
            panel.title = `${t('GCMP Token Usage', 'GCMP Token 消耗统计')} - ${date}`;

            // 统计文件通常可快速读取，先解除全屏等待并显示提供商/小时统计。
            await panel.webview.postMessage({
                command: 'updateDateStats',
                date,
                isToday: date === today,
                isExtensionHostDebugMode: this.context.extensionMode === vscode.ExtensionMode.Development,
                providers,
                hourlyStats: dateStats.hourly || {}
            } as UpdateDateStatsMessage);

            if (
                this.panel !== panel ||
                this.currentSelectedDate !== date ||
                requestGeneration !== this.detailRefreshGeneration
            ) {
                return;
            }

            const overviewSettled = await overviewResult;
            if (!overviewSettled.ok) {
                throw overviewSettled.error;
            }
            const overview = overviewSettled.overview;

            if (
                this.panel !== panel ||
                this.currentSelectedDate !== date ||
                requestGeneration !== this.detailRefreshGeneration
            ) {
                return;
            }

            this.detailSeq += 1;

            // 推送聚合摘要给 WebView
            const delivered = await panel.webview.postMessage({
                command: 'updateDateDetails',
                date,
                isToday: date === today,
                isExtensionHostDebugMode: this.context.extensionMode === vscode.ExtensionMode.Development,
                providers,
                hourlyStats: dateStats.hourly || {},
                allSummary: overview.allSummary,
                allTotals: overview.allTotals,
                nativeSplitIndex: overview.nativeSplitIndex,
                sessionGroups: overview.sessionGroups,
                initialRecordsPage: overview.initialRecordsPage,
                updateSeq: this.detailSeq
            } as UpdateDateDetailsMessage);

            StatusLogger.debug(
                `[TokenUsagesView] Updated date details: ${date}, recordCount=${overview.allSummary.requestCount}`
            );
            if (
                !delivered &&
                this.panel === panel &&
                this.currentSelectedDate === date &&
                requestGeneration === this.detailRefreshGeneration
            ) {
                this.failedDetailGeneration = requestGeneration;
                this.reconciledVersion = undefined;
            }
            return delivered;
        } catch (err) {
            StatusLogger.error('[TokenUsagesView] Failed to update date details:', err);
            if (
                this.panel === panel &&
                this.currentSelectedDate === date &&
                requestGeneration === this.detailRefreshGeneration
            ) {
                this.failedDetailGeneration = requestGeneration;
                this.reconciledVersion = undefined;
                await panel.webview
                    .postMessage({ command: 'dateLoadError', date } satisfies DateLoadErrorMessage)
                    .then(undefined, error => {
                        StatusLogger.warn('[TokenUsagesView] Failed to deliver date load error:', error);
                    });
            }
        }
    }

    /** 处理明细分页拉取请求（附 updateSeq 供前端防竞态） */
    private async handleGetRecordsPage(message: Extract<WebViewMessage, { command: 'getRecordsPage' }>): Promise<void> {
        const panel = this.panel;
        if (!panel) {
            return;
        }
        const isPrefetch = message.prefetch === true;
        const requestGeneration = isPrefetch ? this.detailRequestGeneration : ++this.detailRequestGeneration;
        const updateSeq = this.detailSeq;
        const queueKey = `${isPrefetch ? 'prefetch' : 'detail'}:${message.date}`;
        await this.enqueueDetailQuery(queueKey, async () => {
            try {
                const pageSize = message.pageSize ?? PAGE_SIZE;
                const page = await this.usagesManager.getRecordsPage({
                    date: message.date,
                    mode: message.mode,
                    sessionId: message.sessionId,
                    page: message.page,
                    pageSize
                });
                const isCurrent =
                    isPrefetch ?
                        this.panel === panel &&
                        this.currentSelectedDate === message.date &&
                        updateSeq === this.detailSeq
                    :   this.isCurrentDetailRequest(panel, requestGeneration, updateSeq, message.date);
                if (!isCurrent) {
                    return;
                }

                await panel.webview.postMessage({
                    command: 'recordsPage',
                    date: message.date,
                    ...page,
                    updateSeq,
                    prefetch: isPrefetch || undefined,
                    prefetchRequestId: isPrefetch ? message.prefetchRequestId : undefined
                } as RecordsPageMessage);
            } catch (err) {
                if (isPrefetch) {
                    StatusLogger.debug('[TokenUsagesView] Failed to prefetch records page:', err);
                    return;
                }
                StatusLogger.error('[TokenUsagesView] Failed to get records page:', err);
                if (!this.isCurrentDetailRequest(panel, requestGeneration, updateSeq, message.date)) {
                    return;
                }
                await panel.webview.postMessage({
                    command: 'detailLoadError',
                    date: message.date,
                    mode: message.mode === 'session' && message.sessionId ? 'session' : 'all',
                    sessionId: message.sessionId,
                    page: message.page,
                    updateSeq
                } as DetailLoadErrorMessage);
            }
        });
    }

    /**
     * 处理多选跟踪明细请求：返回每个会话最新的 limitPerSession 条记录
     */
    private async handleGetTrackRecords(
        message: Extract<WebViewMessage, { command: 'getTrackRecords' }>
    ): Promise<void> {
        const panel = this.panel;
        if (!panel) {
            return;
        }
        const requestGeneration = ++this.detailRequestGeneration;
        const updateSeq = this.detailSeq;
        const queueKey = `detail:${message.date}`;
        await this.enqueueDetailQuery(queueKey, async () => {
            try {
                const result = await this.usagesManager.getTrackRecords({
                    date: message.date,
                    sessionIds: message.sessionIds,
                    limitPerSession: message.limitPerSession
                });
                if (!this.isCurrentDetailRequest(panel, requestGeneration, updateSeq, message.date)) {
                    return;
                }

                await panel.webview.postMessage({
                    command: 'trackRecords',
                    date: message.date,
                    updateSeq,
                    groups: result.groups
                } as TrackRecordsMessage);
            } catch (err) {
                StatusLogger.error('[TokenUsagesView] Failed to get track records:', err);
                if (!this.isCurrentDetailRequest(panel, requestGeneration, updateSeq, message.date)) {
                    return;
                }
                await panel.webview.postMessage({
                    command: 'detailLoadError',
                    date: message.date,
                    mode: 'track',
                    sessionIds: message.sessionIds,
                    updateSeq
                } as DetailLoadErrorMessage);
            }
        });
    }

    private enqueueDetailQuery(key: string, run: () => Promise<void>): Promise<void> {
        return new Promise(resolve => {
            const task = { run, resolve };
            const existing = this.detailQueryQueues.get(key);
            if (existing?.running) {
                existing.queued?.resolve();
                existing.queued = task;
                return;
            }

            const queue = existing ?? { running: true };
            queue.running = true;
            this.detailQueryQueues.set(key, queue);
            void this.runDetailQueryQueue(key, queue, task);
        });
    }

    private async runDetailQueryQueue(key: string, queue: DetailQueryQueue, first: QueuedDetailQuery): Promise<void> {
        let current: QueuedDetailQuery | undefined = first;
        while (current) {
            try {
                await current.run();
            } catch (error) {
                StatusLogger.warn('[TokenUsagesView] Detail query queue failed:', error);
            } finally {
                current.resolve();
            }
            current = queue.queued;
            queue.queued = undefined;
        }
        queue.running = false;
        if (this.detailQueryQueues.get(key) === queue) {
            this.detailQueryQueues.delete(key);
        }
    }

    private clearQueuedDetailQueries(): void {
        for (const queue of this.detailQueryQueues.values()) {
            queue.queued?.resolve();
            queue.queued = undefined;
        }
        this.detailQueryQueues.clear();
    }

    private isCurrentDetailRequest(
        panel: vscode.WebviewPanel,
        requestGeneration: number,
        updateSeq: number,
        date: string
    ): boolean {
        return (
            this.panel === panel &&
            this.currentSelectedDate === date &&
            requestGeneration === this.detailRequestGeneration &&
            updateSeq === this.detailSeq
        );
    }

    /**
     * 打开存储目录
     */
    private async openStorageDir(): Promise<void> {
        try {
            const storageDir = this.usagesManager.getStorageDir();
            await vscode.env.openExternal(vscode.Uri.file(storageDir));
            StatusLogger.debug(`[TokenUsagesView] Opened storage directory: ${storageDir}`);
        } catch (err) {
            StatusLogger.error('[TokenUsagesView] Failed to open storage directory:', err);
            vscode.window.showErrorMessage(t('Failed to open the storage directory.', '打开存储目录失败'));
        }
    }

    /**
     * 生成 WebView HTML 内容
     */
    private getWebviewContent(): string {
        const cspSource = this.panel?.webview.cspSource || '';
        const htmlLang = vscode.env.language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';

        // 读取编译后的应用 JS 文件（已包含框架和应用代码）
        const usagesViewJsPath = path.join(this.context.extensionPath, 'dist', 'ui', 'usagesView.js');
        let usagesViewJs = '';
        try {
            usagesViewJs = fs.readFileSync(usagesViewJsPath, 'utf8');
        } catch (error) {
            StatusLogger.error('[TokenUsagesView] Failed to load usagesView.js:', error);
            usagesViewJs = '/* Error loading usagesView.js */';
        }

        const htmlContent = `<!DOCTYPE html>
<html lang="${htmlLang}" data-host-time-zone="${Intl.DateTimeFormat().resolvedOptions().timeZone}">
<head>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${t('GCMP Token Usage', 'GCMP Token 消耗统计')}</title>
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline' ${cspSource}; script-src 'unsafe-inline' ${cspSource};" />
</head>
<body>
	<div id="app"></div>
	<script>
		// 注入 VSCode API（必须在其他脚本之前）
		const vscode = acquireVsCodeApi();
		window.vscode = vscode;

		// 加载应用（IIFE，已包含框架和应用代码）
		${usagesViewJs}
	</script>
</body>
</html>`;

        return htmlContent;
    }

    /**
     * 销毁视图
     */
    dispose(): void {
        if (this.smartRefreshTimer) {
            clearTimeout(this.smartRefreshTimer);
            this.smartRefreshTimer = null;
        }
        this.smartRefreshPending = false;
        this.detailRefreshGeneration += 1;
        this.detailRefreshQueues.clear();
        this.clearQueuedDetailQueries();
        this.updateDisposable?.dispose();
        this.panel?.dispose();
        this.multiDayView?.dispose();
        this.multiDayView = undefined;
        this.detailSeq = 0;
    }
}

export function registerTokenUsageCommands(context: vscode.ExtensionContext): void {
    let tokenUsagesView: TokenUsagesView | undefined;
    const viewStatsCommand = vscode.commands.registerCommand('gcmp.tokenUsage.showDetails', () => {
        if (!tokenUsagesView) {
            tokenUsagesView = new TokenUsagesView(context);
        }
        tokenUsagesView.show();
    });

    context.subscriptions.push(
        viewStatsCommand,
        new vscode.Disposable(() => {
            tokenUsagesView?.dispose();
            tokenUsagesView = undefined;
        })
    );
}

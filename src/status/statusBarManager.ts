/*---------------------------------------------------------------------------------------------
 *  状态栏管理器
 *  全局静态管理器，统一管理所有状态栏项的生命周期和操作
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { StatusLogger } from '../utils/runtime/statusLogger';
import { setRequestCompletionHandler } from './requestCompletion';
import { ChatGPTStatusBar } from './chatgptStatusBar';
import { GrokStatusBar } from './grokStatusBar';
import { CompatibleStatusBar } from './compatibleStatusBar';
import { TokenUsageStatusBar } from './tokenUsageStatusBar';
import {
    createClinePassStatusBar,
    createCommandCodeStatusBar,
    createDeepSeekStatusBar,
    createKimiStatusBar,
    createMiniMaxStatusBar,
    createMoonshotStatusBar,
    createOpenCodeStatusBar,
    createStepFunStatusBar,
    createVolcengineStatusBar,
    createZhipuStatusBar
} from './quotaStatusBarRegistry';

/**
 * 状态栏项接口
 */
interface IStatusBar {
    initialize(context: vscode.ExtensionContext): Promise<void>;
    checkAndShowStatus(): Promise<void>;
    delayedUpdate(delayMs?: number): void;
    dispose(): void;
}
interface ICompatibleStatusBar extends IStatusBar {
    /** @deprecated Use delayedUpdate with providerId instead */
    delayedUpdate(delayMs?: number): void;
    delayedUpdate(providerId: string, delayMs?: number): void;
    refreshAfterApiKeyChange(providerId: string): Promise<void>;
}

/**
 * 状态栏管理器
 * 全局静态类，统一管理所有状态栏项的生命周期和操作
 * 所有状态栏实例都作为公共成员提供访问
 */
export class StatusBarManager {
    // ==================== 公共状态栏实例 ====================
    /** MiniMax Token Plan 状态栏 */
    static minimax: IStatusBar | undefined;
    /** Kimi For Coding 状态栏 */
    static kimi: IStatusBar | undefined;
    /** DeepSeek 余额查询状态栏 */
    static deepseek: IStatusBar | undefined;
    /** Moonshot 余额查询状态栏 */
    static moonshot: IStatusBar | undefined;
    /** 智谱AI用量状态栏 */
    static zhipu: IStatusBar | undefined;
    /** Codex 用量查询状态栏 */
    static codex: IStatusBar | undefined;
    /** Grok 用量查询状态栏 */
    static grok: IStatusBar | undefined;
    /** OpenCode 用量查询状态栏 */
    static opencode: IStatusBar | undefined;
    /** ClinePass 用量查询状态栏 */
    static clinepass: IStatusBar | undefined;
    /** CommandCode 用量查询状态栏 */
    static commandcode: IStatusBar | undefined;
    /** StepFun Step Plan 用量查询状态栏 */
    static stepfun: IStatusBar | undefined;
    /** Volcengine 火山方舟 Agent Plan 用量查询状态栏 */
    static volcengine: IStatusBar | undefined;
    /** Compatible 提供商状态栏 */
    static compatible: ICompatibleStatusBar | undefined;
    /** Token 用量统计状态栏 */
    static tokenUsage: IStatusBar | undefined;

    // ==================== 私有成员 ====================
    private static statusBars: Map<string, IStatusBar> = new Map<string, IStatusBar>();
    private static initialized = false;
    private static requestRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private static requestRefreshTimes = new Map<string, number>();
    private static readonly REQUEST_REFRESH_DELAY_MS = 2000;
    private static readonly REQUEST_REFRESH_INTERVAL_MS = 30000;

    static {
        setRequestCompletionHandler(providerKey => this.notifyRequestCompleted(providerKey));
    }

    /** API Key 槽位名 → 状态栏注册键的别名（槽位名与注册键不一致的专属状态栏） */
    private static readonly keyAliases: Record<string, string> = {
        'minimax-token': 'minimax'
    };

    /**
     * 注册所有内置状态栏
     * 在初始化时自动创建和注册所有状态栏实例
     */
    private static registerBuiltInStatusBars(context: vscode.ExtensionContext): void {
        // 创建并注册 MiniMax 状态栏
        const miniMaxStatusBar = createMiniMaxStatusBar();
        this.registerStatusBar('minimax', miniMaxStatusBar);

        // 创建并注册 Zhipu 状态栏
        const zhipuStatusBar = createZhipuStatusBar();
        this.registerStatusBar('zhipu', zhipuStatusBar);

        // 创建并注册 Kimi 状态栏
        const kimiStatusBar = createKimiStatusBar();
        this.registerStatusBar('kimi', kimiStatusBar);

        // 创建并注册 DeepSeek 状态栏
        const deepseekStatusBar = createDeepSeekStatusBar();
        this.registerStatusBar('deepseek', deepseekStatusBar);

        // 创建并注册 Moonshot 状态栏
        const moonshotStatusBar = createMoonshotStatusBar();
        this.registerStatusBar('moonshot', moonshotStatusBar);

        // 创建并注册 Codex 状态栏
        const chatgptStatusBar = new ChatGPTStatusBar();
        this.registerStatusBar('codex', chatgptStatusBar);

        // 创建并注册 Grok 状态栏
        const grokStatusBar = new GrokStatusBar();
        this.registerStatusBar('grok', grokStatusBar);

        // 创建并注册 OpenCode 状态栏
        const opencodeStatusBar = createOpenCodeStatusBar();
        this.registerStatusBar('opencode', opencodeStatusBar);

        // 创建并注册 ClinePass 状态栏
        const clinepassStatusBar = createClinePassStatusBar();
        this.registerStatusBar('clinepass', clinepassStatusBar);

        // 创建并注册 CommandCode 状态栏
        const commandcodeStatusBar = createCommandCodeStatusBar();
        this.registerStatusBar('commandcode', commandcodeStatusBar);

        // 创建并注册 StepFun Step Plan 状态栏
        const stepfunStatusBar = createStepFunStatusBar();
        this.registerStatusBar('stepfun', stepfunStatusBar);

        // 创建并注册 Volcengine Agent Plan 状态栏
        const volcengineStatusBar = createVolcengineStatusBar();
        this.registerStatusBar('volcengine', volcengineStatusBar);

        // 创建并注册 Compatible 提供商状态栏
        const compatibleStatusBar = new CompatibleStatusBar();
        this.registerStatusBar('compatible', compatibleStatusBar);

        // 创建并注册 Token 用量统计 状态栏
        const tokenUsageStatusBar = new TokenUsageStatusBar(context);
        this.registerStatusBar('tokenUsage', tokenUsageStatusBar);
    }

    /**
     * 注册状态栏项
     * 用于初始化时注册所有状态栏
     * @param key 状态栏项的唯一标识
     * @param statusBar 状态栏项实例
     */
    static registerStatusBar(key: string, statusBar: IStatusBar): void {
        if (this.statusBars.has(key)) {
            StatusLogger.warn(`[StatusBarManager] Status bar item ${key} already exists, overriding registration`);
        }
        this.statusBars.set(key, statusBar);

        // 将状态栏实例关联到公共成员
        switch (key) {
            case 'minimax':
                this.minimax = statusBar;
                break;
            case 'zhipu':
                this.zhipu = statusBar;
                break;
            case 'kimi':
                this.kimi = statusBar;
                break;
            case 'deepseek':
                this.deepseek = statusBar;
                break;
            case 'moonshot':
                this.moonshot = statusBar;
                break;
            case 'codex':
                this.codex = statusBar;
                break;
            case 'grok':
                this.grok = statusBar;
                break;
            case 'opencode':
                this.opencode = statusBar;
                break;
            case 'clinepass':
                this.clinepass = statusBar;
                break;
            case 'commandcode':
                this.commandcode = statusBar;
                break;
            case 'stepfun':
                this.stepfun = statusBar;
                break;
            case 'volcengine':
                this.volcengine = statusBar;
                break;
            case 'compatible':
                this.compatible = statusBar as ICompatibleStatusBar;
                break;
            case 'tokenUsage':
                this.tokenUsage = statusBar;
                break;
            default:
                break;
        }
    }

    /**
     * 获取指定的状态栏项
     * @param key 状态栏项的唯一标识
     */
    static getStatusBar(key: 'compatible'): ICompatibleStatusBar | undefined;
    static getStatusBar(key: string): IStatusBar | undefined;
    static getStatusBar(key: string): IStatusBar | undefined {
        return this.statusBars.get(this.keyAliases[key] ?? key);
    }

    /**
     * 初始化所有已注册的状态栏项
     * 批量加载并初始化所有状态栏
     * @param context 扩展上下文
     */
    static async initializeAll(context: vscode.ExtensionContext): Promise<void> {
        if (this.initialized) {
            StatusLogger.warn(
                '[StatusBarManager] Status bar manager is already initialized, skipping duplicate initialization'
            );
            return;
        }

        // 第一步：注册所有内置状态栏
        this.registerBuiltInStatusBars(context);

        StatusLogger.info(`[StatusBarManager] Starting initialization of ${this.statusBars.size} status bar items`);

        // 并行初始化所有状态栏,并记录每个的耗时
        const initPromises = Array.from(this.statusBars.entries()).map(async ([key, statusBar]) => {
            const startTime = Date.now();
            try {
                await statusBar.initialize(context);
                const duration = Date.now() - startTime;
                StatusLogger.debug(
                    `[StatusBarManager] Status bar item ${key} initialized successfully (duration: ${duration}ms)`
                );
            } catch (error) {
                const duration = Date.now() - startTime;
                StatusLogger.error(
                    `[StatusBarManager] Failed to initialize status bar item ${key} (duration: ${duration}ms)`,
                    error
                );
            }
        });

        await Promise.all(initPromises);

        this.initialized = true;
        StatusLogger.info('[StatusBarManager] All status bar items initialized');
    }

    /**
     * 检查并显示指定的状态栏项
     * @param key 状态栏项的唯一标识
     */
    static async checkAndShowStatus(key: string): Promise<void> {
        const statusBar = this.getStatusBar(key);
        if (statusBar) {
            try {
                await statusBar.checkAndShowStatus();
            } catch (error) {
                StatusLogger.error(`[StatusBarManager] Failed to check and show status bar ${key}`, error);
            }
        } else {
            StatusLogger.warn(`[StatusBarManager] Status bar item ${key} was not found`);
        }
    }

    /**
     * 延时更新指定的状态栏项
     * @param key 状态栏项的唯一标识
     * @param delayMs 延时时间（毫秒）
     */
    static delayedUpdate(key: string, delayMs?: number): void {
        const statusBar = this.getStatusBar(key);
        if (statusBar) {
            statusBar.delayedUpdate(delayMs);
        } else {
            StatusLogger.warn(`[StatusBarManager] Status bar item ${key} was not found`);
        }
    }

    static notifyRequestCompleted(key: string): void {
        if ((!this.getStatusBar(key) && !this.compatible) || this.requestRefreshTimers.has(key)) {
            return;
        }

        const lastRefresh = this.requestRefreshTimes.get(key);
        const delay = Math.max(
            this.REQUEST_REFRESH_DELAY_MS,
            lastRefresh === undefined ? 0 : this.REQUEST_REFRESH_INTERVAL_MS - (Date.now() - lastRefresh)
        );
        const timer = setTimeout(() => {
            this.requestRefreshTimers.delete(key);
            this.requestRefreshTimes.set(key, Date.now());
            const statusBar = this.getStatusBar(key);
            try {
                statusBar?.delayedUpdate(0);
            } catch (error) {
                StatusLogger.warn(`[StatusBarManager] Request completion refresh failed for ${key}`, error);
            }
            if (this.compatible && this.compatible !== statusBar) {
                try {
                    this.compatible.delayedUpdate(key, 0);
                } catch (error) {
                    StatusLogger.warn(`[StatusBarManager] Compatible completion refresh failed for ${key}`, error);
                }
            }
        }, delay);
        this.requestRefreshTimers.set(key, timer);
    }

    /**
     * 销毁所有状态栏项
     */
    static disposeAll(): void {
        for (const timer of this.requestRefreshTimers.values()) {
            clearTimeout(timer);
        }
        this.requestRefreshTimers.clear();
        this.requestRefreshTimes.clear();
        for (const [key, statusBar] of this.statusBars) {
            try {
                statusBar.dispose();
                StatusLogger.debug(`[StatusBarManager] Status bar item ${key} disposed`);
            } catch (error) {
                StatusLogger.error(`[StatusBarManager] Failed to dispose status bar item ${key}`, error);
            }
        }
        this.statusBars.clear();
        this.initialized = false;

        // 清除公共实例引用
        this.minimax = undefined;
        this.zhipu = undefined;
        this.kimi = undefined;
        this.deepseek = undefined;
        this.moonshot = undefined;
        this.codex = undefined;
        this.grok = undefined;
        this.opencode = undefined;
        this.clinepass = undefined;
        this.commandcode = undefined;
        this.stepfun = undefined;
        this.volcengine = undefined;
        this.compatible = undefined;
        this.tokenUsage = undefined;
    }

    /**
     * 获取所有已注册的状态栏项列表
     */
    static getRegisteredKeys(): string[] {
        return Array.from(this.statusBars.keys());
    }

    /**
     * 获取初始化状态
     */
    static isInitialized(): boolean {
        return this.initialized;
    }
}

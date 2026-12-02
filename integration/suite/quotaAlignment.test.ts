import assert from 'node:assert/strict';
import { mock } from 'node:test';

import * as vscode from 'vscode';

import { buildCodexUsageSummary, getWindowType, type ChatGPTStatusData } from '../../src/quota/codexQuota';
import { getQuotaMetricType, isQuotaSupportedSlot } from '../../src/quota/common';
import { formatStepFunUsage } from '../../src/quota/providers/stepfun';
import {
    clinepassStatusAdapter,
    minimaxStatusAdapter,
    stepfunStatusAdapter,
    type ClinePassStatusData,
    type MiniMaxStatusData,
    type StepFunStatusData
} from '../../src/quota/statusAdapters';
import { ChatGPTStatusBar } from '../../src/status/chatgptStatusBar';
import { CompatibleStatusBar, type CompatibleStatusData } from '../../src/status/compatibleStatusBar';
import { ProviderQuotaStatusBar } from '../../src/status/providerQuotaStatusBar';
import { createStepFunStatusBar } from '../../src/status/quotaStatusBarRegistry';
import { StatusBarManager } from '../../src/status/statusBarManager';
import { StepFunMCPWebSearchClient } from '../../src/tools/mcp/stepfunMCPClient';
import { StepFunSearchTool } from '../../src/tools/stepfunSearch';
import { ConfigSetManagerPanel } from '../../src/ui/configSetManager';
import { StateHost } from '../../src/ui/configSetManager/stateHost';
import type { ConfigUsageState, HostMessage, PanelContext, WebViewMessage } from '../../src/ui/configSetManager/types';
import { UsageHost } from '../../src/ui/configSetManager/usageHost';
import { ApiKeyManager } from '../../src/utils/config/apiKeyManager';
import { ConfigManager } from '../../src/utils/config/configManager';
import { ConfigSetStore } from '../../src/utils/config/configSetStore';

function createMemento(): vscode.Memento {
    const store = new Map<string, unknown>();
    return {
        get<T>(key: string, defaultValue?: T): T {
            return (store.has(key) ? store.get(key) : defaultValue) as T;
        },
        keys(): readonly string[] {
            return Array.from(store.keys());
        },
        async update(key: string, value: unknown): Promise<void> {
            if (value === undefined) {
                store.delete(key);
                return;
            }
            store.set(key, value);
        }
    };
}

function createSecretStorage(): vscode.SecretStorage {
    const store = new Map<string, string>();
    const emitter = new vscode.EventEmitter<vscode.SecretStorageChangeEvent>();
    return {
        keys(): Thenable<string[]> {
            return Promise.resolve(Array.from(store.keys()));
        },
        get(key: string): Thenable<string | undefined> {
            return Promise.resolve(store.get(key));
        },
        store(key: string, value: string): Thenable<void> {
            store.set(key, value);
            emitter.fire({ key });
            return Promise.resolve();
        },
        delete(key: string): Thenable<void> {
            store.delete(key);
            emitter.fire({ key });
            return Promise.resolve();
        },
        onDidChange: emitter.event
    };
}

function createExtensionContext(): vscode.ExtensionContext {
    return {
        globalState: createMemento(),
        workspaceState: createMemento(),
        secrets: createSecretStorage(),
        subscriptions: [],
        extensionMode: vscode.ExtensionMode.Test,
        extensionUri: vscode.Uri.file('v:/GitHub/Copilots/CopilotModel/GCMP'),
        storageUri: undefined,
        storagePath: undefined,
        globalStorageUri: vscode.Uri.file('v:/tmp/gcmp-tests/global'),
        globalStoragePath: 'v:/tmp/gcmp-tests/global',
        logUri: vscode.Uri.file('v:/tmp/gcmp-tests/log'),
        logPath: 'v:/tmp/gcmp-tests/log',
        extensionPath: 'v:/GitHub/Copilots/CopilotModel/GCMP',
        environmentVariableCollection: {} as vscode.GlobalEnvironmentVariableCollection,
        asAbsolutePath(relativePath: string): string {
            return relativePath;
        },
        extension: {} as vscode.Extension<unknown>,
        languageModelAccessInformation: {} as vscode.LanguageModelAccessInformation,
        storagePathUri: undefined
    } as unknown as vscode.ExtensionContext;
}

function createUsagePanel(onUsage: (usage: ConfigUsageState) => void): PanelContext {
    return {
        post(message) {
            if (message.command === 'configUsages') {
                message.configUsages.forEach(onUsage);
            }
        },
        async sendStates() {},
        async refreshCliProviders() {},
        async refreshCliUsage() {},
        isAlive: () => true
    };
}

/** 暴露 protected 渲染方法的测试壳 */
class TestStatusBar<T> extends ProviderQuotaStatusBar<T> {
    renderText(data: T): string {
        return this.getDisplayText(data);
    }

    renderTooltip(data: T): vscode.MarkdownString {
        return this.generateTooltip(data);
    }
}

class TestChatGPTStatusBar extends ChatGPTStatusBar {
    renderTooltip(data: ChatGPTStatusData): vscode.MarkdownString {
        return this.generateTooltip(data);
    }

    renderWarning(data: ChatGPTStatusData): boolean {
        return this.shouldHighlightWarning(data);
    }
}

suite('quota alignment', () => {
    test('OpenCode slot is supported by the shared quota layer', () => {
        assert.equal(isQuotaSupportedSlot('opencode'), true);
        assert.equal(getQuotaMetricType('opencode'), 'usage');
    });

    test('StepFun configuration refresh uses the returned metric and discards a response after key removal', async () => {
        const context = createExtensionContext();
        ApiKeyManager.initialize(context);
        ConfigSetStore.initialize(context);
        const slot = 'stepfun';
        const id = 'paygo';
        await ConfigSetStore.add(slot, { id, label: 'PayGo' }, 'fixture-key');

        let finishUsage!: (usage: ConfigUsageState) => void;
        const finished = new Promise<ConfigUsageState>(resolve => {
            finishUsage = resolve;
        });
        const updates: ConfigUsageState[] = [];
        const panel = createUsagePanel(usage => {
            updates.push(usage);
            if (!usage.loading && !usage.queued) {
                finishUsage(usage);
            }
        });
        const usageHost = new UsageHost(panel);
        const account = () => new Response(JSON.stringify({ object: 'account', type: 'prepaid', balance: 12.5 }));
        let releaseAccount!: (response: Response) => void;
        const delayedAccount = new Promise<Response>(resolve => {
            releaseAccount = resolve;
        });
        let onAccountRequested: (() => void) | undefined;
        const originalFetch = ConfigManager.fetchWithProxy;
        ConfigManager.fetchWithProxy = async input => {
            const url = new URL(String(input));
            assert.equal(url.origin, 'https://api.stepfun.com');
            if (url.pathname === '/step_plan/v1/usage') {
                return new Response('{}', { status: 401 });
            }
            assert.equal(url.pathname, '/v1/accounts');
            if (onAccountRequested) {
                onAccountRequested();
                return delayedAccount;
            }
            return account();
        };
        try {
            const states = await new StateHost(panel).buildStates();
            const slotState = states.find(state => state.provider === slot)?.slots.find(entry => entry.slot === slot);
            assert.equal(slotState?.hasUsage, true);
            assert.equal(slotState?.usageMetricType, 'both');

            await usageHost.handleLoadProviderUsage(slot, false);
            const ready = await finished;
            assert.equal(updates[0].queued, true);
            assert.equal(updates[0].metricType, undefined);
            assert.equal(updates[1].loading, true);
            assert.equal(updates[1].metricType, undefined);
            assert.equal(ready.metricType, 'balance');
            assert.equal(ready.summary, '¥12.50');
            assert.deepEqual(ready.details ?? [], []);

            const requested = new Promise<void>(resolve => {
                onAccountRequested = resolve;
            });
            await usageHost.handleRefreshConfigUsage(slot, id);
            await requested;
            await ConfigSetStore.updateMeta(slot, id, {}, null);
            await usageHost.handleRefreshConfigUsage(slot, id);
            const missingKey = updates.at(-1);
            assert.match(missingKey?.error ?? '', /API key/);
            assert.equal(missingKey?.metricType, undefined);

            releaseAccount(account());
            await new Promise<void>(resolve => setImmediate(resolve));
            assert.equal(updates.at(-1), missingKey);
        } finally {
            usageHost.dispose();
            ConfigManager.fetchWithProxy = originalFetch;
            releaseAccount(account());
        }
    });

    for (const [older, newer] of [
        ['card', 'card'],
        ['page', 'page'],
        ['page', 'card'],
        ['card', 'page']
    ]) {
        test(`StepFun ignores a late ${older} key read after a newer ${newer} refresh`, async () => {
            const context = createExtensionContext();
            ConfigSetStore.initialize(context);
            const slot = 'stepfun';
            const id = 'paygo';
            await ConfigSetStore.add(slot, { id, label: 'PayGo' }, 'fixture-key');
            const updates: ConfigUsageState[] = [];
            const host = new UsageHost(createUsagePanel(usage => updates.push(usage)));
            const refresh = (mode: string) =>
                mode === 'card' ? host.handleRefreshConfigUsage(slot, id) : host.handleLoadProviderUsage(slot, false);
            let finishRead!: (value: string) => void;
            const delayedKey = new Promise<string>(resolve => {
                finishRead = resolve;
            });
            const read = mock.method(context.secrets, 'get', async () => undefined);
            read.mock.mockImplementationOnce(() => delayedKey);
            const fetch = mock.method(ConfigManager, 'fetchWithProxy', async () => new Response('{}', { status: 403 }));
            try {
                const pending = refresh(older);
                await refresh(newer);
                assert.match(updates.at(-1)?.error ?? '', /API key/i);
                const count = updates.length;
                finishRead('outdated-fixture');
                await pending;
                await new Promise<void>(resolve => setImmediate(resolve));
                assert.equal(updates.length, count, 'the older read must not publish even a queued/loading state');
                assert.equal(fetch.mock.callCount(), 0);
            } finally {
                finishRead('outdated-fixture');
                host.dispose();
                read.mock.restore();
                fetch.mock.restore();
            }
        });
    }

    test('StepFun page refresh isolates a failed key read and keeps other cards current', async () => {
        const context = createExtensionContext();
        ConfigSetStore.initialize(context);
        const slot = 'stepfun';
        for (const id of ['removed', 'unreadable', 'valid']) {
            await ConfigSetStore.add(slot, { id, label: id }, 'fixture-key');
        }
        const updates: ConfigUsageState[] = [];
        const host = new UsageHost(createUsagePanel(usage => updates.push(usage)));
        let finishRead!: () => void;
        const delayed = new Promise<void>(resolve => {
            finishRead = resolve;
        });
        let firstRead = true;
        const read = mock.method(ConfigSetStore, 'getApiKey', async (_slot: string, id: string) => {
            if (id === 'unreadable') {
                throw new Error('fixture secret storage failure');
            }
            if (id === 'removed') {
                if (!firstRead) {
                    return undefined;
                }
                firstRead = false;
                await delayed;
            }
            return 'fixture-key';
        });
        const fetch = mock.method(ConfigManager, 'fetchWithProxy', async (input: string | URL | Request) =>
            String(input).endsWith('/accounts') ? new Response('{"balance":5}') : new Response('{}', { status: 403 })
        );
        try {
            const page = host.handleLoadProviderUsage(slot, false);
            await host.handleRefreshConfigUsage(slot, 'removed');
            finishRead();
            await page;
            await new Promise<void>(resolve => setImmediate(resolve));
            const removed = updates.filter(usage => usage.id === 'removed');
            assert.equal(removed.length, 1);
            assert.match(removed[0].error ?? '', /saved API key/i);
            assert.match(updates.find(usage => usage.id === 'unreadable')?.error ?? '', /unable to read/i);
            assert.equal(updates.find(usage => usage.id === 'valid' && usage.summary)?.summary, '¥5.00');
            assert.equal(fetch.mock.callCount(), 2);
        } finally {
            finishRead();
            host.dispose();
            read.mock.restore();
            fetch.mock.restore();
        }
    });

    for (const failure of ['stalled', 'rejected']) {
        test(`StepFun panel ready shows usage with a ${failure} secondary key`, async () => {
            const context = createExtensionContext();
            ApiKeyManager.initialize(context);
            ConfigSetStore.initialize(context);
            const slot = 'stepfun';
            for (const id of ['secondary', 'active']) {
                await ConfigSetStore.add(slot, { id, label: id }, `fixture-${id}`);
            }
            await ConfigSetStore.setActive(slot, 'active');
            await context.secrets.store(`${slot}.apiKey`, 'fixture-active');
            let release!: (key: string) => void;
            const stalled = new Promise<string>(resolve => {
                release = resolve;
            });
            const get = context.secrets.get.bind(context.secrets);
            const read = mock.method(context.secrets, 'get', async (key: string) => {
                if (key !== 'configSet.stepfun.secondary') {
                    return get(key);
                }
                if (failure === 'rejected') {
                    throw new Error('fixture read failed');
                }
                return stalled;
            });
            const fetch = mock.method(
                ConfigManager,
                'fetchWithProxy',
                async (input: string | URL | Request, init?: RequestInit) => {
                    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-active');
                    return String(input).endsWith('/accounts') ?
                            new Response('{"balance":5}')
                        :   new Response('{}', { status: 403 });
                }
            );
            const panel = Object.create(ConfigSetManagerPanel.prototype) as ConfigSetManagerPanel;
            const stateHost = new StateHost(panel);
            const usageHost = new UsageHost(panel);
            const dispatch = (message: WebViewMessage) =>
                (panel as unknown as { handleMessage(msg: WebViewMessage): Promise<void> }).handleMessage(message);
            const posts: HostMessage[] = [];
            const loads: Promise<void>[] = [];
            Object.assign(panel, {
                stateHost,
                usageHost,
                initialProvider: slot,
                isAlive: () => true,
                syncHost: {
                    buildSyncState: async () => ({ isLoggedIn: false, hasGist: false, hasCustomPassphrase: false })
                },
                refreshCliProviders: async () => {},
                post: (message: HostMessage) => {
                    posts.push(message);
                    if (message.command === 'init') {
                        loads.push(dispatch({ command: 'loadProviderUsage', provider: slot }));
                    }
                }
            });
            const ready = dispatch({ command: 'ready' });
            try {
                await new Promise<void>(resolve => setImmediate(resolve));
                const init = posts.find(msg => msg.command === 'init');
                assert.deepEqual(
                    init?.states.find(p => p.provider === slot)?.slots[0].rows.map(row => row.id),
                    ['secondary', 'active']
                );
                assert.ok(!init?.states.find(p => p.provider === slot)?.slots[0].rows.some(row => row.isActive));
                assert.equal(posts.find(msg => msg.command === 'slotActivation')?.activeId, 'active');
                const updates = posts.flatMap(msg => (msg.command === 'configUsages' ? msg.configUsages : []));
                assert.equal(updates.find(row => row.id === 'active' && row.summary)?.summary, '¥5.00');
                if (failure === 'rejected') {
                    assert.match(
                        updates.find(row => row.id === 'secondary' && row.error)?.error ?? '',
                        /read.*API key/i
                    );
                }
                assert.equal(fetch.mock.callCount(), 2);
            } finally {
                stateHost.dispose();
                usageHost.dispose();
                release('fixture-secondary');
                await ready;
                await Promise.all(loads);
                read.mock.restore();
                fetch.mock.restore();
            }
        });
    }

    test('StepFun initial activation stays unknown when the runtime key arrives after timeout', async () => {
        const context = createExtensionContext();
        ApiKeyManager.initialize(context);
        ConfigSetStore.initialize(context);
        await ConfigSetStore.add('stepfun', { id: 'stored', label: 'Stored' }, 'fixture');
        await ConfigSetStore.setActive('stepfun', 'stored');
        let release!: (value: string) => void;
        const pending = new Promise<string>(resolve => {
            release = resolve;
        });
        const get = context.secrets.get.bind(context.secrets);
        const read = mock.method(context.secrets, 'get', (key: string) =>
            key === 'stepfun.apiKey' ? pending : get(key)
        );
        const posts: HostMessage[] = [];
        const host = new StateHost({ ...createUsagePanel(() => {}), post: message => posts.push(message) });
        mock.timers.enable({ apis: ['setTimeout'] });
        try {
            let verify: (() => Promise<void>) | undefined;
            const states = await host.buildStates(check => {
                verify = check;
            });
            assert.equal(states.find(p => p.provider === 'stepfun')?.slots[0].activationStatus, 'checking');
            assert.ok(verify);
            const done = verify();
            mock.timers.tick(15_000);
            await done;
            assert.deepEqual(posts, [
                { command: 'slotActivation', slot: 'stepfun', activeId: undefined, unknown: true, switchMode: 'off' }
            ]);
            release('fixture');
            await new Promise<void>(resolve => setImmediate(resolve));
            assert.equal(posts.length, 1);
        } finally {
            host.dispose();
            release('fixture');
            mock.timers.reset();
            read.mock.restore();
        }
    });

    for (const stalled of ['active', 'secondary']) {
        test(`StepFun queries the ready card while the ${stalled} key read is stalled`, async () => {
            ConfigSetStore.initialize(createExtensionContext());
            const slot = 'stepfun';
            for (const id of ['secondary', 'active']) {
                await ConfigSetStore.add(slot, { id, label: id }, 'fixture');
            }
            await ConfigSetStore.setActive(slot, 'active');
            const ready = stalled === 'active' ? 'secondary' : 'active';
            const updates: ConfigUsageState[] = [];
            const host = new UsageHost(createUsagePanel(usage => updates.push(usage)));
            let release!: (key: string) => void;
            const pendingKey = new Promise<string>(resolve => {
                release = resolve;
            });
            const read = mock.method(ConfigSetStore, 'getApiKey', async (_slot: string, id: string) =>
                id === stalled ? pendingKey : 'ready-fixture'
            );
            const fetch = mock.method(
                ConfigManager,
                'fetchWithProxy',
                async (input: string | URL | Request, init?: RequestInit) => {
                    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ready-fixture');
                    const response =
                        String(input).endsWith('/accounts') ?
                            { balance: 5 }
                        :   {
                                quota: { credit_buckets: [{ type: 'subscription', total: '100', remaining: '50' }] }
                            };
                    return new Response(JSON.stringify(response));
                }
            );
            mock.timers.enable({ apis: ['setTimeout'] });
            try {
                const page = host.handleLoadProviderUsage(slot, false);
                await new Promise<void>(resolve => setImmediate(resolve));
                assert.equal(updates.find(usage => usage.id === ready && usage.summary)?.summary, '50% ¥5.00');
                mock.timers.tick(15_000);
                await new Promise<void>(resolve => setImmediate(resolve));
                assert.match(
                    updates.find(usage => usage.id === stalled && usage.error)?.error ?? '',
                    /timed out.*API key|API key.*timed out/i
                );
                const count = updates.length;
                release('late-fixture');
                await page;
                await new Promise<void>(resolve => setImmediate(resolve));
                assert.equal(updates.length, count);
                assert.equal(fetch.mock.callCount(), 2);
            } finally {
                release('late-fixture');
                host.dispose();
                mock.timers.reset();
                read.mock.restore();
                fetch.mock.restore();
            }
        });
    }

    test('StepFun processes ready cards serially and queries the active card first', async () => {
        ConfigSetStore.initialize(createExtensionContext());
        const slot = 'stepfun';
        for (const id of ['secondary', 'active']) {
            await ConfigSetStore.add(slot, { id, label: id }, `fixture-${id}`);
        }
        await ConfigSetStore.setActive(slot, 'active');
        const updates: ConfigUsageState[] = [];
        const host = new UsageHost(createUsagePanel(usage => updates.push(usage)));
        let release!: () => void;
        const delayed = new Promise<void>(resolve => {
            release = resolve;
        });
        const queried: string[] = [];
        const fetch = mock.method(
            ConfigManager,
            'fetchWithProxy',
            async (input: string | URL | Request, init?: RequestInit) => {
                const key = new Headers(init?.headers).get('authorization') ?? '';
                queried.push(key);
                if (String(input).endsWith('/accounts')) {
                    if (key === 'Bearer fixture-active') {
                        await delayed;
                    }
                    return new Response('{"balance":5}');
                }
                return new Response('{}', { status: 403 });
            }
        );
        try {
            await host.handleLoadProviderUsage(slot, false);
            await new Promise<void>(resolve => setImmediate(resolve));
            assert.deepEqual(queried, ['Bearer fixture-active', 'Bearer fixture-active']);
            release();
            await new Promise<void>(resolve => setImmediate(resolve));
            assert.deepEqual(
                updates.filter(usage => usage.summary).map(usage => usage.id),
                ['active', 'secondary']
            );
        } finally {
            release();
            host.dispose();
            fetch.mock.restore();
        }
    });

    test('StepFun search refreshes quota on success in both modes but not on failure', async () => {
        const tool = new StepFunSearchTool();
        const previousBar = StatusBarManager.stepfun;
        const bar = createStepFunStatusBar();
        StatusBarManager.stepfun = bar;
        const refresh = mock.method(bar, 'delayedUpdate', () => {});
        let enableMCP = false;
        const config = mock.method(ConfigManager, 'getStepFunSearchConfig', () => ({ enableMCP }));
        const standard = mock.method(tool, 'search', async () => ({ query: 'fixture', n: 1, results: [] }));
        const mcp = mock.method(StepFunMCPWebSearchClient, 'getInstance', async () => ({ search: async () => [] }));
        const request = { input: { query: 'fixture' }, toolInvocationToken: undefined };
        try {
            await tool.invoke(request);
            assert.equal(refresh.mock.callCount(), 1);
            enableMCP = true;
            await tool.invoke(request);
            assert.equal(refresh.mock.callCount(), 2);
            mcp.mock.mockImplementationOnce(async () => {
                throw new Error('offline failure');
            });
            await assert.rejects(tool.invoke(request), /offline failure/);
            assert.equal(refresh.mock.callCount(), 2);
        } finally {
            StatusBarManager.stepfun = previousBar;
            refresh.mock.restore();
            config.mock.restore();
            standard.mock.restore();
            mcp.mock.restore();
            bar.dispose();
        }
    });

    test('StepFun configuration and tooltip use the same Reset Time column and quota rows', () => {
        const bar = createStepFunStatusBar();
        const tooltip: (data: StepFunStatusData) => vscode.MarkdownString = Reflect.get(bar, 'generateTooltip');
        const expiresAtMs = new Date(2027, 0, 1, 16, 51).getTime();
        const data: StepFunStatusData = {
            plan: {
                planName: 'Token-Plus',
                allowed: true,
                expiresAtMs,
                creditBuckets: [
                    {
                        type: 'subscription',
                        total: 1600000000,
                        remaining: 983000000,
                        usedPercent: 38.5625,
                        resetsAtMs: new Date(2026, 11, 3, 0, 19).getTime(),
                        expiresAtMs
                    },
                    {
                        type: 'addon',
                        total: 200000000,
                        remaining: 120000000,
                        usedPercent: 40,
                        expiresAtMs: new Date(2026, 11, 4, 9, 8).getTime()
                    }
                ]
            },
            account: { balance: 0.76, totalCashBalance: 50, totalVoucherBalance: 0 },
            lastUpdated: '2026/12/02 16:51:18'
        };
        try {
            const markdown = tooltip.call(bar, data).value;
            assert.ok(
                markdown.includes(
                    [
                        '| Window | Quota | Remaining | Reset Time |',
                        '| :---: | ---: | ---: | :---: |',
                        '| **Plan quota** | 1,600M | 983M | 12-03 00:19 |',
                        '| **Top-up pack** | 200M | 120M | 12-04 09:08 |'
                    ].join('\n')
                ),
                markdown
            );
            assert.doesNotMatch(markdown, /· Reset:|· Expires:|Subscription expires:/);
            assert.equal(markdown.match(/\n---\n/g)?.length, 1);
            assert.ok(markdown.includes('¥0.76'));

            const config = formatStepFunUsage(data, data.lastUpdated);
            const [quota, balance] = stepfunStatusAdapter.tables(data);
            assert.deepEqual(config.tables?.[0].columns, quota.columns);
            assert.deepEqual(config.tables?.[0].rows, quota.rows);
            assert.equal(config.tables?.[0].details, undefined);
            assert.deepEqual(config.tables?.[1], balance);
            assert.deepEqual(config.details, ['Plan: Token-Plus']);
        } finally {
            bar.dispose();
        }
    });

    test('StepFun tooltip uses the plan heading for unnamed quota and the balance heading for balance alone', () => {
        const bar = createStepFunStatusBar();
        const tooltip: (data: StepFunStatusData) => vscode.MarkdownString = Reflect.get(bar, 'generateTooltip');
        const accountOnly = { account: { balance: 12.5 }, lastUpdated: 'fixture' };
        const plan = {
            allowed: true,
            creditBuckets: [{ type: 'subscription', total: 100, remaining: 50, usedPercent: 50 }]
        };
        const heading = (data: StepFunStatusData) => tooltip.call(bar, data).value.split('\n')[0];
        try {
            assert.equal(heading({ ...accountOnly, plan }), '#### StepFun Step Plan Usage');
            assert.equal(heading({ ...accountOnly, plan: { ...plan, planName: 'Token-Plus' } }), '#### Token-Plus');
            assert.equal(heading(accountOnly), '#### StepFun Account Balance');
        } finally {
            bar.dispose();
        }
    });

    test('StepFun tooltip uses the subscription expiry only as a fallback for the subscription row', () => {
        const [table] = stepfunStatusAdapter.tables({
            plan: {
                allowed: true,
                expiresAtMs: new Date(2027, 0, 1, 16, 51).getTime(),
                creditBuckets: [
                    { type: 'subscription', total: 1600000000, remaining: 1600000000, usedPercent: 0 },
                    { type: 'topup', total: 100000000, remaining: 0, usedPercent: 100 }
                ]
            },
            lastUpdated: 'fixture'
        });
        assert.deepEqual(
            table.rows.map(row => row.at(-1)),
            ['01-01 16:51', '-']
        );
    });

    test('StepFun balance alerts follow the summary fallback without changing valid plan warnings', () => {
        const bar = createStepFunStatusBar();
        const warning: (data: StepFunStatusData) => boolean = Reflect.get(bar, 'shouldHighlightWarning');
        const error: (data: StepFunStatusData) => boolean = Reflect.get(bar, 'shouldHighlightError');
        const originalThreshold = ConfigManager.getProviderBalanceWarningThreshold;
        ConfigManager.getProviderBalanceWarningThreshold = () => 20;
        try {
            const unusablePlans: Array<StepFunStatusData['plan']> = [
                undefined,
                { allowed: true, creditBuckets: [] },
                {
                    allowed: true,
                    creditBuckets: [{ type: 'subscription', total: 0, remaining: 0, usedPercent: 0 }]
                }
            ];
            for (const plan of unusablePlans) {
                for (const balance of [-3, 5, 25]) {
                    const data: StepFunStatusData = { plan, account: { balance }, lastUpdated: 'fixture' };
                    assert.equal(stepfunStatusAdapter.summary(data), `¥${balance.toFixed(2)}`);
                    assert.equal(formatStepFunUsage(data, data.lastUpdated).metricType, 'balance');
                    assert.equal(error.call(bar, data), balance < 0);
                    assert.equal(warning.call(bar, data), balance >= 0 && balance <= 20);
                }
            }
            for (const remaining of [100, 0]) {
                const data: StepFunStatusData = {
                    plan: {
                        allowed: true,
                        creditBuckets: [{ type: 'subscription', total: 100, remaining, usedPercent: 100 - remaining }]
                    },
                    account: { balance: -3 },
                    lastUpdated: 'fixture'
                };
                assert.equal(stepfunStatusAdapter.summary(data), `${remaining}%`);
                assert.equal(formatStepFunUsage(data, data.lastUpdated).metricType, 'usage');
                assert.equal(error.call(bar, data), false);
                assert.equal(warning.call(bar, data), remaining === 0);
            }
        } finally {
            ConfigManager.getProviderBalanceWarningThreshold = originalThreshold;
            bar.dispose();
        }
    });

    test('StepFun refreshes at any crossed quota time despite older expiry points', () => {
        const bar = createStepFunStatusBar();
        const shouldRefresh: () => boolean = Reflect.get(bar, 'shouldRefresh');
        const cachedAt = Date.UTC(2026, 11, 2, 3);
        const originalNow = Date.now;
        let now = cachedAt + 60_000;
        Date.now = () => now;
        const snapshot = (overrides: Partial<NonNullable<StepFunStatusData['plan']>> = {}): StepFunStatusData => ({
            plan: {
                allowed: true,
                creditBuckets: [
                    { type: 'addon', total: 100, remaining: 0, usedPercent: 100, expiresAtMs: cachedAt - 60_000 },
                    {
                        type: 'subscription',
                        total: 100,
                        remaining: 50,
                        usedPercent: 50,
                        resetsAtMs: cachedAt + 60_000
                    }
                ],
                ...overrides
            },
            lastUpdated: 'fixture'
        });
        try {
            assert.equal(shouldRefresh.call(bar), true);
            Reflect.set(bar, 'lastStatusData', { timestamp: cachedAt, data: snapshot() });
            assert.equal(shouldRefresh.call(bar), true, 'a past bucket expiry must not mask a crossed reset');

            Reflect.set(bar, 'lastStatusData', {
                timestamp: cachedAt,
                data: snapshot({
                    creditBuckets: [
                        { type: 'addon', total: 100, remaining: 0, usedPercent: 100, expiresAtMs: cachedAt - 60_000 }
                    ],
                    expiresAtMs: cachedAt + 60_000
                })
            });
            assert.equal(shouldRefresh.call(bar), true, 'subscription expiry also refreshes at its boundary');

            Reflect.set(bar, 'lastStatusData', { timestamp: now, data: snapshot() });
            assert.equal(shouldRefresh.call(bar), false, 'a snapshot taken at the boundary is already current');

            now = cachedAt + 59_999;
            Reflect.set(bar, 'lastStatusData', { timestamp: cachedAt, data: snapshot() });
            assert.equal(shouldRefresh.call(bar), false, 'future reset points do not refresh early');

            now = cachedAt + 290_001;
            Reflect.set(bar, 'lastStatusData', { timestamp: cachedAt, data: snapshot({ creditBuckets: [] }) });
            assert.equal(shouldRefresh.call(bar), true, 'the fixed cache expiry remains a fallback');
        } finally {
            Date.now = originalNow;
            bar.dispose();
        }
    });

    test('Compatible tooltip renders all quotas and escapes response names with the real MarkdownString', () => {
        const status = new CompatibleStatusBar();
        const data: CompatibleStatusData = {
            totalCount: 1,
            successCount: 1,
            providers: [
                {
                    providerId: 'provider-a',
                    providerName: 'provider-a',
                    balance: 10,
                    currency: 'USD',
                    lastUpdated: new Date(),
                    success: true,
                    items: [
                        { displayName: 'A', balance: 10, currency: 'USD' },
                        { displayName: '[click](command:test) | <b>name</b>\nnext', balance: 20, currency: 'Tokens' }
                    ]
                }
            ]
        };
        const generateTooltip: (data: CompatibleStatusData) => vscode.MarkdownString = Reflect.get(
            status,
            'generateTooltip'
        );
        const tooltip = generateTooltip.call(status, data);
        assert.ok(tooltip.value.includes('$10\\.00'));
        assert.ok(tooltip.value.includes('20 Tokens'));
        assert.ok(tooltip.value.includes('\\[click\\]\\(command:test\\) \\| \\<b\\>name\\</b\\> next'));
        assert.equal(tooltip.value.includes('[click](command:test)'), false);
    });

    test('MiniMax adapter summary drives the generic status bar text', () => {
        const data: MiniMaxStatusData = {
            limits: [
                { label: 'Every 5 Hours', limitType: '5h', remaining: 82, remainMs: 0, resetTime: 0 },
                { label: 'Weekly quota', limitType: 'weekly', remaining: 64, remainMs: 0, resetTime: 0 }
            ]
        };

        const bar = new TestStatusBar({
            config: {
                id: 'test.minimax',
                name: 'Test MiniMax',
                alignment: vscode.StatusBarAlignment.Right,
                priority: 98,
                refreshCommand: 'gcmp.refreshMiniMaxUsage',
                apiKeyProvider: 'minimax-token',
                cacheKeyPrefix: 'minimax',
                logPrefix: 'MiniMax Status Bar',
                icon: '$(gcmp-minimax)'
            },
            adapter: minimaxStatusAdapter,
            title: () => 'MiniMax Token Plan Usage'
        });

        assert.equal(minimaxStatusAdapter.summary(data), '64% (82%)');
        assert.equal(bar.renderText(data), '$(gcmp-minimax) 64% (82%)');
    });

    test('ClinePass adapter summary drives the generic status bar text', () => {
        const data: ClinePassStatusData = {
            limits: [
                { type: 'weekly', percentUsed: 40, resetsAt: '2026-08-20T00:00:00.000Z' },
                { type: 'monthly', percentUsed: 15, resetsAt: '2026-09-01T00:00:00.000Z' },
                { type: 'five_hour', percentUsed: 12, resetsAt: '2026-08-16T08:00:00.000Z' }
            ],
            lastUpdated: '2026/08/16 08:00:00'
        };

        const bar = new TestStatusBar({
            config: {
                id: 'test.clinepass',
                name: 'Test ClinePass',
                alignment: vscode.StatusBarAlignment.Right,
                priority: 26,
                refreshCommand: 'gcmp.clinepass.refreshUsage',
                apiKeyProvider: 'clinepass',
                cacheKeyPrefix: 'clinepass',
                logPrefix: 'ClinePass Status Bar',
                icon: '$(gcmp-cline)'
            },
            adapter: clinepassStatusAdapter,
            title: () => 'ClinePass Usage'
        });

        assert.equal(clinepassStatusAdapter.summary(data), '60% (88%)');
        assert.equal(bar.renderText(data), '$(gcmp-cline) 60% (88%)');
    });

    test('Provider quota tooltip does not crash before config set store initialization', () => {
        const data = {} as MiniMaxStatusData;
        const bar = new TestStatusBar({
            config: {
                id: 'test.minimax.tooltip',
                name: 'Test MiniMax Tooltip',
                alignment: vscode.StatusBarAlignment.Right,
                priority: 98,
                refreshCommand: 'gcmp.refreshMiniMaxUsage',
                apiKeyProvider: 'minimax-token',
                cacheKeyPrefix: 'minimax',
                logPrefix: 'MiniMax Status Bar',
                icon: '$(gcmp-minimax)'
            },
            adapter: {
                query: async () => data,
                summary: () => 'ready',
                tables: () => []
            },
            title: () => 'MiniMax Token Plan Usage'
        });

        assert.doesNotThrow(() => bar.renderTooltip(data));
    });

    test('Provider quota tooltip shows switch link after config set store initialization', async () => {
        const context = createExtensionContext();
        ConfigSetStore.initialize(context);
        await ConfigSetStore.add('minimax-token', { id: 'a', label: 'A' }, 'key-a');
        await ConfigSetStore.add('minimax-token', { id: 'b', label: 'B' }, 'key-b');

        const data = {} as MiniMaxStatusData;
        const bar = new TestStatusBar({
            config: {
                id: 'test.minimax.tooltip.link',
                name: 'Test MiniMax Tooltip Link',
                alignment: vscode.StatusBarAlignment.Right,
                priority: 98,
                refreshCommand: 'gcmp.refreshMiniMaxUsage',
                apiKeyProvider: 'minimax-token',
                cacheKeyPrefix: 'minimax',
                logPrefix: 'MiniMax Status Bar',
                icon: '$(gcmp-minimax)'
            },
            adapter: {
                query: async () => data,
                summary: () => 'ready',
                tables: () => []
            },
            title: () => 'MiniMax Token Plan Usage'
        });

        const tooltip = bar.renderTooltip(data).value;
        assert.match(tooltip, /command:gcmp\.configSet\.switchKey/);
    });

    test('ChatGPT quota rendering tolerates invalid numeric windows', () => {
        const data: ChatGPTStatusData = {
            userId: 'user-1',
            accountId: 'account-1',
            email: 'user@example.com',
            planType: 'plus',
            rateLimit: {
                allowed: true,
                limit_reached: false,
                primary_window: {
                    used_percent: Number.NaN,
                    limit_window_seconds: 7 * 24 * 60 * 60,
                    reset_after_seconds: 0,
                    reset_at: Number.NaN
                }
            },
            codeReviewUsedPercent: 0,
            lastUpdated: '2026/08/16 08:00:00'
        };

        const bar = new TestChatGPTStatusBar();
        const tooltip = bar.renderTooltip(data).value;

        assert.equal(buildCodexUsageSummary(data), '0%');
        assert.doesNotMatch(tooltip, /NaN|Invalid Date/);
        assert.match(tooltip, /\*\*0%\*\*/);
        assert.match(tooltip, /#### ChatGPT Plus/);
        assert.equal(bar.renderWarning(data), false);
    });

    test('ChatGPT monthly (30-day) quota window is classified as monthly, not weekly', () => {
        assert.equal(getWindowType(2592000).type, 'monthly');
        assert.equal(getWindowType(7 * 24 * 60 * 60).type, 'weekly');
        assert.equal(getWindowType(24 * 60 * 60).type, 'daily');
        assert.equal(getWindowType(2 * 60 * 60).type, 'unknown');
        assert.equal(getWindowType(0).type, 'unknown');

        const data: ChatGPTStatusData = {
            userId: 'user-1',
            accountId: 'account-1',
            email: 'user@example.com',
            planType: 'free',
            rateLimit: {
                allowed: true,
                limit_reached: false,
                primary_window: {
                    used_percent: 0,
                    limit_window_seconds: 2592000, // 30 天 = monthly
                    reset_after_seconds: 2590542,
                    reset_at: 1790929468
                }
            },
            codeReviewUsedPercent: 0,
            lastUpdated: '2026/08/16 08:00:00'
        };

        const bar = new TestChatGPTStatusBar();
        const tooltip = bar.renderTooltip(data).value;

        assert.equal(buildCodexUsageSummary(data), '100%');
        assert.match(tooltip, /Monthly quota/);
        assert.doesNotMatch(tooltip, /Weekly quota/);
    });

    test('ChatGPT status bar maps workspace seats to Codex TUI display names', () => {
        const bar = new TestChatGPTStatusBar();
        const cases: Array<[string, string]> = [
            ['self_serve_business_usage_based', 'ChatGPT Business'],
            ['team', 'ChatGPT Business'],
            ['business', 'ChatGPT Enterprise']
        ];

        for (const [planType, heading] of cases) {
            const data: ChatGPTStatusData = {
                userId: 'user-1',
                accountId: 'account-1',
                email: 'user@example.com',
                planType,
                rateLimit: {
                    allowed: true,
                    limit_reached: false,
                    primary_window: {
                        used_percent: 10,
                        limit_window_seconds: 7 * 24 * 60 * 60,
                        reset_after_seconds: 0,
                        reset_at: Math.floor(Date.now() / 1000) + 3600
                    }
                },
                codeReviewUsedPercent: 0,
                lastUpdated: '2026/08/16 08:00:00'
            };
            const tooltip = bar.renderTooltip(data).value;
            assert.match(tooltip, new RegExp(`#### ${heading}`));
            assert.doesNotMatch(tooltip, new RegExp(planType));
        }
    });
});

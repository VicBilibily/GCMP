import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test, { beforeEach } from 'node:test';
import type { ExtensionContext, MarkdownString, StatusBarItem } from 'vscode';
import type { ZhipuStatusData } from '../statusAdapters/zhipu';

const require = createRequire(import.meta.url);
const NodeModule = require('node:module') as { prototype: { require: (id: string) => unknown } };

interface CapturedRequest {
    url: string;
    init: RequestInit;
    providerKey?: string;
}

const requests: CapturedRequest[] = [];
const CAPTURED_AT = Date.UTC(2026, 11, 7, 14);
let respond: (url: string, init: RequestInit) => Response = () => Response.json({});

const LIMITS = {
    code: 200,
    msg: '操作成功',
    success: true,
    data: {
        limits: [
            { type: 'TOKENS_LIMIT', unit: 6, percentage: 35, nextResetTime: 4102444800000 },
            { type: 'TOKENS_LIMIT', unit: 3, percentage: 12, nextResetTime: 4102444800000 }
        ]
    }
};

const ACCOUNT = {
    code: 200,
    msg: '操作成功',
    success: true,
    data: {
        balance: 55.19,
        rechargeAmount: 100,
        giveAmount: 5,
        totalSpendAmount: 49.81,
        availableBalance: 55.19
    }
};

const BOOSTER_ORDERS = [
    {
        productName: '30k 积分加油包',
        inUse: true,
        usedQuota: 4350,
        totalQuota: 30000,
        expireTime: '2027-01-31 10:00:00',
        displayStatus: 'ACTIVE'
    },
    {
        productName: '10k 积分加油包',
        inUse: false,
        usedQuota: 1000,
        totalQuota: 10000,
        expireTime: '2027-02-28 10:00:00',
        displayStatus: 'ACTIVE'
    },
    {
        productName: '5k 积分加油包',
        usedQuota: 0,
        totalQuota: 5000,
        expireTime: '2027-03-31 10:00:00',
        displayStatus: 'ACTIVE'
    }
];

const BOOSTER_ORDERS_RESPONSE = {
    code: 200,
    msg: '操作成功',
    success: true,
    data: BOOSTER_ORDERS
};

function stubModules(): () => void {
    const originalRequire = NodeModule.prototype.require;
    NodeModule.prototype.require = function (id: string): unknown {
        if (id === 'vscode') {
            return {
                env: { language: 'en' },
                extensions: { getExtension: () => undefined },
                ThemeColor: class {},
                MarkdownString: class {
                    value = '';
                    appendMarkdown(value: string): void {
                        this.value += value;
                    }
                }
            };
        }
        if (id.endsWith('/configSetStore')) {
            return {
                buildApiKeySwitchLink: () => undefined,
                ConfigSetStore: { getSwitchMode: () => 'off' }
            };
        }
        if (id.endsWith('/apiKeyManager')) {
            return {
                ApiKeyManager: { getApiKey: async () => 'fixture-key', hasValidApiKey: async () => true }
            };
        }
        if (id.endsWith('/interInstance')) {
            return { InterInstanceBus: { publish() {} } };
        }
        if (id === './instanceMaintenance') {
            return {};
        }
        if (id.endsWith('/configManager')) {
            return {
                ConfigManager: {
                    getProviderBalanceWarningThreshold: () => 0,
                    fetchWithProxy: async (url: string, init: RequestInit, options?: { providerKey?: string }) => {
                        requests.push({ url, init, providerKey: options?.providerKey });
                        return respond(url, init);
                    }
                }
            };
        }
        if (id === '../common') {
            return {
                resolveQuotaSite: (_slot: string, site: string | undefined) => site,
                formatCurrency: (_currency: string, value: number) => `\u00a5${value.toFixed(2)}`,
                formatQuotaDateForSlot: (_slot: string, date: Date) =>
                    `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
            };
        }
        if (id.endsWith('/versionManager')) {
            return { VersionManager: { getUserAgent: () => 'GCMP-Zhipu-test' } };
        }
        if (id.endsWith('/statusLogger')) {
            return { StatusLogger: { debug() {}, info() {}, warn() {}, error() {} } };
        }
        return originalRequire.call(this, id);
    };
    return () => {
        NodeModule.prototype.require = originalRequire;
    };
}

async function loadZhipu() {
    const restore = stubModules();
    try {
        const provider = await import('./zhipu');
        const { zhipuStatusAdapter } = await import('../statusAdapters/zhipu');
        const { ProviderQuotaStatusBar } = await import('../../status/providerQuotaStatusBar');
        return { ...provider, zhipuStatusAdapter, ProviderQuotaStatusBar };
    } finally {
        restore();
    }
}

beforeEach(context => {
    if ('mock' in context) {
        context.mock.method(Date, 'now', () => CAPTURED_AT);
    }
});

function formatNumber(value: number): string {
    return value.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function formatCredit(value: number): string {
    return value.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

test('combines domestic quota and balance with only the in-use booster packs', async () => {
    const { fetchZhipuUsage, queryZhipuQuota, buildZhipuStatusSummary } = await loadZhipu();
    requests.length = 0;
    respond = url => {
        if (url.endsWith('/quota/limit')) {
            return Response.json(LIMITS);
        }
        if (url.endsWith('/query-customer-account-report')) {
            return Response.json(ACCOUNT);
        }
        if (url.includes('/boosterPack/orders')) {
            return Response.json(BOOSTER_ORDERS_RESPONSE);
        }
        return new Response('{}', { status: 404 });
    };

    const snapshot = await fetchZhipuUsage('fixture-key', undefined);
    assert.deepEqual(snapshot.boosterOrders, [
        {
            productName: '30k 积分加油包',
            totalQuota: 30000,
            remainingQuota: 25650,
            expiresAtMs: new Date(2027, 0, 31, 10).getTime()
        }
    ]);
    assert.deepEqual(requests.map(request => new URL(request.url).pathname).sort(), [
        '/api/biz/account/query-customer-account-report',
        '/api/biz/boosterPack/orders',
        '/api/monitor/usage/quota/limit'
    ]);
    assert.equal(
        requests.find(request => request.url.includes('/boosterPack/orders'))?.url,
        'https://bigmodel.cn/api/biz/boosterPack/orders?tab=ACTIVE'
    );
    for (const request of requests) {
        assert.equal(request.providerKey, 'zhipu');
        assert.equal(new Headers(request.init.headers).get('authorization'), 'fixture-key');
    }

    const result = await queryZhipuQuota('fixture-key', undefined, 'now');
    assert.equal(result.metricType, 'usage');
    assert.equal(result.summary, `65% (88%) ${formatNumber(39650)} credits \u00a5${ACCOUNT.data.balance.toFixed(2)}`);
    assert.deepEqual(
        result.tables?.map(table => table.title),
        [undefined, undefined, undefined]
    );
    assert.deepEqual(result.tables?.[1].columns, ['#', 'Pack', 'Available Credits', 'Expiry Time']);
    assert.deepEqual(result.tables?.[1].rows, [['1', '30k 积分加油包', formatCredit(25650), '01-31 10:00']]);
    assert.equal(buildZhipuStatusSummary(snapshot), `65% (88%) \u00a5${ACCOUNT.data.balance.toFixed(2)}`);
});

test('lists multiple in-use booster packs with numeric strings and timestamps', async () => {
    const { fetchZhipuUsage, buildZhipuBoosterOrdersTable } = await loadZhipu();
    const januaryExpiry = new Date(2027, 0, 31, 10).getTime();
    const februaryExpiry = new Date(2027, 1, 28, 10).getTime() / 1000;
    respond = url => {
        if (url.endsWith('/quota/limit')) {
            return Response.json(LIMITS);
        }
        if (url.endsWith('/query-customer-account-report')) {
            return Response.json(ACCOUNT);
        }
        return Response.json({
            code: 200,
            msg: '操作成功',
            success: true,
            data: [
                {
                    productName: '30k 积分加油包',
                    inUse: true,
                    usedQuota: '4350.000000',
                    totalQuota: '30000',
                    expireTime: januaryExpiry
                },
                {
                    productName: ' 10k\n积分加油包 ',
                    inUse: true,
                    usedQuota: '1000',
                    totalQuota: '10000',
                    expireTime: String(februaryExpiry)
                }
            ]
        });
    };

    const snapshot = await fetchZhipuUsage('fixture-key', undefined);
    assert.equal(snapshot.boosterOrders?.length, 2);
    assert.deepEqual(buildZhipuBoosterOrdersTable(snapshot.boosterOrders!).rows, [
        ['1', '30k 积分加油包', formatCredit(25650), '01-31 10:00'],
        ['2', '10k 积分加油包', formatCredit(9000), '02-28 10:00']
    ]);
});

test('omits empty booster data and never queries booster packs on Z.ai', async () => {
    const { fetchZhipuUsage, zhipuStatusAdapter } = await loadZhipu();
    respond = url => {
        if (url.endsWith('/quota/limit')) {
            return Response.json(LIMITS);
        }
        if (url.endsWith('/query-customer-account-report')) {
            return Response.json(ACCOUNT);
        }
        if (url.includes('/boosterPack/orders')) {
            return Response.json({ code: 200, msg: '操作成功', success: true, data: [] });
        }
        return new Response('{}', { status: 404 });
    };

    requests.length = 0;
    const domestic = await fetchZhipuUsage('fixture-key', undefined);
    assert.deepEqual(domestic.boosterOrders, []);
    assert.equal(requests.filter(request => request.url.includes('/boosterPack/')).length, 1);

    requests.length = 0;
    const global = await fetchZhipuUsage('fixture-key', 'api.z.ai');
    assert.deepEqual(global.boosterOrders, []);
    assert.deepEqual(zhipuStatusAdapter.details?.(global), []);
    assert.equal(
        requests.some(request => request.url.includes('/boosterPack/')),
        false
    );
    assert.equal(
        requests.every(request => new URL(request.url).hostname === 'api.z.ai'),
        true
    );
});

test('shows booster credits in the five-hour slot only when that window is exhausted', async () => {
    const { buildZhipuStatusSummary } = await loadZhipu();
    const account = ACCOUNT.data;
    const boosterOrders = [
        { totalQuota: 30000, remainingQuota: 25650 },
        { totalQuota: 10000, remainingQuota: 9000 }
    ];
    const limits = [
        { type: 'TOKENS_LIMIT' as const, unit: 6, percentage: 45 },
        { type: 'TOKENS_LIMIT' as const, unit: 3, percentage: 12 }
    ];

    assert.equal(
        buildZhipuStatusSummary({ limits, boosterOrders, account }),
        `55% (88%) \u00a5${account.balance.toFixed(2)}`
    );
    assert.equal(
        buildZhipuStatusSummary({
            limits: [limits[0], { ...limits[1], percentage: 100 }],
            boosterOrders,
            account
        }),
        `55% (${formatNumber(34650)}) \u00a5${account.balance.toFixed(2)}`
    );
    assert.equal(
        buildZhipuStatusSummary({
            limits: [{ ...limits[0], percentage: 100 }, limits[1]],
            boosterOrders,
            account
        }),
        `0% (${formatNumber(34650)}) \u00a5${account.balance.toFixed(2)}`
    );
    assert.equal(
        buildZhipuStatusSummary({
            limits: [
                { ...limits[0], percentage: 100 },
                { ...limits[1], percentage: 100 }
            ],
            boosterOrders,
            account
        }),
        `0% (${formatNumber(34650)}) \u00a5${account.balance.toFixed(2)}`
    );
    assert.equal(
        buildZhipuStatusSummary({
            limits: [{ ...limits[0], percentage: 100 }, limits[1]],
            account
        }),
        `0% \u00a5${account.balance.toFixed(2)}`
    );
    assert.equal(
        buildZhipuStatusSummary({
            limits: [
                { ...limits[0], percentage: 100 },
                { ...limits[1], percentage: 100 }
            ],
            account
        }),
        `0% \u00a5${account.balance.toFixed(2)}`
    );
});

test('keeps the exhausted percentage with booster credits when five hours is the only token window', async () => {
    const { buildZhipuStatusSummary } = await loadZhipu();
    const limits = [{ type: 'TOKENS_LIMIT' as const, unit: 3, percentage: 100 }];
    const boosterOrders = [{ totalQuota: 30000, remainingQuota: 25650 }];

    assert.equal(buildZhipuStatusSummary({ limits, boosterOrders }), `0% (${formatNumber(25650)})`);
    assert.equal(buildZhipuStatusSummary({ limits }), '0%');
});

test('keeps the MCP quota visible when it is the only limit and the balance is hidden', async () => {
    const { buildZhipuStatusSummary, buildZhipuUsageSummary } = await loadZhipu();
    const data = {
        limits: [{ type: 'TIME_LIMIT' as const, unit: 5, percentage: 100, usage: 100, remaining: 0 }],
        account: { balance: 0 }
    };

    assert.equal(buildZhipuStatusSummary(data), 'MCP: 0');
    assert.equal(buildZhipuUsageSummary(data), 'MCP: 0');
});

test('hides account balances below one cent with a subscription but keeps balance-only summaries', async () => {
    const { buildZhipuStatusSummary, buildZhipuUsageSummary } = await loadZhipu();
    const limits = [
        { type: 'TOKENS_LIMIT' as const, unit: 6, percentage: 45 },
        { type: 'TOKENS_LIMIT' as const, unit: 3, percentage: 12 }
    ];

    for (const balance of [-3, 0, 0.009]) {
        const data = { limits, account: { balance } };
        assert.equal(buildZhipuStatusSummary(data), '55% (88%)');
        assert.equal(buildZhipuUsageSummary(data), '55% (88%)');
    }
    assert.equal(buildZhipuStatusSummary({ limits, account: { balance: 0.01 } }), '55% (88%) \u00a50.01');
    assert.equal(buildZhipuStatusSummary({ limits: [], account: { balance: 0 } }), '\u00a50.00');
    assert.equal(buildZhipuStatusSummary({ limits: [], account: { balance: -3 } }), '\u00a5-3.00');
});

test('confirmed no plan never substitutes retained booster credits for the account balance', async () => {
    const { queryZhipuQuota, zhipuStatusAdapter } = await loadZhipu();
    for (const [accountFailed, withPacks] of [
        [false, true],
        [true, true],
        [true, false]
    ]) {
        respond = url => {
            if (url.includes('/boosterPack/orders')) {
                return Response.json({ ...BOOSTER_ORDERS_RESPONSE, data: withPacks ? BOOSTER_ORDERS : [] });
            }
            if (url.endsWith('/query-customer-account-report')) {
                return accountFailed ?
                        new Response('{}', { status: 503 })
                    :   Response.json({ ...ACCOUNT, data: { balance: 0 } });
            }
            return Response.json({ ...LIMITS, data: { limits: [] } });
        };

        const snapshot = await zhipuStatusAdapter.query('fixture-key');
        const result = await queryZhipuQuota('fixture-key', undefined, 'now');
        const summary = accountFailed ? '-' : '\u00a50.00';
        const details = accountFailed ? ['Account balance query failed'] : [];
        assert.equal(zhipuStatusAdapter.summary(snapshot), summary);
        assert.deepEqual(zhipuStatusAdapter.details?.(snapshot), details);
        assert.equal(result.metricType, 'balance');
        assert.equal(result.summary, summary);
        assert.deepEqual(result.details ?? [], details);
        if (withPacks) {
            assert.deepEqual(result.tables?.[0].columns, ['#', 'Pack', 'Available Credits', 'Expiry Time']);
        } else {
            assert.deepEqual(result.tables, []);
        }
    }
});

test('keeps in-use booster packs when subscription and account queries fail', async () => {
    const { fetchZhipuUsage, queryZhipuQuota, buildZhipuStatusSummary } = await loadZhipu();
    respond = url =>
        url.includes('/boosterPack/orders') ?
            Response.json(BOOSTER_ORDERS_RESPONSE)
        :   new Response('{}', { status: 403 });

    const snapshot = await fetchZhipuUsage('fixture-key', undefined);
    assert.deepEqual(snapshot.limits, []);
    assert.equal(snapshot.account, undefined);
    assert.equal(snapshot.boosterOrders?.length, 1);

    const result = await queryZhipuQuota('fixture-key', undefined, 'now');
    assert.equal(result.metricType, 'balance');
    assert.equal(result.summary, '-');
    assert.deepEqual(result.details, ['Account balance query failed']);
    assert.equal(buildZhipuStatusSummary(snapshot), '-');
    assert.equal(result.tables?.length, 1);
    assert.deepEqual(
        result.tables?.[0].rows.map(row => row[1]),
        ['30k 积分加油包']
    );
});

test('includes valid queued packs in exhausted windows without adding them to the status table', async () => {
    const { zhipuStatusAdapter } = await loadZhipu();
    const weekly = { ...LIMITS.data.limits[0], percentage: 100 };
    const hourly = { ...LIMITS.data.limits[1], percentage: 100 };
    let windows = [weekly, hourly];
    let orders = BOOSTER_ORDERS.slice(0, 2);
    respond = url => {
        if (url.endsWith('/quota/limit')) {
            return Response.json({ ...LIMITS, data: { limits: windows } });
        }
        if (url.endsWith('/query-customer-account-report')) {
            return Response.json({ ...ACCOUNT, data: { balance: 0 } });
        }
        return Response.json({ ...BOOSTER_ORDERS_RESPONSE, data: orders });
    };

    const mixed = await zhipuStatusAdapter.query('fixture-key');
    assert.equal(zhipuStatusAdapter.summary(mixed), `0% (${formatNumber(34650)})`);
    assert.equal(zhipuStatusAdapter.tables(mixed)[1]?.rows.length, 1);

    windows = [LIMITS.data.limits[0], hourly];
    orders = [BOOSTER_ORDERS[1]];
    const queued = await zhipuStatusAdapter.query('fixture-key');
    assert.equal(zhipuStatusAdapter.summary(queued), `65% (${formatNumber(9000)})`);
    assert.equal(zhipuStatusAdapter.tables(queued).length, 1);
});

test('treats a failed plan query as no plan and shows only the balance until it recovers', async () => {
    const { queryZhipuQuota, zhipuStatusAdapter } = await loadZhipu();
    for (const planError of [
        () => Response.json({ code: 503, msg: 'Service unavailable', success: false }, { status: 503 }),
        () => Response.json({ ...LIMITS, data: {} }),
        () => Response.json({ ...LIMITS, data: { limits: [null, { type: 'CREDIT_LIMIT', unit: 6 }] } })
    ]) {
        respond = url => {
            if (url.endsWith('/quota/limit')) {
                return planError();
            }
            if (url.endsWith('/query-customer-account-report')) {
                return Response.json({ ...ACCOUNT, data: { balance: 0 } });
            }
            return Response.json(BOOSTER_ORDERS_RESPONSE);
        };
        const data = await zhipuStatusAdapter.query('fixture-key');
        assert.equal(zhipuStatusAdapter.summary(data), '\u00a50.00');
        assert.equal(zhipuStatusAdapter.balance?.(data), 0);
        const result = await queryZhipuQuota('fixture-key', undefined, 'now');
        assert.equal(result.metricType, 'balance');
        assert.equal(result.summary, '\u00a50.00');
        assert.deepEqual(
            result.tables?.[0].rows.map(row => row[1]),
            ['30k 积分加油包']
        );
    }

    respond = url => {
        if (url.endsWith('/quota/limit')) {
            return Response.json(LIMITS);
        }
        if (url.endsWith('/query-customer-account-report')) {
            return Response.json({ ...ACCOUNT, data: { balance: 0 } });
        }
        return Response.json(BOOSTER_ORDERS_RESPONSE);
    };
    const recovered = await zhipuStatusAdapter.query('fixture-key');
    assert.equal(zhipuStatusAdapter.summary(recovered), '65% (88%)');
});

test('uses the credit plan windows and ignores unavailable token and auxiliary rows', async () => {
    const { zhipuStatusAdapter } = await loadZhipu();
    respond = url => {
        if (url.endsWith('/quota/limit')) {
            return Response.json({
                ...LIMITS,
                data: {
                    limits: [
                        ...LIMITS.data.limits.map(limit => ({ ...limit, percentage: null })),
                        { type: 'CREDIT_LIMIT', unit: 6, percentage: '100' },
                        { type: 'CREDIT_LIMIT', unit: 3, percentage: 12 },
                        { type: 'TIME_LIMIT', unit: 5, usage: 100, remaining: 80 },
                        null
                    ]
                }
            });
        }
        if (url.endsWith('/query-customer-account-report')) {
            return Response.json({ ...ACCOUNT, data: { balance: 0.009 } });
        }
        return Response.json({ ...BOOSTER_ORDERS_RESPONSE, data: [BOOSTER_ORDERS[1]] });
    };
    const data = await zhipuStatusAdapter.query('fixture-key');
    assert.equal(zhipuStatusAdapter.summary(data), `0% (${formatNumber(9000)})`);
    assert.deepEqual(
        zhipuStatusAdapter.tables(data)[0]?.rows.map(row => row[2]),
        ['0%', '88%', '80']
    );
});

test('excludes expired packs from live quota, refreshes at every expiry and keeps the captured balance', async context => {
    const { zhipuStatusAdapter, buildZhipuUsageSummary } = await loadZhipu();
    const capturedAt = CAPTURED_AT;
    const activeExpiry = capturedAt + 5_000;
    const queuedExpiry = capturedAt + 10_000;
    const resetAt = capturedAt + 3_600_000;
    const orders = [
        { inUse: true, totalQuota: 3, usedQuota: 1, expireTime: activeExpiry },
        { inUse: false, totalQuota: 10, usedQuota: 0, expireTime: queuedExpiry },
        { inUse: true, totalQuota: 100, usedQuota: 0, expireTime: capturedAt },
        { inUse: false, totalQuota: 200, usedQuota: 0, expireTime: capturedAt - 1 }
    ];
    let includePackWithoutExpiry = false;
    let now = capturedAt;
    context.mock.method(Date, 'now', () => now);
    respond = url => {
        if (url.endsWith('/quota/limit')) {
            return Response.json({
                ...LIMITS,
                data: { limits: [{ ...LIMITS.data.limits[0], percentage: 100, nextResetTime: resetAt }] }
            });
        }
        if (url.endsWith('/query-customer-account-report')) {
            return Response.json({ ...ACCOUNT, data: { balance: 0 } });
        }
        return Response.json({
            ...BOOSTER_ORDERS_RESPONSE,
            data: includePackWithoutExpiry ? [...orders, { inUse: false, totalQuota: 1, usedQuota: 0 }] : orders
        });
    };
    const snapshot = await zhipuStatusAdapter.query('fixture-key');
    assert.equal(zhipuStatusAdapter.summary(snapshot), '0% (12)');
    assert.deepEqual(
        zhipuStatusAdapter.tables(snapshot)[1]?.rows.map(row => row[2]),
        [formatCredit(2)]
    );
    const hints = zhipuStatusAdapter.refreshHints?.(snapshot, capturedAt) ?? [];
    assert.deepEqual(
        [...hints].sort((a, b) => a - b),
        [activeExpiry, queuedExpiry, resetAt]
    );

    now = activeExpiry;
    assert.equal(zhipuStatusAdapter.summary(snapshot), '0% (10)');
    assert.equal(zhipuStatusAdapter.tables(snapshot).length, 1);
    now = queuedExpiry;
    assert.equal(zhipuStatusAdapter.summary(snapshot), '0%');
    assert.equal(buildZhipuUsageSummary(snapshot), '0% 12 credits');
    const afterExpiry = await zhipuStatusAdapter.query('fixture-key');
    assert.equal(zhipuStatusAdapter.summary(afterExpiry), '0%');
    assert.deepEqual(zhipuStatusAdapter.refreshHints?.(afterExpiry, now), [resetAt]);

    now = capturedAt;
    includePackWithoutExpiry = true;
    const mixed = await zhipuStatusAdapter.query('fixture-key');
    now = queuedExpiry;
    assert.equal(zhipuStatusAdapter.summary(mixed), '0% (1)');
});

test('redraws the cached status and tooltip after a booster expires even when refresh fails', async context => {
    const { zhipuStatusAdapter, ProviderQuotaStatusBar } = await loadZhipu();
    const queriedAt = CAPTURED_AT;
    const expiresAtMs = queriedAt + 10_000;
    const queuedExpiry = queriedAt + 20_000;
    let now = queriedAt;
    context.mock.method(Date, 'now', () => now);
    context.mock.timers.enable({ apis: ['setInterval'] });
    const data: ZhipuStatusData = {
        limits: [{ type: 'CREDIT_LIMIT', unit: 6, percentage: 100 }],
        boosterOrders: [{ productName: '10k 积分加油包', totalQuota: 10, remainingQuota: 5, expiresAtMs }],
        boosterRemainingQuota: 12,
        boosterBalances: [
            { remainingQuota: 5, expiresAtMs },
            { remainingQuota: 7, expiresAtMs: queuedExpiry }
        ]
    };
    let queries = 0;
    class StatusProbe extends ProviderQuotaStatusBar<ZhipuStatusData> {
        constructor() {
            super({
                config: {
                    id: 'zhipu-test',
                    name: 'Zhipu Test',
                    refreshCommand: 'zhipu-test.refresh',
                    apiKeyProvider: 'zhipu',
                    cacheKeyPrefix: 'zhipu-test',
                    logPrefix: 'zhipu-test',
                    icon: '$(info)',
                    priority: 1,
                    alignment: 2
                },
                adapter: {
                    ...zhipuStatusAdapter,
                    async query() {
                        queries++;
                        if (queries > 1) {
                            throw new Error('offline');
                        }
                        return data;
                    }
                },
                title: () => 'Zhipu quota'
            });
            const store = new Map<string, unknown>();
            this.context = {
                globalState: {
                    get: (key: string) => store.get(key),
                    update: async (key: string, value: unknown) => {
                        store.set(key, value);
                    }
                }
            } as unknown as ExtensionContext;
            this.statusBarItem = { dispose() {} } as StatusBarItem;
            const startCacheTimer: () => void = Reflect.get(this, 'startCacheUpdateTimer');
            startCacheTimer.call(this);
        }

        run(): Promise<void> {
            return this.executeApiQuery(false);
        }

        get view(): { text: string; tooltip: string } {
            const item = this.statusBarItem!;
            return { text: item.text, tooltip: (item.tooltip as MarkdownString).value };
        }

        get canRefresh(): boolean {
            return this.shouldRefresh();
        }
    }
    const bar = new StatusProbe();
    try {
        await bar.run();
        assert.equal(bar.view.text, '$(info) 0% (12)');
        assert.match(bar.view.tooltip, /10k 积分加油包/);
        assert.match(bar.view.tooltip, /Available Credits/);
        assert.equal(bar.canRefresh, false);

        now = expiresAtMs;
        context.mock.timers.tick(10_000);
        assert.equal(bar.view.text, '$(info) 0% (7)');
        assert.doesNotMatch(bar.view.tooltip, /10k 积分加油包/);
        assert.doesNotMatch(bar.view.tooltip, /Available Credits/);
        assert.equal(queries, 1, 'local redraw must not issue a request');
        assert.equal(bar.canRefresh, true);

        await bar.run();
        assert.equal(queries, 2);
        now = queuedExpiry;
        context.mock.timers.tick(10_000);
        assert.equal(bar.view.text, '$(info) 0%');
        assert.doesNotMatch(bar.view.tooltip, /10k 积分加油包/);
        assert.doesNotMatch(bar.view.tooltip, /Available Credits/);
        assert.equal(queries, 2);
        assert.equal(data.boosterRemainingQuota, 12, 'redrawing must not rewrite the captured balance');
    } finally {
        bar.dispose();
    }
});

test('treats failed booster queries as absent data until the next success', async () => {
    const { queryZhipuQuota, zhipuStatusAdapter } = await loadZhipu();
    for (const boosterResponse of [
        () => Response.json({ ...BOOSTER_ORDERS_RESPONSE, data: [] }),
        () => Response.json({ ...BOOSTER_ORDERS_RESPONSE, data: null }),
        () => Response.json({ code: 200, success: true }),
        () => Response.json({ ...BOOSTER_ORDERS_RESPONSE, data: [null, {}] }),
        () => Response.json({ ...BOOSTER_ORDERS_RESPONSE, data: {} }),
        () => new Response('{}', { status: 503 })
    ]) {
        respond = url => {
            if (url.endsWith('/quota/limit')) {
                return Response.json({ ...LIMITS, data: { limits: [{ ...LIMITS.data.limits[0], percentage: 100 }] } });
            }
            if (url.endsWith('/query-customer-account-report')) {
                return Response.json({ ...ACCOUNT, data: { balance: 0 } });
            }
            return boosterResponse();
        };
        const snapshot = await zhipuStatusAdapter.query('fixture-key');
        const panel = await queryZhipuQuota('fixture-key', undefined, 'now');
        assert.equal(zhipuStatusAdapter.summary(snapshot), '0%');
        assert.deepEqual(zhipuStatusAdapter.details?.(snapshot), []);
        assert.deepEqual(panel.details ?? [], []);
        assert.equal(zhipuStatusAdapter.tables(snapshot).length, 1);
    }

    respond = url => {
        if (url.endsWith('/quota/limit')) {
            return Response.json({ ...LIMITS, data: { limits: [{ ...LIMITS.data.limits[0], percentage: 100 }] } });
        }
        if (url.endsWith('/query-customer-account-report')) {
            return Response.json({ ...ACCOUNT, data: { balance: 0 } });
        }
        return Response.json(BOOSTER_ORDERS_RESPONSE);
    };
    const recovered = await zhipuStatusAdapter.query('fixture-key');
    assert.equal(zhipuStatusAdapter.summary(recovered), `0% (${formatNumber(39650)})`);
    assert.equal(zhipuStatusAdapter.tables(recovered).length, 2);
});

test('keeps fractional and overused quota consistent in summaries and detail tables', async () => {
    const { queryZhipuQuota, zhipuStatusAdapter } = await loadZhipu();
    const windows = [99.9, 120].map((percentage, index) => ({ ...LIMITS.data.limits[index], percentage }));
    respond = url => {
        if (url.endsWith('/quota/limit')) {
            return Response.json({ ...LIMITS, data: { limits: windows } });
        }
        if (url.endsWith('/query-customer-account-report')) {
            return Response.json({ ...ACCOUNT, data: { balance: 0 } });
        }
        return Response.json({ ...BOOSTER_ORDERS_RESPONSE, data: [] });
    };
    const snapshot = await zhipuStatusAdapter.query('fixture-key');
    const panel = await queryZhipuQuota('fixture-key', undefined, 'now');
    assert.equal(zhipuStatusAdapter.summary(snapshot), '0.1% (0%)');
    assert.equal(panel.summary, '0.1% (0%)');
    assert.deepEqual(
        zhipuStatusAdapter.tables(snapshot)[0]?.rows.map(row => row[2]),
        ['0.1%', '0%']
    );
    assert.deepEqual(
        panel.tables?.[0]?.rows.map(row => row[2]),
        ['0.1%', '0%']
    );

    windows[0].percentage = 99.999;
    windows[1].percentage = -5;
    const smallRemaining = await zhipuStatusAdapter.query('fixture-key');
    const positiveBooster = { ...smallRemaining, boosterBalances: [{ remainingQuota: 5 }] };
    assert.equal(zhipuStatusAdapter.summary(positiveBooster), '<0.01% (100%)');
    assert.deepEqual(
        zhipuStatusAdapter.tables(smallRemaining)[0]?.rows.map(row => row[2]),
        ['<0.01%', '100%']
    );
});

test('cancels slow booster orders without waiting for the default quota deadline', async context => {
    const { fetchZhipuUsage } = await loadZhipu();
    context.mock.timers.enable({ apis: ['setTimeout'] });
    let boosterSignal: AbortSignal | null | undefined;
    let resolveBody!: (body: string) => void;
    let markBodyRead!: () => void;
    const bodyRead = new Promise<void>(resolve => {
        markBodyRead = resolve;
    });
    respond = (url, { signal }) => {
        if (url.endsWith('/quota/limit')) {
            return Response.json(LIMITS);
        }
        if (url.endsWith('/query-customer-account-report')) {
            return Response.json(ACCOUNT);
        }
        const response = new Response();
        response.text = () =>
            new Promise<string>(resolve => {
                boosterSignal = signal;
                resolveBody = resolve;
                markBodyRead();
            });
        return response;
    };
    const pending = fetchZhipuUsage('fixture-key', undefined);
    await bodyRead;
    context.mock.timers.tick(3_000);
    assert.equal(boosterSignal?.aborted, true);
    const snapshot = await pending;
    resolveBody(JSON.stringify(BOOSTER_ORDERS_RESPONSE));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(
        snapshot.limits.map(limit => [limit.type, limit.unit, limit.percentage, limit.nextResetTime]),
        LIMITS.data.limits.map(limit => [limit.type, limit.unit, limit.percentage, limit.nextResetTime])
    );
    assert.equal(snapshot.account?.balance, ACCOUNT.data.balance);
    assert.equal(snapshot.boosterOrders, undefined);
    assert.equal(snapshot.boosterRemainingQuota, undefined);
});

test('does not round positive booster credits to zero or print invalid expiry text', async () => {
    const { fetchZhipuUsage, buildZhipuBoosterOrdersTable, buildZhipuStatusSummary } = await loadZhipu();
    respond = url => {
        if (url.endsWith('/quota/limit')) {
            return Response.json({ ...LIMITS, data: { limits: [{ ...LIMITS.data.limits[0], percentage: 100 }] } });
        }
        if (url.endsWith('/query-customer-account-report')) {
            return Response.json({ ...ACCOUNT, data: { balance: 0 } });
        }
        return Response.json({
            ...BOOSTER_ORDERS_RESPONSE,
            data: [
                {
                    inUse: true,
                    usedQuota: '29999.999999',
                    totalQuota: 30000,
                    expireTime: 'invalid | example\nextra row'
                },
                { inUse: false, usedQuota: -50, totalQuota: 100 },
                { inUse: false, usedQuota: 200, totalQuota: 100 }
            ]
        });
    };
    const snapshot = await fetchZhipuUsage('fixture-key', undefined);
    assert.equal(buildZhipuStatusSummary(snapshot), `0% (<${formatNumber(0.01)})`);
    assert.deepEqual(buildZhipuBoosterOrdersTable(snapshot.boosterOrders!).rows, [
        ['1', 'Booster pack', `<${formatCredit(0.1)}`, '-']
    ]);
});

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const NodeModule = require('node:module') as { prototype: { require: (id: string) => unknown } };

interface CapturedRequest {
    url: string;
    init: RequestInit;
    providerKey?: string;
}

const requests: CapturedRequest[] = [];
let respond: (url: string, init: RequestInit) => Response = () => new Response('{}', { status: 200 });

function stubModules(): () => void {
    const originalRequire = NodeModule.prototype.require;
    NodeModule.prototype.require = function (id: string): unknown {
        if (id === 'vscode') {
            return { env: { language: 'en' }, extensions: { getExtension: () => undefined } };
        }
        if (id.endsWith('/configManager')) {
            return {
                ConfigManager: {
                    fetchWithProxy: async (url: string, init: RequestInit, options?: { providerKey?: string }) => {
                        requests.push({ url, init, providerKey: options?.providerKey });
                        return respond(url, init);
                    }
                }
            };
        }
        if (id.endsWith('/logger') || id.endsWith('/statusLogger')) {
            const stub = { debug() {}, info() {}, warn() {}, error() {}, trace() {} };
            return { Logger: stub, StatusLogger: stub };
        }
        return originalRequire.call(this, id);
    };
    return () => {
        NodeModule.prototype.require = originalRequire;
    };
}

const SAMPLE = {
    schema_version: 1,
    observed_at_ms: 1767196800000,
    plan: {
        state: 'known',
        family: 'token',
        name: 'Token-Plus',
        subscription: { id: '1', expires_at_ms: 1769875200000 }
    },
    quota: {
        state: 'known',
        allowed: true,
        reason: null,
        windows: [],
        credit_buckets: [
            {
                type: 'subscription',
                total: '1600000000',
                remaining: '983000000',
                used_percent: 38.5625,
                resets_at_ms: null,
                expires_at_ms: 1769875200000
            }
        ]
    }
};

const ACCOUNT_SAMPLE = {
    object: 'account',
    type: 'prepaid',
    balance: 12.5,
    total_cash_balance: 100,
    total_voucher_balance: 6
};

test('queries the Step Plan usage endpoint with the configured key', async () => {
    const restore = stubModules();
    try {
        const { fetchStepFunPlanUsage, queryStepFunQuota } = await import('./stepfun');
        respond = () => new Response(JSON.stringify(SAMPLE), { status: 200 });

        const usage = await fetchStepFunPlanUsage('secret-key');
        assert.equal(requests.length, 1);
        assert.equal(requests[0].url, 'https://api.stepfun.com/step_plan/v1/usage');
        assert.equal(requests[0].init.method, 'GET');
        assert.equal(requests[0].providerKey, 'stepfun');
        const headers = new Headers(requests[0].init.headers);
        assert.equal(headers.get('authorization'), 'Bearer secret-key');
        assert.match(headers.get('user-agent') ?? '', /^GCMP-StepFun\//);
        assert.equal(usage.planName, 'Token-Plus');
        assert.equal(usage.creditBuckets.length, 1);
        assert.equal(usage.creditBuckets[0].remaining, 983000000);

        const result = await queryStepFunQuota('secret-key', '2026/01/01 00:00:00');
        assert.equal(result.metricType, 'usage');
        assert.equal(result.summary, '61.4%');
        assert.equal(result.lastUpdated, '2026/01/01 00:00:00');
        const table = result.tables?.[0];
        assert.deepEqual(table?.columns, ['Window', 'Quota', 'Remaining', 'Reset Time']);
        assert.deepEqual(table?.rows[0].slice(0, 3), ['Plan quota', '1,600M', '983M']);
        assert.match(table?.rows[0][3] ?? '', /^\d{2}-\d{2} \d{2}:\d{2}$/);
        assert.equal(table?.details, undefined);
    } finally {
        restore();
    }
});

test('reports unauthorized Step Plan queries without leaking the key', async () => {
    const restore = stubModules();
    try {
        const { fetchStepFunPlanUsage } = await import('./stepfun');
        respond = () =>
            new Response(JSON.stringify({ error: { message: 'Incorrect API key provided' } }), { status: 401 });

        await assert.rejects(fetchStepFunPlanUsage('secret-key'), (error: Error) => {
            assert.match(error.message, /Step Plan quota query failed/);
            assert.equal(error.message.includes('secret-key'), false);
            return true;
        });
    } finally {
        restore();
    }
});

test('rejects successful responses without credit buckets and malformed JSON', async () => {
    const restore = stubModules();
    try {
        const { fetchStepFunPlanUsage } = await import('./stepfun');
        respond = () => new Response(JSON.stringify({ plan: { state: 'known' }, quota: { credit_buckets: [] } }));
        await assert.rejects(fetchStepFunPlanUsage('key'), /No Step Plan quota data was returned/);

        respond = () => new Response('<html>gateway error</html>', { status: 200 });
        await assert.rejects(fetchStepFunPlanUsage('key'), /not valid JSON/);
    } finally {
        restore();
    }
});

test('keeps an explicit Step Plan restriction without credit buckets even if the balance query fails', async context => {
    context.after(stubModules());
    const { queryStepFunQuota } = await import('./stepfun');
    const blocked = { quota: { allowed: false, reason: 'quota_exhausted', credit_buckets: [] } };
    for (const withBalance of [true, false]) {
        respond = url =>
            !url.endsWith('/accounts') ? Response.json(blocked)
            : withBalance ? Response.json(ACCOUNT_SAMPLE)
            : new Response('{}', { status: 403 });

        const result = await queryStepFunQuota('key', 'ts');
        assert.deepEqual(result.details, ['Calls are currently blocked: quota_exhausted']);
        assert.equal(result.summary, withBalance ? '¥12.50' : '-');
        assert.equal(result.metricType, withBalance ? 'balance' : 'usage');
        assert.deepEqual(
            result.tables?.map(table => table.columns[0]),
            withBalance ? ['Recharge'] : []
        );
    }
});

test('queries the platform account endpoint for the account balance', async () => {
    const restore = stubModules();
    try {
        const { fetchStepFunAccountBalance } = await import('./stepfun');
        requests.length = 0;
        respond = () => new Response(JSON.stringify(ACCOUNT_SAMPLE), { status: 200 });

        const account = await fetchStepFunAccountBalance('secret-key');
        assert.equal(requests.length, 1);
        assert.equal(requests[0].url, 'https://api.stepfun.com/v1/accounts');
        assert.equal(requests[0].init.method, 'GET');
        const headers = new Headers(requests[0].init.headers);
        assert.equal(headers.get('authorization'), 'Bearer secret-key');
        assert.deepEqual(account, {
            type: 'prepaid',
            balance: 12.5,
            totalCashBalance: 100,
            totalVoucherBalance: 6
        });
    } finally {
        restore();
    }
});

test('combines plan usage and account balance in one snapshot', async () => {
    const restore = stubModules();
    try {
        const { fetchStepFunUsage, queryStepFunQuota } = await import('./stepfun');
        respond = url =>
            new Response(JSON.stringify(url.endsWith('/accounts') ? ACCOUNT_SAMPLE : SAMPLE), { status: 200 });

        const snapshot = await fetchStepFunUsage('key');
        assert.equal(snapshot.plan?.planName, 'Token-Plus');
        assert.equal(snapshot.account?.balance, 12.5);

        const result = await queryStepFunQuota('key', 'ts');
        assert.equal(result.metricType, 'usage');
        assert.equal(result.summary, '61.4% ¥12.50');
        assert.equal(result.tables?.length, 2);
        assert.equal(result.tables?.[1].rows[0][2], '¥12.50');
        assert.deepEqual(result.details, ['Plan: Token-Plus']);
    } finally {
        restore();
    }
});

test('applies the Zhipu-style rules for zero and negative balances', async () => {
    const restore = stubModules();
    try {
        const { queryStepFunQuota } = await import('./stepfun');
        const zeroAccount = {
            object: 'account',
            type: 'postpaid',
            balance: 0,
            total_cash_balance: 0,
            total_voucher_balance: 0
        };
        respond = url =>
            new Response(JSON.stringify(url.endsWith('/accounts') ? zeroAccount : SAMPLE), { status: 200 });

        const zeroResult = await queryStepFunQuota('key', 'ts');
        assert.equal(zeroResult.summary, '61.4% ¥0.00');
        assert.equal(zeroResult.tables?.length, 1);

        respond = url =>
            new Response(JSON.stringify(url.endsWith('/accounts') ? { ...zeroAccount, balance: -3 } : SAMPLE), {
                status: 200
            });
        const negativeResult = await queryStepFunQuota('key', 'ts');
        assert.equal(negativeResult.summary, '61.4%');
        assert.equal(negativeResult.tables?.length, 2);
        assert.equal(negativeResult.tables?.[1].rows[0][2], '¥-3.00');

        respond = url =>
            url.endsWith('/accounts') ?
                new Response(JSON.stringify(zeroAccount), { status: 200 })
            :   new Response('{}', { status: 401 });
        const balanceOnly = await queryStepFunQuota('key', 'ts');
        assert.equal(balanceOnly.metricType, 'balance');
        assert.equal(balanceOnly.summary, '¥0.00');
        assert.equal(balanceOnly.tables?.length, 0);
        assert.deepEqual(balanceOnly.details ?? [], []);
    } finally {
        restore();
    }
});

test('falls back to the account balance when Step Plan is unavailable', async () => {
    const restore = stubModules();
    try {
        const { fetchStepFunUsage, queryStepFunQuota } = await import('./stepfun');
        respond = url =>
            url.endsWith('/accounts') ?
                new Response(JSON.stringify(ACCOUNT_SAMPLE), { status: 200 })
            :   new Response(JSON.stringify({ error: { message: 'Incorrect API key provided' } }), { status: 401 });

        const snapshot = await fetchStepFunUsage('key');
        assert.equal(snapshot.plan, undefined);
        assert.equal(snapshot.account?.balance, 12.5);

        const result = await queryStepFunQuota('key', 'ts');
        assert.equal(result.metricType, 'balance');
        assert.equal(result.summary, '¥12.50');
        assert.equal(result.tables?.[0].columns[0], 'Recharge');
    } finally {
        restore();
    }
});

test('keeps plan usage when the account query is unauthorized', async () => {
    const restore = stubModules();
    try {
        const { fetchStepFunUsage, queryStepFunQuota } = await import('./stepfun');
        respond = url =>
            url.endsWith('/accounts') ?
                new Response('{}', { status: 403 })
            :   new Response(JSON.stringify(SAMPLE), { status: 200 });

        const snapshot = await fetchStepFunUsage('key');
        assert.equal(snapshot.account, undefined);
        assert.equal(snapshot.plan?.creditBuckets.length, 1);

        const result = await queryStepFunQuota('key', 'ts');
        assert.equal(result.metricType, 'usage');
        assert.equal(result.summary, '61.4%');
        assert.equal(result.tables?.length, 1);
    } finally {
        restore();
    }
});

test('keeps Step Plan usage when the account response body stalls after headers', async context => {
    context.after(stubModules());
    const { fetchStepFunUsage } = await import('./stepfun');
    context.mock.timers.enable({ apis: ['setTimeout'] });

    let accountSignal: AbortSignal | null | undefined;
    let onBodyRead!: () => void;
    const bodyRead = new Promise<void>(resolve => {
        onBodyRead = resolve;
    });
    respond = (url, { signal }) => {
        if (!url.endsWith('/accounts')) {
            return new Response(JSON.stringify(SAMPLE));
        }
        const response = new Response();
        response.text = () =>
            new Promise<string>((_resolve, reject) => {
                accountSignal = signal;
                signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
                onBodyRead();
            });
        return response;
    };

    const pending = fetchStepFunUsage('key');
    await bodyRead;
    context.mock.timers.tick(10_000);
    assert.equal(accountSignal?.aborted, true);
    const snapshot = await pending;
    assert.equal(snapshot.plan?.planName, 'Token-Plus');
    assert.equal(snapshot.account, undefined);
});

test('rejects the combined snapshot only when both sources fail', async () => {
    const restore = stubModules();
    try {
        const { fetchStepFunUsage } = await import('./stepfun');
        respond = () =>
            new Response(JSON.stringify({ error: { message: 'Incorrect API key provided' } }), { status: 401 });

        await assert.rejects(fetchStepFunUsage('key'), /Step Plan quota query failed/);
    } finally {
        restore();
    }
});

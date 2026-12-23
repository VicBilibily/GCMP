import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
let credential: { accessKeyId: string; secretAccessKey: string } | undefined;

const CREDENTIAL = { accessKeyId: 'AKID-TEST', secretAccessKey: 'SECRET-TEST' };

const USAGE_RESULT = {
    PlanType: 'medium',
    AFPDaily: { Quota: 500, Used: 500, SubscribeTime: 1, ResetTime: 2 },
    AFPFiveHour: { Quota: 1000, Used: 0, SubscribeTime: 1767182400000, ResetTime: 1767200400000 },
    AFPWeekly: { Quota: 10000, Used: 2500 },
    AFPMonthly: { Quota: 100000, Used: 66200 }
};

const PLAN_RESULT = {
    PlanType: 'medium',
    Status: 'active',
    StartTime: '2026-01-01T00:00:00Z',
    EndTime: '2026-12-31T00:00:00',
    AutoRenew: true
};

const ACCOUNT_RESULT = {
    AccountID: 210012345,
    Currency: 'CNY',
    AvailableBalance: '4.09',
    CashBalance: '4.09',
    ArrearsBalance: '0.00',
    CreditLimit: '0',
    FreezeAmount: '0'
};

const EXPECTED_URLS: Record<string, string> = {
    GetAFPUsage: 'https://ark.cn-beijing.volcengineapi.com/?Action=GetAFPUsage&Version=2024-01-01',
    GetPersonalPlan: 'https://ark.cn-beijing.volcengineapi.com/?Action=GetPersonalPlan&Version=2024-01-01',
    QueryBalanceAcct: 'https://billing.volcengineapi.com/?Action=QueryBalanceAcct&Version=2022-01-01'
};

function actionOf(url: string): string {
    return new URL(url).searchParams.get('Action') ?? '';
}

function jsonResponse(payload: unknown, status = 200): Response {
    return new Response(JSON.stringify(payload), { status });
}

function apiResult(result: unknown): Response {
    return jsonResponse({ ResponseMetadata: { RequestId: 'req-1' }, Result: result });
}

function apiErrorResponse(code: string, message: string, status: number): Response {
    return jsonResponse({ ResponseMetadata: { RequestId: 'req-1', Error: { Code: code, Message: message } } }, status);
}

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
        if (id.endsWith('/volcengineQuotaCredential')) {
            return { VolcengineQuotaCredentialManager: { getCredential: async () => credential } };
        }
        return originalRequire.call(this, id);
    };
    return () => {
        NodeModule.prototype.require = originalRequire;
    };
}

function respondAllOk(): (url: string) => Response {
    return url => {
        switch (actionOf(url)) {
            case 'GetAFPUsage':
                return apiResult(USAGE_RESULT);
            case 'GetPersonalPlan':
                return apiResult(PLAN_RESULT);
            case 'QueryBalanceAcct':
                return apiResult(ACCOUNT_RESULT);
            default:
                throw new Error(`unexpected Action: ${url}`);
        }
    };
}

test('fetchVolcengineUsage signs and sends all three Volcengine API requests', async () => {
    const restore = stubModules();
    try {
        requests.length = 0;
        respond = respondAllOk();
        const { fetchVolcengineUsage } = await import('./volcengine');
        const snapshot = await fetchVolcengineUsage(CREDENTIAL);

        assert.equal(requests.length, 3);
        const byAction = new Map(requests.map(request => [actionOf(request.url), request]));
        assert.deepEqual([...byAction.keys()].sort(), ['GetAFPUsage', 'GetPersonalPlan', 'QueryBalanceAcct']);

        for (const [action, expectedUrl] of Object.entries(EXPECTED_URLS)) {
            const request = byAction.get(action);
            assert.ok(request, action);
            assert.equal(request.url, expectedUrl);
            assert.equal(request.providerKey, 'volcengine');
            assert.equal(request.init.method, 'POST');
            const headers = new Headers(request.init.headers);
            assert.match(headers.get('x-date') ?? '', /^\d{8}T\d{6}Z$/);
            assert.equal(
                headers.get('x-content-sha256'),
                createHash('sha256').update(String(request.init.body)).digest('hex')
            );
            assert.ok((headers.get('authorization') ?? '').startsWith('HMAC-SHA256 Credential=AKID-TEST/'));
            assert.ok(
                (headers.get('authorization') ?? '').includes(
                    'SignedHeaders=content-type;host;x-content-sha256;x-date, Signature='
                )
            );
            assert.match(headers.get('user-agent') ?? '', /^GCMP-Volcengine\//);
        }
        assert.equal(byAction.get('GetPersonalPlan')?.init.body, '{"Plan":"AgentPlan"}');
        assert.equal(byAction.get('GetAFPUsage')?.init.body, '{}');
        assert.equal(byAction.get('QueryBalanceAcct')?.init.body, '{}');

        assert.equal(snapshot.plan?.planType, 'medium');
        assert.equal(snapshot.usage?.fiveHour?.quota, 1000);
        assert.equal(snapshot.usage?.weekly?.quota, 10000);
        assert.equal(snapshot.usage?.monthly?.quota, 100000);
        assert.equal(snapshot.usage?.monthly?.used, 66200);
        assert.equal(snapshot.account?.availableBalance, 4.09);
        assert.equal(snapshot.account?.accountId, 210012345);
    } finally {
        restore();
    }
});

test('fetchVolcengineUsage tolerates a failed QueryBalanceAcct (403 AccessDenied) and keeps usage', async () => {
    const restore = stubModules();
    try {
        respond = url => {
            if (actionOf(url) === 'QueryBalanceAcct') {
                return apiErrorResponse('AccessDenied', 'Access is denied.', 403);
            }
            return actionOf(url) === 'GetPersonalPlan' ? apiResult(PLAN_RESULT) : apiResult(USAGE_RESULT);
        };
        const { fetchVolcengineUsage } = await import('./volcengine');
        const snapshot = await fetchVolcengineUsage(CREDENTIAL);

        assert.equal(snapshot.account, undefined);
        assert.equal(snapshot.usage?.monthly?.quota, 100000);
        assert.equal(snapshot.plan?.planType, 'medium');
    } finally {
        restore();
    }
});

test('fetchVolcengineUsage omits the plan for ResourceNotFound.Plan instead of throwing', async () => {
    const restore = stubModules();
    try {
        respond = url => {
            if (actionOf(url) === 'GetPersonalPlan') {
                return apiErrorResponse('ResourceNotFound.Plan', 'The specified plan does not exist.', 404);
            }
            return actionOf(url) === 'QueryBalanceAcct' ? apiResult(ACCOUNT_RESULT) : apiResult(USAGE_RESULT);
        };
        const { fetchVolcenginePersonalPlan, fetchVolcengineUsage } = await import('./volcengine');

        const snapshot = await fetchVolcengineUsage(CREDENTIAL);
        assert.equal(snapshot.plan, undefined);
        assert.equal(snapshot.usage?.monthly?.quota, 100000);
        assert.equal(snapshot.account?.availableBalance, 4.09);

        assert.equal(await fetchVolcenginePersonalPlan(CREDENTIAL), undefined);
    } finally {
        restore();
    }
});

test('fetchVolcengineUsage throws the usage error when all three queries fail, without leaking the secret', async () => {
    const restore = stubModules();
    try {
        respond = () => jsonResponse({ ResponseMetadata: { RequestId: 'req-1' } }, 500);
        const { fetchVolcengineUsage } = await import('./volcengine');

        await assert.rejects(fetchVolcengineUsage(CREDENTIAL), (error: Error) => {
            assert.match(error.message, /GetAFPUsage failed with HTTP 500/);
            assert.equal(error.message.includes(CREDENTIAL.secretAccessKey), false);
            return true;
        });

        respond = () => apiErrorResponse('AccessDenied', 'Access is denied.', 403);
        await assert.rejects(fetchVolcengineUsage(CREDENTIAL), (error: Error) => {
            assert.match(error.message, /AccessDenied/);
            assert.equal(error.message.includes(CREDENTIAL.secretAccessKey), false);
            assert.equal(error.message.includes(CREDENTIAL.accessKeyId), false);
            return true;
        });
    } finally {
        restore();
    }
});

test('rejects non-JSON responses and responses without a Result', async () => {
    const restore = stubModules();
    try {
        const { fetchVolcengineAfpUsage } = await import('./volcengine');

        respond = () => new Response('<html>gateway error</html>', { status: 200 });
        await assert.rejects(fetchVolcengineAfpUsage(CREDENTIAL), /not valid JSON/);

        respond = () => jsonResponse({ ResponseMetadata: { RequestId: 'req-1' } });
        await assert.rejects(fetchVolcengineAfpUsage(CREDENTIAL), /no Result/);
    } finally {
        restore();
    }
});

function sampleSnapshot() {
    return {
        plan: { planType: 'medium', status: 'active', endTime: '2026-12-31T00:00:00', autoRenew: true },
        usage: {
            planType: 'medium',
            fiveHour: { quota: 1000, used: 0 },
            weekly: { quota: 10000, used: 2500 },
            monthly: { quota: 100000, used: 66200 }
        },
        account: { accountId: 210012345, currency: 'CNY', availableBalance: 4.09, cashBalance: 4.09 }
    };
}

test('formatVolcengineUsage builds the usage tables, summary and plan details', async () => {
    const restore = stubModules();
    try {
        const { formatVolcengineUsage } = await import('./volcengine');
        const result = formatVolcengineUsage(sampleSnapshot(), '2026/01/01 00:00:00');

        assert.equal(result.metricType, 'usage');
        assert.equal(result.summary, '33.8% (100%) ¥4.09');
        assert.equal(result.lastUpdated, '2026/01/01 00:00:00');
        assert.equal(result.tables?.length, 2);
        assert.deepEqual(result.tables?.[0].columns, ['Window', 'Quota', 'Remaining', 'Reset Time']);
        assert.equal(result.tables?.[0].rows.length, 3);
        assert.equal(result.tables?.[0].rows[0][0], 'Every 5 Hours');
        assert.equal(result.tables?.[0].rows[2][0], 'Monthly quota');
        assert.equal(result.tables?.[0].rows[2][2], '33,800');
        assert.equal(result.tables?.[1].columns[0], 'Available');
        assert.equal(result.tables?.[1].rows[0][0], '¥4.09');
        assert.deepEqual(result.details, [
            'Plan tier: medium',
            'Plan status: active',
            'Subscription expires: 2026-12-31 00:00',
            'Auto renew: Yes'
        ]);
    } finally {
        restore();
    }
});

test('formatVolcengineUsage falls back to the balance metric when there is no usage', async () => {
    const restore = stubModules();
    try {
        const { formatVolcengineUsage } = await import('./volcengine');
        const result = formatVolcengineUsage({ account: { availableBalance: 4.09 } }, 'ts');

        assert.equal(result.metricType, 'balance');
        assert.equal(result.summary, '¥4.09');
        assert.equal(result.tables?.length, 1);
        assert.equal(result.tables?.[0].columns[0], 'Available');
        assert.deepEqual(result.details, []);
    } finally {
        restore();
    }
});

test('queryVolcengineQuota reads the stored credential and queries all three endpoints', async () => {
    const restore = stubModules();
    try {
        credential = { ...CREDENTIAL };
        requests.length = 0;
        respond = respondAllOk();
        const { queryVolcengineQuota } = await import('./volcengine');

        const result = await queryVolcengineQuota('2026/01/01 00:00:00');
        assert.equal(requests.length, 3);
        assert.equal(result.metricType, 'usage');
        assert.equal(result.summary, '33.8% (100%) ¥4.09');
        assert.equal(result.lastUpdated, '2026/01/01 00:00:00');

        credential = undefined;
        await assert.rejects(queryVolcengineQuota('ts'), /not configured/i);
    } finally {
        credential = undefined;
        restore();
    }
});

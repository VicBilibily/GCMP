import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

import type { StepFunUsageSnapshot } from './providers/stepfun';

const require = createRequire(import.meta.url);
const NodeModule = require('node:module') as { prototype: { require(id: string): unknown } };

function sampleSnapshot(): StepFunUsageSnapshot {
    return {
        plan: {
            planName: 'Token-Plus-月付-官方原价',
            planState: 'known',
            planFamily: 'token',
            allowed: true,
            creditBuckets: [
                {
                    type: 'subscription',
                    total: 1600000000,
                    remaining: 983000000,
                    usedPercent: 38.5625,
                    expiresAtMs: 1769875200000
                }
            ],
            expiresAtMs: 1769875200000,
            observedAtMs: 1767196800000
        },
        account: { type: 'prepaid', balance: 12.5, totalCashBalance: 100, totalVoucherBalance: 6 }
    };
}

test('StepFun Step Plan usage and account balance are cached as one sanitized status snapshot', async () => {
    const originalRequire = NodeModule.prototype.require;
    const snapshot = sampleSnapshot();
    NodeModule.prototype.require = function (id: string): unknown {
        if (id.endsWith('/providers/stepfun')) {
            return { fetchStepFunUsage: async () => snapshot };
        }
        if (id.endsWith('/l10n')) {
            return { t: (english: string) => english };
        }
        return originalRequire.call(this, id);
    };

    try {
        const { cacheRequestBalance, getCachedRequestBalance } = await import('./requestBalance');
        const { stepfunStatusAdapter } = await import('./statusAdapters/stepfun');

        const data = await stepfunStatusAdapter.query('private-stepfun-key');
        cacheRequestBalance(
            'stepfun',
            'private-stepfun-key',
            [],
            Date.now(),
            stepfunStatusAdapter.requestStatus?.(data)
        );

        const cached = getCachedRequestBalance('stepfun', 'private-stepfun-key');
        assert.equal(cached?.statusSnapshots?.length, 1);
        const saved = cached?.statusSnapshots?.[0];
        assert.ok(saved?.provider === 'stepfun');
        assert.equal(JSON.stringify(cached).includes('private-stepfun-key'), false);

        snapshot.plan!.creditBuckets[0].remaining = 0;
        snapshot.account!.balance = 999;
        assert.deepEqual(saved.data, {
            plan: {
                planName: 'Token-Plus-月付-官方原价',
                planState: 'known',
                planFamily: 'token',
                allowed: true,
                creditBuckets: [
                    {
                        type: 'subscription',
                        total: 1600000000,
                        remaining: 983000000,
                        usedPercent: 38.5625,
                        expiresAtMs: 1769875200000
                    }
                ],
                expiresAtMs: 1769875200000,
                observedAtMs: 1767196800000
            },
            account: { type: 'prepaid', balance: 12.5, totalCashBalance: 100, totalVoucherBalance: 6 }
        });
    } finally {
        NodeModule.prototype.require = originalRequire;
    }
});

test('invalid StepFun snapshots are not persisted', async () => {
    const originalRequire = NodeModule.prototype.require;
    NodeModule.prototype.require = function (id: string): unknown {
        if (id.endsWith('/providers/stepfun')) {
            return { fetchStepFunUsage: async () => sampleSnapshot() };
        }
        if (id.endsWith('/l10n')) {
            return { t: (english: string) => english };
        }
        return originalRequire.call(this, id);
    };

    try {
        const { cacheRequestBalance, getCachedRequestBalance } = await import('./requestBalance');
        const { stepfunStatusAdapter } = await import('./statusAdapters/stepfun');

        const data = await stepfunStatusAdapter.query('invalid-stepfun-key');
        data.plan!.creditBuckets[0].total = Number.NaN;
        cacheRequestBalance(
            'stepfun',
            'invalid-stepfun-key',
            [],
            Date.now(),
            stepfunStatusAdapter.requestStatus?.(data)
        );

        assert.equal(getCachedRequestBalance('stepfun', 'invalid-stepfun-key'), undefined);
    } finally {
        NodeModule.prototype.require = originalRequire;
    }
});

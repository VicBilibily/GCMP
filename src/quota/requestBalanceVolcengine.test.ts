import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

import type { VolcengineStatusData } from './statusAdapters/volcengine';

const require = createRequire(import.meta.url);
const NodeModule = require('node:module') as { prototype: { require: (id: string) => unknown } };

function stubModules(): () => void {
    const originalRequire = NodeModule.prototype.require;
    NodeModule.prototype.require = function (id: string): unknown {
        if (id.endsWith('/l10n')) {
            return { t: (english: string) => english };
        }
        if (id.endsWith('/providers/volcengine')) {
            return {
                fetchVolcengineUsage: async () => {
                    throw new Error('unused in requestBalance test');
                }
            };
        }
        if (id.endsWith('/volcengineQuotaCredential')) {
            return { VolcengineQuotaCredentialManager: { getCredential: async () => undefined } };
        }
        if (id === 'vscode') {
            return { env: { language: 'en' }, extensions: { getExtension: () => undefined } };
        }
        return originalRequire.call(this, id);
    };
    return () => {
        NodeModule.prototype.require = originalRequire;
    };
}

function sampleData(): VolcengineStatusData {
    return {
        lastUpdated: '2026/12/23 04:15:52',
        plan: {
            planType: 'medium',
            status: 'active',
            startTime: '2026-01-01T00:00:00Z',
            endTime: '2026-12-31T00:00:00Z',
            autoRenew: true
        },
        usage: {
            planType: 'medium',
            fiveHour: { quota: 1000, used: 0, subscribeTime: 1767182400000, resetTime: 1767200400000 },
            weekly: { quota: 10000, used: 2500, subscribeTime: 1767182400000, resetTime: 1767782400000 },
            monthly: { quota: 100000, used: 66200, subscribeTime: 1764547200000, resetTime: 1767196800000 }
        },
        account: { accountId: 210012345, currency: 'CNY', availableBalance: 4.09, cashBalance: 4.09 }
    };
}

test('invalid volcengine status snapshots are not cached', async () => {
    const restore = stubModules();
    try {
        const { cacheAccountRequestBalance, getCachedRequestBalanceForRequest } = await import('./requestBalance');
        const { volcengineStatusAdapter } = await import('./statusAdapters/volcengine');

        const data = sampleData();
        data.usage!.fiveHour!.quota = Number.NaN;
        cacheAccountRequestBalance(
            'volcengine',
            volcengineStatusAdapter.requestBalance?.(data) ?? [],
            Date.now(),
            volcengineStatusAdapter.requestStatus?.(data)
        );

        assert.equal(getCachedRequestBalanceForRequest('volcengine', 'c'.repeat(64)), undefined);
    } finally {
        restore();
    }
});

test('volcengine account snapshots are cached in the public bucket for any request hash', async () => {
    const restore = stubModules();
    try {
        const {
            cacheAccountRequestBalance,
            getCachedRequestBalance,
            getCachedRequestBalanceByKeyHash,
            getCachedRequestBalanceForRequest
        } = await import('./requestBalance');
        const { volcengineStatusAdapter } = await import('./statusAdapters/volcengine');

        const data = sampleData();
        const queriedAt = Date.now();
        const entries = volcengineStatusAdapter.requestBalance?.(data) ?? [];
        assert.deepEqual(entries, [{ id: 'volcengine', balance: 4.09, currency: 'CNY', paid: 4.09 }]);

        cacheAccountRequestBalance('volcengine', entries, queriedAt, volcengineStatusAdapter.requestStatus?.(data));

        const arbitraryHash = 'a'.repeat(64);
        const cached = getCachedRequestBalanceForRequest('volcengine', arbitraryHash);
        assert.ok(cached);
        assert.equal(cached.queriedAt, queriedAt);
        assert.deepEqual(cached.entries, entries);
        assert.equal(cached.statusSnapshots?.length, 1);

        const byHash = getCachedRequestBalanceByKeyHash('volcengine', 'b'.repeat(64));
        assert.ok(byHash);
        assert.equal(byHash.statusSnapshots?.[0].provider, 'volcengine');
        assert.ok(getCachedRequestBalance('volcengine', 'some-api-key'));

        const saved = cached.statusSnapshots?.[0];
        assert.ok(saved);
        assert.equal(saved.provider, 'volcengine');
        if (saved.provider !== 'volcengine') {
            throw new Error('unreachable');
        }
        assert.equal(saved.version, 1);
        assert.equal(saved.queriedAt, queriedAt);
        assert.equal(saved.data.plan?.planType, 'medium');
        assert.equal(saved.data.plan?.status, 'active');
        assert.equal(saved.data.plan?.autoRenew, true);
        assert.equal(saved.data.usage?.planType, 'medium');
        assert.deepEqual(saved.data.usage?.monthly, {
            quota: 100000,
            used: 66200,
            subscribeTime: 1764547200000,
            resetTime: 1767196800000
        });
        assert.deepEqual(saved.data.account, {
            accountId: 210012345,
            currency: 'CNY',
            availableBalance: 4.09,
            cashBalance: 4.09
        });
        assert.equal('lastUpdated' in saved.data, false);

        // The cached snapshot is a deep copy: mutating the source data must not change it.
        data.usage!.monthly!.used = 0;
        data.account!.availableBalance = 999;
        data.plan!.planType = 'changed';
        const again = getCachedRequestBalanceForRequest('volcengine', arbitraryHash);
        const againSnapshot = again?.statusSnapshots?.[0];
        assert.ok(againSnapshot);
        if (againSnapshot.provider !== 'volcengine') {
            throw new Error('unreachable');
        }
        assert.equal(againSnapshot.data.usage?.monthly?.used, 66200);
        assert.equal(againSnapshot.data.account?.availableBalance, 4.09);
        assert.equal(againSnapshot.data.plan?.planType, 'medium');
    } finally {
        restore();
    }
});

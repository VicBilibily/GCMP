import assert from 'node:assert/strict';
import test from 'node:test';

import {
    buildStepFunUsageSummary,
    computeStepFunRemainingPercent,
    computeStepFunUsedPercent,
    formatStepFunCredits,
    formatStepFunTimestamp,
    parseStepFunPlanUsage
} from './stepfunPlanUsage';

/** 官方文档示例响应 */
const OFFICIAL_SAMPLE = {
    schema_version: 1,
    observed_at_ms: 1767196800000,
    scope: 'personal_account',
    account: { id: '123456789012345678' },
    plan: {
        state: 'known',
        family: 'token',
        name: 'Token-Plus-月付-官方原价',
        subscription: { id: '123456', expires_at_ms: 1769875200000 }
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

test('parses the documented Step Plan usage response', () => {
    const parsed = parseStepFunPlanUsage(OFFICIAL_SAMPLE);

    assert.equal(parsed.kind, 'usage');
    assert.ok(parsed.kind === 'usage');
    assert.deepEqual(parsed.usage, {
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
    });
});

test('parses numeric credit fields and derives used percent when omitted', () => {
    const parsed = parseStepFunPlanUsage({
        plan: { state: 'known', name: 'Token-Max' },
        quota: {
            allowed: false,
            reason: 'quota_exhausted',
            credit_buckets: [
                { type: 'subscription', total: 800, remaining: 200, resets_at_ms: 1767196800000 },
                { type: 'addon', total: '1600', remaining: '-5' }
            ]
        }
    });

    assert.ok(parsed.kind === 'usage');
    assert.equal(parsed.usage.allowed, false);
    assert.equal(parsed.usage.reason, 'quota_exhausted');
    assert.equal(parsed.usage.expiresAtMs, undefined);
    assert.equal(parsed.usage.observedAtMs, undefined);
    assert.deepEqual(parsed.usage.creditBuckets, [
        { type: 'subscription', total: 800, remaining: 200, usedPercent: 75, resetsAtMs: 1767196800000 },
        { type: 'addon', total: 1600, remaining: 0, usedPercent: 100 }
    ]);
});

test('treats a missing quota block as an empty snapshot for the caller to report', () => {
    const parsed = parseStepFunPlanUsage({ plan: { state: 'unknown' }, quota: { credit_buckets: [] } });

    assert.ok(parsed.kind === 'usage');
    assert.equal(parsed.usage.creditBuckets.length, 0);
    assert.equal(parsed.usage.allowed, true);
    assert.equal(buildStepFunUsageSummary(parsed.usage), '-');
});

test('rejects malformed usage responses', () => {
    const invalidPayloads: Array<[string, unknown]> = [
        ['non-object payload', null],
        ['credit_buckets is not an array', { quota: { credit_buckets: {} } }],
        ['bucket is not an object', { quota: { credit_buckets: ['subscription'] } }],
        ['missing bucket type', { quota: { credit_buckets: [{ total: '1', remaining: '1' }] } }],
        ['missing total', { quota: { credit_buckets: [{ type: 'subscription', remaining: '1' }] } }],
        ['negative total', { quota: { credit_buckets: [{ type: 'subscription', total: -1, remaining: 0 }] } }],
        ['non-numeric remaining', { quota: { credit_buckets: [{ type: 'subscription', total: 1, remaining: 'x' }] } }]
    ];

    for (const [name, payload] of invalidPayloads) {
        const parsed = parseStepFunPlanUsage(payload);
        assert.equal(parsed.kind, 'invalid', name);
    }
});

test('weights remaining percent across credit buckets and clamps out-of-range values', () => {
    assert.equal(computeStepFunRemainingPercent({ creditBuckets: [] }), undefined);
    assert.equal(computeStepFunRemainingPercent({ creditBuckets: [{ total: 0, remaining: 10 }] }), undefined);
    assert.equal(
        computeStepFunRemainingPercent({
            creditBuckets: [
                { total: 400, remaining: 400 },
                { total: 1600, remaining: 0 }
            ]
        }),
        20
    );
    assert.equal(computeStepFunRemainingPercent({ creditBuckets: [{ total: 100, remaining: 300 }] }), 100);
    assert.equal(computeStepFunUsedPercent({ creditBuckets: [{ total: 100, remaining: 40 }] }), 60);
    assert.equal(computeStepFunUsedPercent({ creditBuckets: [] }), undefined);
});

test('formats the status bar summary with one decimal for fractional remaining percent', () => {
    assert.equal(buildStepFunUsageSummary({ creditBuckets: [{ total: 1600000000, remaining: 983000000 }] }), '61.4%');
    assert.equal(buildStepFunUsageSummary({ creditBuckets: [{ total: 100, remaining: 60 }] }), '60%');
    assert.equal(buildStepFunUsageSummary({ creditBuckets: [{ total: 1600000000, remaining: 1 }] }), '<0.1%');
    assert.equal(buildStepFunUsageSummary({ creditBuckets: [{ total: 1600000000, remaining: 0 }] }), '0%');
    assert.equal(buildStepFunUsageSummary({ creditBuckets: [] }), '-');
});

test('formats credits in millions like the official plan tiers', () => {
    assert.equal(formatStepFunCredits(1600000000), '1,600M');
    assert.equal(formatStepFunCredits(983000000), '983M');
    assert.equal(formatStepFunCredits(400000000), '400M');
    assert.equal(formatStepFunCredits(1500000), '1.5M');
    assert.equal(formatStepFunCredits(0), '0M');
    assert.equal(formatStepFunCredits(1), '<0.01M');
    assert.equal(formatStepFunCredits(4999), '<0.01M');
    assert.equal(formatStepFunCredits(5000), '0.01M');
    assert.equal(formatStepFunCredits(Number.NaN), '-');
});

test('formats timestamps in local time and tolerates missing values', () => {
    assert.equal(formatStepFunTimestamp(undefined), '-');
    assert.equal(formatStepFunTimestamp(Number.NaN), '-');
    assert.equal(formatStepFunTimestamp(new Date(2026, 0, 2, 3, 4).getTime()), '2026/01/02 03:04');
});

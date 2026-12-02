import assert from 'node:assert/strict';
import test from 'node:test';

import type { StepFunPlanUsageData } from './stepfunPlanUsage';
import type { StepFunAccountBalance } from './stepfunAccount';
import {
    buildStepFunBalanceTable,
    buildStepFunDetails,
    buildStepFunLimitsTable,
    buildStepFunSummary,
    getStepFunBucketLabel,
    type StepFunTranslate,
    type StepFunUsageSnapshot
} from './stepfunDisplay';

const t: StepFunTranslate = english => english;

function samplePlan(overrides: Partial<StepFunPlanUsageData> = {}): StepFunPlanUsageData {
    return {
        planName: 'Token-Plus',
        planState: 'known',
        planFamily: 'token',
        allowed: true,
        creditBuckets: [
            {
                type: 'subscription',
                total: 1600000000,
                remaining: 983000000,
                usedPercent: 38.5625,
                resetsAtMs: new Date(2026, 0, 5, 9, 30).getTime(),
                expiresAtMs: new Date(2026, 1, 1, 0, 0).getTime()
            }
        ],
        expiresAtMs: new Date(2026, 1, 1, 0, 0).getTime(),
        ...overrides
    };
}

test('quota rows prefer their own reset or expiry; only subscription quota inherits the plan expiry', () => {
    const plan = samplePlan();
    const quota = plan.creditBuckets[0];
    plan.creditBuckets.push(
        { ...quota, type: 'addon', resetsAtMs: undefined, expiresAtMs: 3000 },
        { ...quota, resetsAtMs: undefined, expiresAtMs: undefined },
        { ...quota, type: 'addon', resetsAtMs: undefined, expiresAtMs: undefined }
    );
    const table = buildStepFunLimitsTable(plan, t, date => String(date.getTime()));
    assert.deepEqual(table.columns, ['Window', 'Quota', 'Remaining', 'Reset Time']);
    assert.deepEqual(table.rows[0], ['Plan quota', '1,600M', '983M', String(quota.resetsAtMs)]);
    assert.deepEqual(
        table.rows.slice(1).map(row => row[3]),
        ['3000', String(plan.expiresAtMs), '-']
    );
    assert.equal(table.details, undefined);
    assert.deepEqual(buildStepFunDetails({ plan }, t), []);
    assert.deepEqual(buildStepFunDetails({ plan: samplePlan({ creditBuckets: [] }) }, t), [
        'Subscription expires: 2026/02/01 00:00'
    ]);
});

test('unknown bucket types stay verbatim', () => {
    assert.equal(getStepFunBucketLabel('addon', t), 'Top-up pack');
    assert.equal(getStepFunBucketLabel('voucher', t), 'voucher');
    assert.equal(
        getStepFunBucketLabel('subscription', (en, zh) => zh),
        '套餐额度'
    );
});

test('balance table is hidden when nothing is spendable or owed', () => {
    const empty: StepFunAccountBalance = { balance: 0 };
    assert.equal(buildStepFunBalanceTable(empty, t), undefined);

    const voucherOnly: StepFunAccountBalance = { balance: 0, totalVoucherBalance: 26 };
    assert.deepEqual(buildStepFunBalanceTable(voucherOnly, t)?.rows[0], ['-', '¥26.00', '¥0.00']);

    const rechargeOnly: StepFunAccountBalance = { balance: 5, totalCashBalance: 10 };
    assert.deepEqual(buildStepFunBalanceTable(rechargeOnly, t)?.rows[0], ['¥10.00', '-', '¥5.00']);

    const owed: StepFunAccountBalance = { balance: -1.25 };
    assert.deepEqual(buildStepFunBalanceTable(owed, t)?.rows[0], ['-', '-', '¥-1.25']);
    assert.deepEqual(buildStepFunBalanceTable({ ...owed, totalCashBalance: 0, totalVoucherBalance: 0 }, t)?.rows[0], [
        '¥0.00',
        '¥0.00',
        '¥-1.25'
    ]);
});

test('summary combines remaining quota with the balance and hides a negative balance behind quotas', () => {
    const plan = samplePlan();
    assert.equal(buildStepFunSummary({ plan }), '61.4%');
    assert.equal(buildStepFunSummary({ plan, account: { balance: 12.5 } }), '61.4% ¥12.50');
    assert.equal(buildStepFunSummary({ plan, account: { balance: -3 } }), '61.4%');
    assert.equal(buildStepFunSummary({ account: { balance: -3 } }), '¥-3.00');
    assert.equal(buildStepFunSummary({}), '-');
});

test('summary falls back to the balance only when no quota percentage can be computed', () => {
    for (const creditBuckets of [[], [{ type: 'subscription', total: 0, remaining: 0, usedPercent: 0 }]]) {
        const plan = samplePlan({ creditBuckets });
        assert.equal(buildStepFunSummary({ plan, account: { balance: -3 } }), '¥-3.00');
        assert.equal(buildStepFunSummary({ plan }), '-');
    }

    const exhausted = samplePlan({
        creditBuckets: [{ type: 'subscription', total: 100, remaining: 0, usedPercent: 100 }]
    });
    assert.equal(buildStepFunSummary({ plan: exhausted, account: { balance: -3 } }), '0%');
});

test('details show plan status and blocked calls without repeating dates or the account type', () => {
    const snapshot: StepFunUsageSnapshot = {
        plan: samplePlan({ planState: 'expired', allowed: false, reason: 'quota_exhausted' }),
        account: { type: 'postpaid', balance: -1 }
    };

    assert.deepEqual(buildStepFunDetails(snapshot, t), [
        'Plan status: expired',
        'Calls are currently blocked: quota_exhausted'
    ]);
    assert.deepEqual(buildStepFunDetails(snapshot, t, { includePlanName: true })[0], 'Plan: Token-Plus');
});

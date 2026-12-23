import assert from 'node:assert/strict';
import test from 'node:test';

import {
    VOLCENGINE_WINDOW_ORDER,
    buildVolcengineDetails,
    buildVolcengineLimitsTable,
    buildVolcengineSummary,
    computeVolcengineUsedPercent,
    getVolcengineWindowRemainingPercent,
    getVolcengineWindowUsedPercent,
    type VolcengineTranslate
} from './volcengineDisplay';
import type { VolcengineAfpUsage, VolcengineAfpWindow } from './volcengineUsage';

const t: VolcengineTranslate = english => english;

function windowOf(quota: number, used: number): VolcengineAfpWindow {
    return { quota, used };
}

function sampleUsage(): VolcengineAfpUsage {
    return {
        planType: 'medium',
        fiveHour: windowOf(1000, 0),
        weekly: windowOf(10000, 2500),
        monthly: windowOf(100000, 66200)
    };
}

test('computes window remaining and used percent with clamping', () => {
    assert.equal(getVolcengineWindowRemainingPercent(windowOf(100, 40)), 60);
    assert.equal(getVolcengineWindowRemainingPercent(windowOf(100, 0)), 100);
    assert.equal(getVolcengineWindowRemainingPercent(windowOf(100, 100)), 0);
    assert.equal(getVolcengineWindowRemainingPercent(windowOf(100, 200)), 0);
    assert.equal(getVolcengineWindowRemainingPercent(windowOf(100, -50)), 100);
    assert.equal(getVolcengineWindowRemainingPercent(windowOf(0, 0)), undefined);
    assert.equal(getVolcengineWindowRemainingPercent(windowOf(-5, 0)), undefined);
    assert.equal(getVolcengineWindowRemainingPercent(windowOf(Number.NaN, 0)), undefined);

    assert.equal(getVolcengineWindowUsedPercent(windowOf(100, 40)), 40);
    assert.equal(getVolcengineWindowUsedPercent(windowOf(0, 0)), undefined);
});

test('computeVolcengineUsedPercent returns the highest used percent across windows', () => {
    assert.equal(computeVolcengineUsedPercent({}), undefined);
    assert.equal(computeVolcengineUsedPercent({ fiveHour: windowOf(100, 20) }), 20);
    assert.equal(
        computeVolcengineUsedPercent({
            fiveHour: windowOf(100, 20),
            weekly: windowOf(100, 50),
            monthly: windowOf(100, 30)
        }),
        50
    );
    assert.deepEqual(
        VOLCENGINE_WINDOW_ORDER.map(({ key }) => key),
        ['fiveHour', 'weekly', 'monthly']
    );
});

test('builds the status bar summary: monthly remaining, five-hour in parens, then balance', () => {
    const usage = sampleUsage();
    assert.equal(
        buildVolcengineSummary({ usage, account: { availableBalance: 4.09, currency: 'CNY' } }),
        '33.8% (100%) ¥4.09'
    );
    assert.equal(buildVolcengineSummary({ usage }), '33.8% (100%)');
    assert.equal(buildVolcengineSummary({ account: { availableBalance: 4.09 } }), '¥4.09');
    assert.equal(buildVolcengineSummary({}), '-');
    assert.equal(buildVolcengineSummary({ usage, account: { availableBalance: -3 } }), '33.8% (100%)');
    assert.equal(buildVolcengineSummary({ usage: { weekly: windowOf(100, 25) } }), '75%');
});

test('buildVolcengineLimitsTable has four columns, three ordered window rows and formatted values', () => {
    const table = buildVolcengineLimitsTable(sampleUsage(), t, date => String(date.getTime()));

    assert.deepEqual(table.columns, ['Window', 'Quota', 'Remaining', 'Reset Time']);
    assert.equal(table.rows.length, 3);
    assert.equal(table.rows[0][0], 'Every 5 Hours');
    assert.equal(table.rows[1][0], 'Weekly quota');
    assert.equal(table.rows[2][0], 'Monthly quota');
    assert.deepEqual(table.rows[0], ['Every 5 Hours', '1,000', '1,000', '-']);
    assert.deepEqual(table.rows[1], ['Weekly quota', '10,000', '7,500', '-']);
    assert.deepEqual(table.rows[2], ['Monthly quota', '100,000', '33,800', '-']);

    const withReset = buildVolcengineLimitsTable(
        { fiveHour: { quota: 1000, used: 0, resetTime: 1767200400000 } },
        t,
        date => `reset:${date.getTime()}`
    );
    assert.equal(withReset.rows.length, 1);
    assert.equal(withReset.rows[0][3], 'reset:1767200400000');
});

test('buildVolcengineDetails renders plan tier, status, expiry and auto renew', () => {
    const details = buildVolcengineDetails(
        {
            plan: {
                planType: 'medium',
                status: 'active',
                endTime: '2026-12-31T00:00:00',
                autoRenew: true
            }
        },
        t
    );

    assert.deepEqual(details, [
        'Plan tier: medium',
        'Plan status: active',
        'Subscription expires: 2026-12-31 00:00',
        'Auto renew: Yes'
    ]);
    assert.deepEqual(buildVolcengineDetails({ plan: { autoRenew: false } }, t), ['Auto renew: No']);
    assert.deepEqual(buildVolcengineDetails({}, t), []);
});

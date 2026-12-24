import assert from 'node:assert/strict';
import test from 'node:test';

import { parseVolcengineAccountBalance, parseVolcengineAfpUsage, parseVolcenginePersonalPlan } from './volcengineUsage';

test('parses the real GetAFPUsage response shape and ignores AFPDaily', () => {
    const parsed = parseVolcengineAfpUsage({
        PlanType: 'medium',
        AFPDaily: { Quota: 500, Used: 500, SubscribeTime: 1, ResetTime: 2 },
        AFPFiveHour: { Quota: 1000, Used: 250, SubscribeTime: 1767182400000, ResetTime: 1767200400000 },
        AFPWeekly: { Quota: '10000', Used: '2500' },
        AFPMonthly: { Quota: 100000, Used: 66200 }
    });

    assert.deepEqual(parsed, {
        kind: 'ok',
        value: {
            fiveHour: { quota: 1000, used: 250, subscribeTime: 1767182400000, resetTime: 1767200400000 },
            weekly: { quota: 10000, used: 2500 },
            monthly: { quota: 100000, used: 66200 },
            planType: 'medium'
        }
    });
    assert.ok(parsed.kind === 'ok');
    assert.equal('daily' in parsed.value, false);
    assert.equal('AFPDaily' in parsed.value, false);
});

test('accepts numeric and string AFP window fields and leaves absent windows undefined', () => {
    const parsed = parseVolcengineAfpUsage({
        AFPFiveHour: { Quota: '1000', Used: 250 },
        AFPMonthly: { Quota: 100000, Used: '66200', ResetTime: '1767196800000' }
    });

    assert.ok(parsed.kind === 'ok');
    assert.deepEqual(parsed.value, {
        fiveHour: { quota: 1000, used: 250 },
        monthly: { quota: 100000, used: 66200, resetTime: 1767196800000 }
    });
    assert.equal('weekly' in parsed.value, false);

    const empty = parseVolcengineAfpUsage({});
    assert.deepEqual(empty, { kind: 'ok', value: {} });
});

test('rejects malformed AFP usage responses with the field-level error string', () => {
    const invalidPayloads: Array<[string, unknown, string]> = [
        ['non-object payload', null, 'payload must be an object'],
        ['array payload', [], 'payload must be an object'],
        ['window is not an object', { AFPFiveHour: 5 }, 'AFPFiveHour must be an object'],
        ['missing Quota', { AFPFiveHour: { Used: 1 } }, 'AFPFiveHour.Quota must be a non-negative number'],
        ['negative Quota', { AFPFiveHour: { Quota: -1, Used: 1 } }, 'AFPFiveHour.Quota must be a non-negative number'],
        ['missing Used', { AFPFiveHour: { Quota: 1 } }, 'AFPFiveHour.Used must be a non-negative number'],
        ['negative Used', { AFPFiveHour: { Quota: 1, Used: -1 } }, 'AFPFiveHour.Used must be a non-negative number'],
        ['bad weekly field', { AFPWeekly: { Quota: 'x', Used: 1 } }, 'AFPWeekly.Quota must be a non-negative number']
    ];

    for (const [name, payload, error] of invalidPayloads) {
        assert.deepEqual(parseVolcengineAfpUsage(payload), { kind: 'invalid', error }, name);
    }
});

test('parses the GetPersonalPlan response fields', () => {
    const parsed = parseVolcenginePersonalPlan({
        PlanType: 'AgentPlan',
        Status: 'active',
        StartTime: '2026-01-01T00:00:00Z',
        EndTime: '2026-12-31T23:59:59Z',
        AutoRenew: true
    });

    assert.deepEqual(parsed, {
        kind: 'ok',
        value: {
            planType: 'AgentPlan',
            status: 'active',
            startTime: '2026-01-01T00:00:00Z',
            endTime: '2026-12-31T23:59:59Z',
            autoRenew: true
        }
    });

    const partial = parseVolcenginePersonalPlan({ PlanType: '  medium  ', AutoRenew: 'yes' });
    assert.deepEqual(partial, { kind: 'ok', value: { planType: 'medium' } });
    assert.deepEqual(parseVolcenginePersonalPlan('nope'), { kind: 'invalid', error: 'payload must be an object' });
});

test('parses string amounts in QueryBalanceAcct and rejects a missing AvailableBalance', () => {
    const parsed = parseVolcengineAccountBalance({
        AccountID: 210012345,
        Currency: 'CNY',
        AvailableBalance: '4.09',
        CashBalance: '4.09',
        ArrearsBalance: '0.00',
        CreditLimit: '0',
        FreezeAmount: '0'
    });

    assert.deepEqual(parsed, {
        kind: 'ok',
        value: {
            accountId: 210012345,
            currency: 'CNY',
            availableBalance: 4.09,
            cashBalance: 4.09,
            arrearsBalance: 0,
            creditLimit: 0,
            freezeAmount: 0
        }
    });

    assert.deepEqual(parseVolcengineAccountBalance({ Currency: 'CNY', AccountID: '210012345' }), {
        kind: 'invalid',
        error: 'AvailableBalance must be a number'
    });
    assert.deepEqual(parseVolcengineAccountBalance({ AvailableBalance: 'not-a-number' }), {
        kind: 'invalid',
        error: 'AvailableBalance must be a number'
    });
    assert.deepEqual(parseVolcengineAccountBalance(null), { kind: 'invalid', error: 'payload must be an object' });

    const minimal = parseVolcengineAccountBalance({ AvailableBalance: 1 });
    assert.deepEqual(minimal, { kind: 'ok', value: { availableBalance: 1 } });
});

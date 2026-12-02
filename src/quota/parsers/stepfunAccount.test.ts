import assert from 'node:assert/strict';
import test from 'node:test';

import { parseStepFunAccount } from './stepfunAccount';

test('parses the documented platform account response', () => {
    const parsed = parseStepFunAccount({
        object: 'account',
        type: 'prepaid',
        balance: 0.0,
        total_cash_balance: 0.0,
        total_voucher_balance: 26.0
    });

    assert.deepEqual(parsed, {
        kind: 'account',
        account: { type: 'prepaid', balance: 0, totalCashBalance: 0, totalVoucherBalance: 26 }
    });
});

test('accepts numeric strings and omitted optional fields', () => {
    const parsed = parseStepFunAccount({ balance: '12.50', type: 'POSTPAID' });

    assert.deepEqual(parsed, { kind: 'account', account: { type: 'postpaid', balance: 12.5 } });
});

test('rejects malformed account responses', () => {
    const invalidPayloads: Array<[string, unknown]> = [
        ['non-object payload', null],
        ['unexpected object type', { object: 'invoice', balance: 1 }],
        ['missing balance', { object: 'account' }],
        ['non-numeric balance', { balance: 'unknown' }],
        ['NaN balance', { balance: Number.NaN }]
    ];

    for (const [name, payload] of invalidPayloads) {
        assert.equal(parseStepFunAccount(payload).kind, 'invalid', name);
    }
});

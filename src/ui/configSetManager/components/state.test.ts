import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { buildStepFunBalanceTable, buildStepFunLimitsTable } from '../../../quota/parsers/stepfunDisplay';
import type { ConfigUsageState, SlotState } from '../types';
import { mergeConfigUsageState, renderConfigUsage, renderUsageTables } from './usage';

class TestElement {
    className = '';
    textContent = '';
    readonly children: TestElement[] = [];

    constructor(readonly tagName: string) {}

    appendChild(child: TestElement): void {
        this.children.push(child);
    }

    addEventListener(): void {}
}

function installTestDocument(context: TestContext): void {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Reflect.set(globalThis, 'document', {
        documentElement: { lang: 'en' },
        createElement: (tagName: string) => new TestElement(tagName)
    });
    context.after(() => {
        if (original) {
            Object.defineProperty(globalThis, 'document', original);
        } else {
            Reflect.deleteProperty(globalThis, 'document');
        }
    });
}

function findText(element: Element, className: string): (string | null)[] {
    return element.className === className ?
            [element.textContent]
        :   Array.from(element.children).flatMap(child => findText(child, className));
}

function findElements(element: Element, tagName: string): Element[] {
    return element.tagName.toLowerCase() === tagName ?
            [element]
        :   Array.from(element.children).flatMap(child => findElements(child, tagName));
}

const row = { id: 'paygo', label: 'PayGo', isActive: false };
const stepfunSlot: SlotState = {
    slot: 'stepfun',
    displayName: 'StepFun',
    isMain: true,
    hasSite: false,
    switchMode: 'off',
    hasUsage: true,
    usageMetricType: 'both',
    rows: [row]
};
const placeholder: ConfigUsageState = { slot: stepfunSlot.slot, id: row.id, supported: true, loading: false };
const title = 'csm-slot-usage-title';
const summary = 'csm-slot-usage-summary';
const detail = 'csm-slot-usage-detail';

test('uses the slot metric before a query has returned a result', context => {
    installTestDocument(context);

    const initial = renderConfigUsage(stepfunSlot, row, { ...placeholder, loading: true });
    assert.deepEqual(findText(initial, title), ['Usage / Balance']);
    assert.deepEqual(findText(initial, summary), ['Loading usage and balance data...']);

    const otherSlot: SlotState = { ...stepfunSlot, slot: 'custom-wallet', usageMetricType: 'balance' };
    const custom = renderConfigUsage(otherSlot, row, { ...placeholder, slot: otherSlot.slot, loading: true });
    assert.deepEqual(findText(custom, summary), ['Loading balance data...']);
});

test('keeps the last observed metric through refresh and failures, without stale figures on errors', context => {
    installTestDocument(context);
    let usage: ConfigUsageState = { ...placeholder, metricType: 'balance', summary: '¥12.50' };

    for (const transition of [{ queued: true }, { loading: true }]) {
        usage = mergeConfigUsageState(usage, { ...placeholder, ...transition });
        const panel = renderConfigUsage(stepfunSlot, row, usage);
        assert.deepEqual(findText(panel, title), ['Balance']);
        assert.deepEqual(findText(panel, summary), ['¥12.50']);
    }

    for (const error of ['Query timed out. Please refresh and retry.', 'No saved API key.']) {
        usage = mergeConfigUsageState(usage, { ...placeholder, error });
        const panel = renderConfigUsage(stepfunSlot, row, usage);
        assert.deepEqual(findText(panel, title), ['Balance']);
        assert.deepEqual(findText(panel, summary), ['Unable to load balance data']);
        assert.deepEqual(findText(panel, 'csm-slot-usage-error'), [error]);
    }

    usage = mergeConfigUsageState(usage, { ...placeholder, metricType: 'usage', summary: '61.4%' });
    assert.deepEqual(findText(renderConfigUsage(stepfunSlot, row, usage), title), ['Remaining']);
});

test('renders StepFun reset time in the quota row and keeps the balance table distinct', context => {
    installTestDocument(context);
    document.documentElement.lang = 'zh-cn';
    const translate = (_en: string, zh: string) => zh;
    const usageTable = buildStepFunLimitsTable(
        {
            allowed: true,
            creditBuckets: [{ type: 'subscription', total: 1600000000, remaining: 800000000, usedPercent: 50 }],
            expiresAtMs: new Date(2027, 0, 1, 16, 51).getTime()
        },
        translate,
        () => '01-01 16:51'
    );
    const balanceTable = buildStepFunBalanceTable({ balance: -3 }, translate)!;
    const panel = renderConfigUsage(stepfunSlot, row, {
        ...placeholder,
        metricType: 'usage',
        summary: '50%',
        tables: [usageTable, balanceTable]
    });
    const rows = findElements(panel, 'tr');
    assert.equal(rows.length, 4);
    assert.deepEqual(
        Array.from(rows[0].children, cell => cell.textContent),
        ['额度类型', '上限值', '剩余量', '重置时间']
    );
    assert.deepEqual(
        Array.from(rows[1].children, cell => cell.textContent),
        ['套餐额度', '1,600M', '800M', '01-01 16:51']
    );
    assert.deepEqual(findText(panel, 'csm-slot-usage-table-detail'), []);
    for (const row of rows.slice(0, 2)) {
        assert.deepEqual(
            Array.from(row.children, cell => cell.className),
            [
                'csm-slot-usage-table-cell-label',
                'csm-slot-usage-table-cell-value',
                'csm-slot-usage-table-cell-value',
                'csm-slot-usage-table-cell-center'
            ]
        );
    }
    for (const row of rows.slice(2)) {
        assert.deepEqual(
            Array.from(row.children, cell => cell.className),
            [
                'csm-slot-usage-table-cell-value',
                'csm-slot-usage-table-cell-value',
                'csm-slot-usage-table-cell-label csm-slot-usage-table-cell-value'
            ]
        );
    }
    assert.deepEqual(
        Array.from(rows[3].children, cell => cell.textContent),
        ['-', '-', '¥-3.00']
    );
});

test('keeps legacy table styling unless column metadata explicitly overrides it', context => {
    installTestDocument(context);
    for (const language of ['en', 'zh-cn']) {
        document.documentElement.lang = language;
        const columns = ['Quota', 'Remaining', language === 'en' ? 'Reset Time' : '重置时间'];
        const rows = [['Plan quota', '50%', '-']];
        const legacy = renderUsageTables([{ columns, rows }]);
        for (const row of findElements(legacy, 'tr')) {
            assert.deepEqual(
                Array.from(row.children, cell => cell.className),
                [
                    'csm-slot-usage-table-cell-label',
                    'csm-slot-usage-table-cell-value',
                    'csm-slot-usage-table-cell-center'
                ]
            );
        }
        const overridden = renderUsageTables([{ columns, rows, align: ['right', 'left', 'left'], boldColumns: [] }]);
        for (const row of findElements(overridden, 'tr')) {
            assert.deepEqual(
                Array.from(row.children, cell => cell.className),
                ['csm-slot-usage-table-cell-value', '', '']
            );
        }
    }
});

test('renders the reason Step Plan calls are blocked', context => {
    installTestDocument(context);
    const panel = renderConfigUsage(stepfunSlot, row, {
        ...placeholder,
        metricType: 'usage',
        summary: '0%',
        details: ['Calls are currently blocked: quota_exhausted']
    });
    assert.deepEqual(findText(panel, detail), ['Calls are currently blocked: quota_exhausted']);
});

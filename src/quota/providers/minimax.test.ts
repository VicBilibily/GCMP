import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const NodeModule = require('node:module') as { prototype: { require: (id: string) => unknown } };
const requests: Array<{ url: string; slot: string }> = [];
let response: unknown;

async function loadQuota() {
    const original = NodeModule.prototype.require;
    NodeModule.prototype.require = function (id: string): unknown {
        if (id === 'vscode') {
            return { env: { language: 'en' } };
        }
        if (id.endsWith('/configManager')) {
            return {
                ConfigManager: {
                    fetchWithProxy: async (
                        url: string,
                        _init: RequestInit,
                        { providerKey }: { providerKey: string }
                    ) => {
                        requests.push({ url, slot: providerKey });
                        return response instanceof Response ? response : Response.json(response);
                    }
                }
            };
        }
        if (id.endsWith('/versionManager')) {
            return { VersionManager: { getUserAgent: () => 'GCMP-test' } };
        }
        if (id === '../common') {
            return { resolveQuotaSite: (_slot: string, site?: string) => site };
        }
        return original.call(this, id);
    };
    try {
        const quota = await import('./minimax');
        const { minimaxStatusAdapter } = await import('../statusAdapters/minimax');
        return { ...quota, minimaxStatusAdapter };
    } finally {
        NodeModule.prototype.require = original;
    }
}

test('reads the legacy MiniMax-M* bucket using remaining counts and ignores media quota', async () => {
    response = {
        base_resp: { status_code: 0 },
        model_remains: [
            { model_name: 'MiniMax-M*', current_interval_total_count: 1500, current_interval_usage_count: 228 },
            { model_name: 'speech-hd', current_interval_total_count: 9000, current_interval_usage_count: 0 }
        ]
    };
    const { queryMiniMaxQuota } = await loadQuota();
    const result = await queryMiniMaxQuota('fixture', undefined, 'now');
    assert.equal(result.summary, '15.2%');
    assert.equal(result.tables?.[0].rows.length, 1);
    assert.equal(result.tables?.[0].rows[0][1], '15.2%');
    assert.deepEqual(requests.at(-1), {
        url: 'https://www.minimaxi.com/v1/token_plan/remains',
        slot: 'minimax-token'
    });
});

test('keeps the M4 weekly window without a five-hour window and honors reported percentages', async () => {
    response = {
        base_resp: { status_code: 0 },
        model_remains: [
            { model_name: 'general', current_interval_status: 1, current_interval_remaining_percent: 77 },
            {
                model_name: 'MiniMax-M4',
                current_interval_status: 3,
                current_interval_remaining_percent: 100,
                current_weekly_status: 1,
                current_weekly_remaining_percent: 58,
                weekly_boost_permille: -1,
                current_weekly_total_count: 200,
                current_weekly_usage_count: 28,
                weekly_end_time: 1776614400000,
                weekly_remains_time: 248351954
            }
        ]
    };
    const { fetchMiniMaxLimits, formatMiniMaxQuotaSummary } = await loadQuota();
    const limits = await fetchMiniMaxLimits('fixture', 'minimax.io');
    assert.deepEqual(
        limits.map(limit => [limit.limitType, limit.remaining]),
        [
            ['5h', 77],
            ['weekly', 58]
        ]
    );
    assert.equal(limits[1].modelName, 'MiniMax-M4');
    assert.equal(limits[1].resetTime, 1776614400000);
    assert.equal(limits[1].remainMs, 248351954);
    assert.equal(formatMiniMaxQuotaSummary(limits), '58% (77%)');
    assert.equal(requests.at(-1)?.url, 'https://www.minimax.io/v1/token_plan/remains');
});

test('accepts a MiniMax quota response without a business status wrapper', async () => {
    response = {
        model_remains: [{ model_name: 'general', current_interval_remaining_percent: 77.125 }]
    };
    const { queryMiniMaxQuota } = await loadQuota();
    assert.equal((await queryMiniMaxQuota('fixture', undefined, 'now')).summary, '77.125%');
});

test('rejects HTTP and business errors even when quota rows look valid', async () => {
    const model_remains = [{ model_name: 'general', current_interval_remaining_percent: 50 }];
    const { fetchMiniMaxLimits } = await loadQuota();
    const fetchLimits = () => fetchMiniMaxLimits('fixture', undefined);

    response = { base_resp: { status_code: 1004, status_msg: 'invalid key' }, model_remains };
    await assert.rejects(fetchLimits, /invalid key/);

    response = Response.json({ model_remains }, { status: 403 });
    await assert.rejects(fetchLimits, /HTTP 403/);

    response = { base_resp: {}, model_remains };
    await assert.rejects(fetchLimits, /Unknown business error/);

    response = { model_remains: [{ model_name: 'speech-hd', current_interval_remaining_percent: 50 }] };
    await assert.rejects(fetchLimits, /No model remaining quota data/);
});

test('rejects rows without quota data but accepts explicitly unlimited windows', async () => {
    const { fetchMiniMaxLimits } = await loadQuota();
    for (const base_resp of [undefined, { status_code: 0 }]) {
        response = { base_resp, model_remains: [{ model_name: 'general' }] };
        await assert.rejects(fetchMiniMaxLimits('fixture', undefined), /No model remaining quota data/);
    }

    response = { model_remains: [{ model_name: 'MiniMax-M4', current_weekly_status: 3 }] };
    assert.deepEqual(await fetchMiniMaxLimits('fixture', undefined), []);
});

test('rejects a quota refresh when every limited window has an unknown remaining amount', async () => {
    const { minimaxStatusAdapter } = await loadQuota();
    for (const row of [
        { current_interval_status: 3, current_weekly_status: 1 },
        { current_weekly_total_count: 100, current_weekly_usage_count: 101 }
    ]) {
        response = { model_remains: [{ model_name: 'general', ...row }] };
        await assert.rejects(minimaxStatusAdapter.query('fixture'), /No model remaining quota data/);
    }
});

test('applies a reported weekly boost to weekly quota only, including legacy counts', async () => {
    response = {
        base_resp: { status_code: 0 },
        model_remains: [
            {
                model_name: 'general',
                current_interval_remaining_percent: 80,
                current_weekly_remaining_percent: 80,
                weekly_boost_permille: 1500
            },
            {
                model_name: 'MiniMax-M4',
                current_weekly_total_count: 300,
                current_weekly_usage_count: 200,
                weekly_boost_permille: 4000
            }
        ]
    };
    const { queryMiniMaxQuota } = await loadQuota();
    const result = await queryMiniMaxQuota('fixture', undefined, 'now');
    assert.deepEqual(
        result.tables?.[0].rows.map(row => row[1]),
        ['80%', '120%', '266.7%']
    );
    assert.equal(result.summary, '120% (80%)');
});

test('warns on base weekly quota while displaying the boosted amount', async () => {
    const { minimaxStatusAdapter } = await loadQuota();
    const warn = minimaxStatusAdapter.highlightWarning;
    assert.ok(warn);
    for (const remaining of [{ current_weekly_remaining_percent: 20 }, { current_weekly_usage_count: 20 }]) {
        response = {
            model_remains: [
                {
                    model_name: 'general',
                    current_weekly_total_count: 100,
                    weekly_boost_permille: 1500,
                    ...remaining
                }
            ]
        };
        const data = await minimaxStatusAdapter.query('fixture');
        assert.equal(minimaxStatusAdapter.summary(data), '30%');
        assert.equal(warn(data, 80), true);
        assert.equal(warn(data, 81), false);
    }
});

test('shows unknown remaining quota instead of 100% and treats exhausted windows as empty', async () => {
    response = {
        base_resp: { status_code: 0 },
        model_remains: [
            {
                model_name: 'general',
                current_interval_status: 1,
                current_weekly_status: 1,
                weekly_boost_permille: 1500
            },
            {
                model_name: 'MiniMax-M4',
                current_weekly_status: 2,
                current_weekly_remaining_percent: 80,
                weekly_boost_permille: 1500
            }
        ]
    };
    const { queryMiniMaxQuota } = await loadQuota();
    const result = await queryMiniMaxQuota('fixture', undefined, 'now');
    assert.equal(result.summary, '0%');
    assert.deepEqual(
        result.tables?.[0].rows.map(row => row[1]),
        ['-', '-', '0%']
    );
});

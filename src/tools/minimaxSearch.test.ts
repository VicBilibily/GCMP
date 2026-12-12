import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import type * as vscode from 'vscode';
import type { MiniMaxSearchRequest } from './minimaxSearch';

const require = createRequire(import.meta.url);
const NodeModule = require('node:module') as { prototype: { require: (id: string) => unknown } };
let response: Response;
let refreshes = 0;

async function loadSearch() {
    const original = NodeModule.prototype.require;
    NodeModule.prototype.require = function (id: string): unknown {
        if (id === 'vscode') {
            return {
                env: { language: 'en' },
                LanguageModelError: Error,
                LanguageModelTextPart: class {
                    constructor(readonly value: string) {}
                },
                LanguageModelToolResult: class {
                    constructor(readonly content: readonly unknown[]) {}
                }
            };
        }
        if (id.endsWith('/apiKeyManager')) {
            return { ApiKeyManager: { getApiKey: async () => 'fixture-key' } };
        }
        if (id.endsWith('/configManager')) {
            return {
                ConfigManager: {
                    getMinimaxEndpoint: () => 'minimax.io',
                    fetchWithProxy: async () => response
                }
            };
        }
        if (id.endsWith('/versionManager')) {
            return { VersionManager: { getUserAgent: () => 'GCMP-test' } };
        }
        if (id.endsWith('/logger')) {
            return { Logger: { info() {}, debug() {}, error() {} } };
        }
        if (id === '../status') {
            return { StatusBarManager: { minimax: { delayedUpdate: () => refreshes++ } } };
        }
        return original.call(this, id);
    };
    try {
        const { MiniMaxSearchTool } = await import('./minimaxSearch');
        return new MiniMaxSearchTool();
    } finally {
        NodeModule.prototype.require = original;
    }
}

const request = { input: { q: 'fixture' } } as vscode.LanguageModelToolInvocationOptions<MiniMaxSearchRequest>;

test('reports a MiniMax business error instead of returning completed or reading missing results', async () => {
    const tool = await loadSearch();
    for (const results of [{}, { organic: [] }]) {
        response = Response.json({ base_resp: { status_code: 1004, status_msg: 'Invalid API key' }, ...results });
        await assert.rejects(tool.invoke(request), /1004.*Invalid API key/);
    }
    assert.equal(refreshes, 0);
});

test('accepts empty search results without a status envelope but rejects malformed successes', async () => {
    const tool = await loadSearch();
    for (const payload of [{}, { organic: {} }]) {
        response = Response.json(payload);
        await assert.rejects(tool.invoke(request), /invalid response/i);
    }
    assert.equal(refreshes, 0);

    response = Response.json({ organic: [] });
    const result = await tool.invoke(request);
    const [part] = result.content as readonly { value: string }[];
    assert.deepEqual(JSON.parse(part.value), {
        type: 'search_results',
        status: 'completed',
        provider: 'minimax',
        query: 'fixture',
        resultCount: 0,
        results: []
    });
    assert.equal(refreshes, 1);

    const hit = { title: 'Fixture', link: 'https://example.com', snippet: 'Example result' };
    response = Response.json({ base_resp: { status_code: 0 }, organic: [hit] });
    assert.deepEqual((await tool.search({ q: 'fixture' })).organic, [hit]);
});

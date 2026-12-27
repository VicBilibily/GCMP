import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import type { RequestClassification } from '../handlers/classification/requestClassification';
import {
    buildClaudeMemMcpConfig,
    CLAUDE_MEM_HOSTED_MCP_URL,
    CLAUDE_MEM_HOSTED_OAUTH_REGISTER_URL,
    CLAUDE_MEM_MCP_COMMAND,
    CLAUDE_MEM_USER_AGENT,
    claudeMemConfigFromEnv,
    createClaudeMemClient,
    extractTimelineObservationIds,
    isLoopbackHostname,
    redactString,
    scrubPrivateTags,
    tryRedactSecrets,
    validateProject,
    validateWorkerUrl
} from './claudeMemClient';
import {
    buildCopilotHarnessMemoryContext,
    extractLatestUserQueryText,
    saveCopilotHarnessMemory
} from './copilotHarnessMemory';

interface RecordedRequest {
    method: string;
    url: string;
    headers: http.IncomingHttpHeaders;
    body: string;
}

async function startLoopbackServer(
    handler: (req: RecordedRequest, res: http.ServerResponse) => void
): Promise<{ url: string; requests: RecordedRequest[]; close: () => Promise<void> }> {
    const requests: RecordedRequest[] = [];
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
            const rec: RecordedRequest = {
                method: req.method ?? 'GET',
                url: req.url ?? '/',
                headers: req.headers,
                body: Buffer.concat(chunks).toString('utf8')
            };
            requests.push(rec);
            handler(rec, res);
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    return {
        url: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())))
    };
}

function makeClassification(requestKind: RequestClassification['requestKind']): RequestClassification {
    return {
        version: 1,
        requestOrigin: 'copilot-chat',
        agentRole: 'main',
        requestKind,
        evidence: {
            origin: { level: 'contract' },
            purpose: { level: 'contract' },
            role: { level: 'contract' }
        }
    };
}

test('disabled by default: zero startup work and zero HTTP requests', async () => {
    const cfg = claudeMemConfigFromEnv({});
    assert.equal(cfg.enabled, false);
    assert.equal(cfg.allowSave, false);
    assert.equal(cfg.allowRemote, false);

    const server = await startLoopbackServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
    });
    try {
        const client = createClaudeMemClient({ workerUrl: server.url, project: 'gcmp-test' });
        const h = await client.health();
        const s = await client.search({ query: 'anything' });
        const r = await client.recall({ query: 'long enough query for semantic check' });
        const m = await client.saveMemory({ text: 'hello' });
        const harnessRes = await buildCopilotHarnessMemoryContext(
            [{ role: 1, content: [{ value: 'recall prior design decisions' }] }],
            { enabled: false, workerUrl: server.url, project: 'gcmp-test' }
        );

        assert.equal(h.disabled, true);
        assert.equal(s.disabled, true);
        assert.equal(r.disabled, true);
        assert.equal(m.disabled, true);
        assert.equal(harnessRes.applied, false);
        assert.equal(server.requests.length, 0);
    } finally {
        await server.close();
    }
});

test('loopback URL, token revalidation, proxy bypass, redirect refusal, and project isolation', async () => {
    assert.equal(isLoopbackHostname('localhost'), true);
    assert.equal(isLoopbackHostname('127.0.0.7'), true);
    assert.equal(isLoopbackHostname('::1'), true);
    assert.equal(isLoopbackHostname('::ffff:127.0.0.1'), true);
    assert.equal(isLoopbackHostname('example.com'), false);

    assert.throws(() => validateWorkerUrl('http://example.com:37777'), /allowRemote=true/);
    assert.throws(() => validateWorkerUrl('http://example.com:37777', true, true), /https:\/\//);
    assert.equal(validateWorkerUrl('https://cmem.example.com/api/', true, true), 'https://cmem.example.com/api');
    assert.throws(() => validateWorkerUrl('http://user:pass@127.0.0.1:37777'), /userinfo/);
    assert.throws(() => validateWorkerUrl('http://127.0.0.1:37777/?a=1'), /query or fragment/);
    assert.throws(() => validateWorkerUrl('http://127.0.0.1:37777/#frag'), /query or fragment/);
    assert.throws(() => validateWorkerUrl('http://127.0.0.1:37777\r\n'), /control/);

    assert.throws(() => validateProject(''), /empty/);
    assert.throws(() => validateProject('   '), /empty/);
    assert.throws(() => validateProject('proj\nbad'), /control/);

    const lockedClient = createClaudeMemClient({
        enabled: true,
        project: 'gcmp-a',
        env: { CLAUDE_MEM_PROJECT: 'gcmp-a' }
    });
    const mismatch = await lockedClient.search({ query: 'test', project: 'gcmp-b' });
    assert.equal(mismatch.refused, true);

    const server = await startLoopbackServer((_req, res) => {
        res.writeHead(302, { Location: 'http://127.0.0.1:1/evil' });
        res.end();
    });
    const prevProxy = process.env.HTTP_PROXY;
    process.env.HTTP_PROXY = 'http://127.0.0.1:1';
    try {
        const liveCfg = { enabled: true, workerUrl: server.url, project: 'gcmp-a', token: 'tok-1' };
        const revalClient = createClaudeMemClient(liveCfg);
        const redirected = await revalClient.health();
        assert.equal(redirected.refused, true);
        assert.match(redirected.error ?? '', /redirect/i);

        liveCfg.workerUrl = 'http://remote.invalid:37777';
        const blocked = await revalClient.health();
        assert.equal(blocked.refused, true);
        assert.equal(server.requests.length, 1);
    } finally {
        if (prevProxy === undefined) {
            delete process.env.HTTP_PROXY;
        } else {
            process.env.HTTP_PROXY = prevProxy;
        }
        await server.close();
    }
});

test('verified :37777 routes, headers, >=20-char semantic, timeline guards, and countAccess=false', async () => {
    const server = await startLoopbackServer((req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (u.pathname === '/api/health') {
            res.end(JSON.stringify({ ok: true }));
            return;
        }
        if (u.pathname === '/api/context/semantic') {
            res.end(
                JSON.stringify({
                    context: 'Semantic summary from GCMP memory',
                    count: 1,
                    observations: [
                        { id: 201, project: 'gcmp-proj', obs_type: 'decision', type: 'observation', title: 'Item 1' },
                        { id: 999, project: 'other-proj', obs_type: 'bug', title: 'Leak' }
                    ]
                })
            );
            return;
        }
        if (u.pathname === '/api/search') {
            res.end(
                JSON.stringify({
                    observations: [
                        { id: 202, project: 'gcmp-proj', obs_type: 'feature', type: 'observation', title: 'Short' },
                        { id: 203, project: null, obs_type: 'note', title: 'Null project' }
                    ]
                })
            );
            return;
        }
        if (u.pathname === '/api/timeline') {
            res.end(
                JSON.stringify({
                    content: [
                        {
                            type: 'text',
                            text: [
                                '## User Prompt #888',
                                '- #777 inside prompt block ignored',
                                '### Timeline',
                                '| #201 | Item 1 |',
                                '- #204 real observation',
                                'See PR #555 in prose.',
                                'Observation #205: explicit'
                            ].join('\n')
                        }
                    ],
                    observations: [
                        { id: 206, project: 'gcmp-proj', title: 'Same project' },
                        { id: 777, project: 'other-proj', title: 'Other project' }
                    ]
                })
            );
            return;
        }
        if (u.pathname === '/api/observations/batch') {
            res.end(
                JSON.stringify({
                    observations: [
                        { id: 201, project: 'gcmp-proj', obs_type: 'decision', title: 'Item 1', text: 'Use FTS5' },
                        { id: 999, project: 'other-proj', title: 'Leak' }
                    ]
                })
            );
            return;
        }
        res.end(JSON.stringify({}));
    });

    try {
        const client = createClaudeMemClient({
            enabled: true,
            workerUrl: server.url,
            project: 'gcmp-proj',
            token: 'secret-tok'
        });

        const health = await client.health();
        assert.equal(health.ok, true);
        assert.equal(server.requests[0]!.headers['user-agent'], CLAUDE_MEM_USER_AGENT);
        assert.equal(server.requests[0]!.headers['x-claude-mem-token'], undefined);
        assert.equal(server.requests[0]!.headers.authorization, undefined);
        assert.equal(server.requests[0]!.headers.origin, undefined);
        assert.equal(server.requests[0]!.headers.referer, undefined);
        assert.equal(server.requests[0]!.headers['sec-fetch-mode'], undefined);

        const blank = await client.semanticContext({ query: '   ' });
        assert.equal(blank.skipped, true);
        assert.equal(server.requests.length, 1);

        const shortRes = await client.semanticContext({ query: 'short query' });
        assert.equal(shortRes.data?.usedSemantic, false);
        assert.equal(shortRes.data?.observations.length, 1);
        assert.equal(server.requests[1]!.url.startsWith('/api/search?format=json'), true);

        const longRes = await client.recall({ query: 'how does gcmp handle copilot harness context?' });
        assert.equal(longRes.ok, true);
        assert.equal(longRes.usedSemantic, true);
        assert.equal(longRes.context, 'Semantic summary from GCMP memory');
        assert.equal(longRes.count, 1);
        assert.deepEqual(longRes.observationIds, [206, 201, 204, 205]);
        assert.equal(longRes.observations.length, 1);
        assert.equal(longRes.observations[0]?.obs_type, 'decision');

        const batchReq = server.requests[4]!;
        assert.equal(batchReq.url, '/api/observations/batch');
        assert.equal(JSON.parse(batchReq.body).countAccess, false);
    } finally {
        await server.close();
    }
});

test('timeline anchor XOR query, isError=true guard, and structural ID parsing', async () => {
    const server = await startLoopbackServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
            JSON.stringify({
                isError: true,
                observations: [{ id: 123, project: 'gcmp-proj' }]
            })
        );
    });
    try {
        const client = createClaudeMemClient({ enabled: true, workerUrl: server.url, project: 'gcmp-proj' });
        assert.equal((await client.timeline({ anchor: 1, query: 'q' })).refused, true);
        assert.equal((await client.timeline({})).refused, true);
        assert.equal(server.requests.length, 0);

        const errored = await client.timeline({ anchor: 1 });
        assert.equal(errored.ok, false);
        assert.match(errored.error ?? '', /isError/);

        const extracted = extractTimelineObservationIds(
            {
                text: '## User Prompt #11\n- #22 ignored\n---\n- #33 real\nInline #44 ignored\nobs_id: 55'
            },
            'gcmp-proj'
        );
        assert.deepEqual(extracted.observationIds, [33, 55]);
    } finally {
        await server.close();
    }
});

test('linear-time <private> scrubber, reconstructed closer guard, un-monkeypatched oversized refusal, and secret redaction', async () => {
    const reconstructed = scrubPrivateTags(
        '<private>outer </priv<private></private>ate> still secret</private> visible'
    );
    assert.equal(reconstructed.failed, false);
    assert.equal(reconstructed.text, ' visible');

    assert.equal(scrubPrivateTags('<private note="</private>">hidden</private>ok').text, 'ok');
    assert.equal(scrubPrivateTags('a<private>b<private>c</private>d</private>e').text, 'ae');
    assert.equal(scrubPrivateTags('keep</private>tail').text, 'keeptail');
    assert.equal(scrubPrivateTags('pub<private>unclosed').text, 'pub');

    const red = redactString(
        'bearer AbCdEf.123 sk-proj-secret123456 ghp_abcdef123456 xoxb-1234567890 AIzaSyA1234567890 AKIA1234567890ABCDEF ' +
            '-----BEGIN RSA PRIVATE KEY-----\nABC\n-----END RSA PRIVATE KEY-----'
    );
    assert.equal(red.includes('AbCdEf'), false);
    assert.equal(red.includes('sk-proj-secret'), false);
    assert.equal(red.includes('ghp_abcdef'), false);
    assert.equal(red.includes('xoxb-1234567890'), false);
    assert.equal(red.includes('AIzaSyA'), false);
    assert.equal(red.includes('AKIA1234567890ABCDEF'), false);
    assert.equal(red.includes('BEGIN RSA PRIVATE KEY'), false);

    const meta = tryRedactSecrets({ 'sk-ant-secret123456': 'Bearer topsecret999' });
    assert.equal(meta.failed, false);
    assert.equal(JSON.stringify(meta.value).includes('sk-ant-'), false);
    assert.equal(JSON.stringify(meta.value).includes('topsecret999'), false);

    const server = await startLoopbackServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ isError: true }));
    });
    try {
        const readOnly = createClaudeMemClient({ enabled: true, workerUrl: server.url, project: 'gcmp-proj' });
        assert.equal((await readOnly.saveMemory({ text: 'hello' })).refused, true);
        assert.equal(server.requests.length, 0);

        const writable = createClaudeMemClient({
            enabled: true,
            workerUrl: server.url,
            project: 'gcmp-proj',
            allowSave: true
        });
        const bigText = await writable.saveMemory({ text: 'x'.repeat(600_000) });
        const bigTitle = await writable.saveMemory({ text: 'ok', title: 't'.repeat(250_000) });
        const bigMeta = await writable.saveMemory({ text: 'ok', metadata: { blob: 'm'.repeat(250_000) } });
        const emptyAfter = await writable.saveMemory({ text: '<private>secret</private>' });

        assert.equal(bigText.refused, true);
        assert.equal(bigText.truncated, true);
        assert.equal(bigTitle.refused, true);
        assert.equal(bigTitle.truncated, true);
        assert.equal(bigMeta.refused, true);
        assert.equal(bigMeta.truncated, true);
        assert.equal(emptyAfter.refused, true);
        assert.equal(server.requests.length, 0);

        const workerRefused = await writable.saveMemory({ text: 'valid note' });
        assert.equal(workerRefused.ok, false);
        assert.equal(workerRefused.saved, false);
        assert.equal(workerRefused.refused, true);
        assert.equal(server.requests.length, 1);
    } finally {
        await server.close();
    }
});

test('response 1 MiB cap, Content-Length integrity, truncated stream, JSON depth guard, and offline degradation', async () => {
    let mode: 'oversize-cl' | 'truncated' | 'deep-json' = 'oversize-cl';
    const server = await startLoopbackServer((_req, res) => {
        if (mode === 'oversize-cl') {
            res.writeHead(200, { 'Content-Length': String(2 * 1024 * 1024), 'Content-Type': 'application/json' });
            res.end('{}');
            return;
        }
        if (mode === 'truncated') {
            res.writeHead(200, { 'Content-Length': '100', 'Content-Type': 'application/json' });
            res.write('{"ok":true');
            res.socket?.destroy();
            return;
        }
        let payload = '{"a":1}';
        for (let i = 0; i < 80; i++) {
            payload = `{"n":${payload}}`;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(payload);
    });

    try {
        const client = createClaudeMemClient({ enabled: true, workerUrl: server.url, project: 'gcmp-proj' });
        assert.equal((await client.health()).refused, true);

        mode = 'truncated';
        assert.equal((await client.health()).ok, false);

        mode = 'deep-json';
        const deep = await client.health();
        assert.equal(deep.ok, false);
        assert.match(deep.error ?? '', /max depth/i);
    } finally {
        await server.close();
    }

    const offlineClient = createClaudeMemClient({
        enabled: true,
        workerUrl: 'http://127.0.0.1:1',
        project: 'gcmp-proj',
        timeoutMs: 300
    });
    const off = await offlineClient.recall({ query: 'offline check for copilot harness helper' });
    assert.equal(off.ok, false);
    assert.equal(off.offline, true);
});

test('Copilot Harness memory helper enriches agent requests, skips auxiliary/compaction turns, and pins MCP transports', async () => {
    const presets = buildClaudeMemMcpConfig({ project: 'gcmp-proj' });
    assert.equal(CLAUDE_MEM_MCP_COMMAND, 'npx -y claude-mem@17.18.1 mcp');
    assert.deepEqual(presets.stdio.args, ['-y', 'claude-mem@17.18.1', 'mcp']);
    assert.equal(presets.hosted.url, CLAUDE_MEM_HOSTED_MCP_URL);
    assert.equal(presets.hosted.oauthRegisterUrl, CLAUDE_MEM_HOSTED_OAUTH_REGISTER_URL);

    const compactionPrompt = [
        'The conversation has grown too large for the context window and must be compacted now.',
        'Your task is to create a comprehensive, detailed summary of the entire conversation',
        'IMPORTANT: Output your summary wrapped in <summary> and </summary> tags.',
        'Do NOT call any tools. Your ONLY task right now is to produce a comprehensive summary of the conversation so far.'
    ].join('\n');
    assert.equal(extractLatestUserQueryText([{ role: 1, content: [{ value: compactionPrompt }] }]), '');

    const server = await startLoopbackServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url === '/api/context/semantic') {
            res.end(
                JSON.stringify({
                    context: 'Prior Copilot Harness decision: enforce strict per-project isolation.',
                    count: 1,
                    observations: [{ id: 15, project: 'gcmp-proj', obs_type: 'decision', title: 'Harness memory' }]
                })
            );
            return;
        }
        if (req.url.startsWith('/api/timeline')) {
            res.end(JSON.stringify({ observations: [{ id: 15, project: 'gcmp-proj' }] }));
            return;
        }
        if (req.url === '/api/observations/batch') {
            res.end(
                JSON.stringify({
                    observations: [
                        {
                            id: 15,
                            project: 'gcmp-proj',
                            obs_type: 'decision',
                            title: 'Harness memory',
                            text: 'Skip chat-title and compaction sub-requests.'
                        }
                    ]
                })
            );
            return;
        }
        if (req.url === '/api/memory/save') {
            res.end(JSON.stringify({ success: true, id: 16 }));
            return;
        }
        res.end(JSON.stringify({}));
    });

    try {
        // Skips auxiliary chat-title & compaction prompts with 0 HTTP calls
        const auxSkipped = await buildCopilotHarnessMemoryContext(
            [{ role: 1, content: [{ value: 'Generate a title for this chat session' }] }],
            { enabled: true, workerUrl: server.url, project: 'gcmp-proj' },
            { classification: makeClassification('chat-title') }
        );
        assert.equal(auxSkipped.applied, false);
        assert.equal(server.requests.length, 0);

        const compSkipped = await buildCopilotHarnessMemoryContext(
            [{ role: 1, content: [{ value: compactionPrompt }] }],
            { enabled: true, workerUrl: server.url, project: 'gcmp-proj' },
            { classification: makeClassification('main-agent') }
        );
        assert.equal(compSkipped.applied, false);
        assert.equal(server.requests.length, 0);

        // Main-agent Copilot Harness turn enriches cloned messages cleanly
        const originalMessages = [{ role: 1, content: [{ value: 'how should we isolate harness memory?' }] }];
        const enriched = await buildCopilotHarnessMemoryContext(
            originalMessages,
            { enabled: true, workerUrl: server.url, project: 'gcmp-proj' },
            { classification: makeClassification('main-agent') }
        );
        assert.equal(enriched.applied, true);
        assert.equal(originalMessages.length, 1);
        assert.equal(enriched.messages.length, 2);
        assert.equal(enriched.contextBlock?.includes('<claude-mem-context>'), true);
        assert.equal(enriched.contextBlock?.includes('Skip chat-title and compaction sub-requests.'), true);

        // Opt-in save helper
        const saved = await saveCopilotHarnessMemory(
            { text: 'Confirmed Copilot Harness context helper <private>secret</private>' },
            { enabled: true, allowSave: true, workerUrl: server.url, project: 'gcmp-proj' }
        );
        assert.equal(saved.ok, true);
        assert.equal(saved.saved, true);
    } finally {
        await server.close();
    }
});

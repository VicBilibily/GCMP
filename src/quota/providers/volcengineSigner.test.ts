import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { buildVolcengineSignedRequest, type VolcengineSignOptions } from './volcengineSigner';

const NOW = new Date('2026-12-23T04:02:06Z');

function baseOptions(overrides: Partial<VolcengineSignOptions> = {}): VolcengineSignOptions {
    return {
        accessKeyId: 'AKID-TEST',
        secretAccessKey: 'SECRET-TEST',
        host: 'ark.cn-beijing.volcengineapi.com',
        service: 'ark',
        action: 'GetAFPUsage',
        version: '2024-01-01',
        body: { Plan: 'AgentPlan' },
        now: NOW,
        ...overrides
    };
}

function headersOf(request: ReturnType<typeof buildVolcengineSignedRequest>): Record<string, string> {
    return request.init.headers as Record<string, string>;
}

function sha256Hex(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
}

test('builds the canonical Volcengine query URL, X-Date and payload hash for a fixed clock', () => {
    const request = buildVolcengineSignedRequest(baseOptions());

    const url = new URL(request.url);
    assert.equal(url.origin, 'https://ark.cn-beijing.volcengineapi.com');
    assert.equal(url.pathname, '/');
    assert.deepEqual([...url.searchParams.keys()], ['Action', 'Version']);
    assert.equal(url.searchParams.get('Action'), 'GetAFPUsage');
    assert.equal(url.searchParams.get('Version'), '2024-01-01');
    assert.equal(request.url, 'https://ark.cn-beijing.volcengineapi.com/?Action=GetAFPUsage&Version=2024-01-01');

    const headers = headersOf(request);
    assert.equal(headers['X-Date'], '20261223T040206Z');
    assert.equal(headers['X-Content-Sha256'], sha256Hex(String(request.init.body)));
    assert.equal(request.init.body, JSON.stringify({ Plan: 'AgentPlan' }));
    assert.equal(request.init.method, 'POST');
    assert.equal(headers['Content-Type'], 'application/json');
    assert.equal(headers['Host'], 'ark.cn-beijing.volcengineapi.com');
});

test('signs with the Volcengine HMAC-SHA256 credential scope and is deterministic', () => {
    const first = buildVolcengineSignedRequest(baseOptions());
    const second = buildVolcengineSignedRequest(baseOptions());

    const authorization = headersOf(first).Authorization;
    assert.ok(
        authorization.startsWith(
            'HMAC-SHA256 Credential=AKID-TEST/20261223/cn-beijing/ark/request, SignedHeaders=content-type;host;x-content-sha256;x-date, Signature='
        )
    );
    assert.match(authorization, /Signature=[0-9a-f]{64}$/);
    assert.equal(headersOf(second).Authorization, authorization);
    assert.deepEqual(second.init, first.init);
});

test('signature changes with the body or the clock, and accessKeyId changes the credential segment', () => {
    const base = buildVolcengineSignedRequest(baseOptions());
    const baseAuth = headersOf(base).Authorization;

    const differentBody = buildVolcengineSignedRequest(baseOptions({ body: { Plan: 'OtherPlan' } }));
    assert.notEqual(headersOf(differentBody).Authorization, baseAuth);
    assert.notEqual(headersOf(differentBody)['X-Content-Sha256'], headersOf(base)['X-Content-Sha256']);

    const differentNow = buildVolcengineSignedRequest(baseOptions({ now: new Date('2026-12-23T04:02:07Z') }));
    assert.equal(headersOf(differentNow)['X-Date'], '20261223T040207Z');
    assert.notEqual(headersOf(differentNow).Authorization, baseAuth);

    const differentKey = buildVolcengineSignedRequest(baseOptions({ accessKeyId: 'AKID-OTHER' }));
    assert.ok(
        headersOf(differentKey).Authorization.includes(
            'Credential=AKID-OTHER/20261223/cn-beijing/ark/request, SignedHeaders=content-type;host;x-content-sha256;x-date, Signature='
        )
    );
    assert.notEqual(headersOf(differentKey).Authorization, baseAuth);
});

test('hashes the empty body for a missing body and the JSON object for an empty body', () => {
    const missing = buildVolcengineSignedRequest(baseOptions({ body: undefined }));
    assert.equal(missing.init.body, '');
    assert.equal(headersOf(missing)['X-Content-Sha256'], sha256Hex(''));

    const empty = buildVolcengineSignedRequest(baseOptions({ body: {} }));
    assert.equal(empty.init.body, '{}');
    assert.equal(
        headersOf(empty)['X-Content-Sha256'],
        '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a'
    );
});

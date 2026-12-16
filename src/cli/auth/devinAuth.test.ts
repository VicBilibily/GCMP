import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { beginDevinLogin, finishDevinLogin, importDevinToken, normalizeDevinToken } from './devinAuth';

test('Devin 登录使用一次性 PKCE 参数并校验回调 state', async () => {
    const login = beginDevinLogin();
    const { url, state, verifier } = login;
    assert.equal(url.origin, 'https://app.devin.ai');
    assert.equal(url.searchParams.get('state'), state);
    assert.notEqual(beginDevinLogin().state, state);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('code_challenge'), createHash('sha256').update(verifier).digest('base64url'));
    assert.ok(!url.href.includes(verifier));

    const signal = new AbortController().signal;
    let requests = 0;
    const exchange: typeof fetch = async (input, init) => {
        requests++;
        assert.equal(input, 'https://api.devin.ai/auth/cli/token');
        assert.equal(init?.redirect, 'error');
        assert.deepEqual(JSON.parse(String(init?.body)), { code: 'sample', code_verifier: verifier });
        return Response.json({ token: 'eyJ.test' });
    };
    const callback = 'https://app.devin.ai/?code=sample&state=';
    await assert.rejects(finishDevinLogin(login, callback + 'other', exchange, signal), /state/);
    assert.equal(requests, 0);
    assert.equal(await finishDevinLogin(login, callback + state, exchange, signal), 'devin-session-token$eyJ.test');
});

test('Devin 登录失败不回显响应正文', async () => {
    const exchange = async () => new Response('sensitive', { status: 401 });
    await assert.rejects(finishDevinLogin(beginDevinLogin(), 'code', exchange, new AbortController().signal), {
        message: 'Devin: Sign-in failed (HTTP 401).'
    });
});

test('Devin CLI 导入只接受会话字段，拒绝重复凭据和非法请求头', () => {
    assert.equal(
        importDevinToken('api_server_url = "https://example.org"\r\nwindsurf_api_key = "sample" # key'),
        'sample'
    );
    assert.equal(importDevinToken("session_token = 'devin-session-token$abc'"), 'devin-session-token$abc');
    assert.throws(() => importDevinToken('api_key = "wrong"'));
    assert.throws(() => importDevinToken('session_token="a"\nsession_token="b"'));
    assert.throws(() => normalizeDevinToken('abc\r\nHeader: value'));
});

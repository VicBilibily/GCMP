import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { waitForPagesArtifact } from './index.mjs';

const uploaded = { name: 'github-pages', id: 17076913031 };
const expected = String(uploaded.id);

test('部署列表中只有本次上传的同名产物时立即放行', async t => {
    const listArtifacts = t.mock.fn(async () => ({ artifacts: [{ name: 'other', id: 1 }, uploaded] }));
    await waitForPagesArtifact({ listArtifacts }, expected);
    assert.equal(listArtifacts.mock.callCount(), 1);
});

test('列表为空、仅有旧产物或同名产物不唯一时等待，直到 ID 唯一匹配', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const old = { name: 'github-pages', id: 1 };
    const results = [[], [old], [old, uploaded], [uploaded]];
    const listArtifacts = t.mock.fn(async () => ({ artifacts: results.shift() }));
    const ready = waitForPagesArtifact({ listArtifacts }, expected);
    for (let calls = 1; calls <= 3; calls++) {
        await setImmediate();
        t.mock.timers.tick(2999);
        await setImmediate();
        assert.equal(listArtifacts.mock.callCount(), calls);
        t.mock.timers.tick(1);
    }
    await ready;
    assert.equal(listArtifacts.mock.callCount(), 4);
});

test('即使列表查询一直没有响应，60 秒后也会失败', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = waitForPagesArtifact({ listArtifacts: () => new Promise(() => {}) }, expected);
    t.mock.timers.tick(60_000);
    await assert.rejects(pending, /Timed out after 60s waiting for github-pages ID 17076913031/);
});

test('上传步骤未返回 ID 时不查询，SDK 错误不被当作空列表', async () => {
    const client = { listArtifacts: async () => { throw new Error('Permission denied'); } };
    await assert.rejects(waitForPagesArtifact(client, ''), /artifact_id/);
    await assert.rejects(waitForPagesArtifact(client, expected), /Permission denied/);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { BinaryWriter } from '@bufbuild/protobuf/wire';
import { decodeDevinQuota } from '../../quota/devinQuota';
import { UsageParser } from '../../usages/fileLogger/usageParser';
import { calculateCostWithBreakdown } from '../../utils/pricing/costCalculator';
import { decodeCatalog, resolveVariant } from './catalog';
import { decodeConnect, envelope } from './connect';
import { DevinStream, localCallId, rawCallId } from './stream';
import { encodeChat, ProtoMessage } from './wire';

function catalogRow(uid: string, name: string, price: number, disabled = false): Uint8Array {
    const row = new BinaryWriter().tag(1, 2).string(name).tag(22, 2).string(uid).tag(18, 0).uint32(262144);
    row.tag(4, 0).bool(disabled).tag(5, 0).bool(true).tag(30, 2).fork().tag(1, 2).string(name).join();
    for (const [label, value] of Object.entries({
        Input: price,
        Output: 2,
        'Cached Input': 0.1,
        'Cache Write': 1.25
    })) {
        row.tag(32, 2).fork().tag(1, 2).string(label).tag(2, 5).float(value).tag(3, 2).string('1M tokens').join();
    }
    return row.finish();
}

test('Devin 目录按实际 UID 合并推理档位，独立保留不同速度和价格', () => {
    const catalog = new BinaryWriter();
    catalog.tag(1, 2).bytes(catalogRow('swe-1-7-low', 'SWE-1.7 Low', 1));
    catalog.tag(1, 2).bytes(catalogRow('swe-1-7', 'SWE-1.7', 2));
    catalog.tag(1, 2).bytes(catalogRow('swe-1-7-low-lightning', 'SWE-1.7 Lightning', 3));
    catalog.tag(1, 2).bytes(catalogRow('test-low-priority', 'Test Low Thinking Priority', 2));
    catalog.tag(1, 2).bytes(catalogRow('disabled', 'Unavailable', 0, true));
    const models = decodeCatalog(catalog.finish());
    assert.deepEqual(
        models.map(model => model.name),
        ['SWE-1.7', 'SWE-1.7 Lightning', 'Test Priority']
    );
    const [model] = models;
    assert.equal(model.maxInputTokens + model.maxOutputTokens, 262144);
    assert.deepEqual(model.reasoningEffort, ['low', 'max']);
    assert.equal(resolveVariant(model, { reasoningEffort: 'max' }).uid, 'swe-1-7');
    assert.equal(resolveVariant(model, { reasoningEffort: 'low' }).tokenPricing?.inputPrice, 1);
    assert.equal(resolveVariant(models[1]).uid, 'swe-1-7-low-lightning');
    assert.throws(() => resolveVariant(model, { reasoningEffort: 'high' }));
    assert.throws(() => decodeCatalog(new Uint8Array()));
});

test('Devin 推理档位与同名的独立模型不会覆盖彼此', () => {
    const ids = ['test', 'test-medium', 'test-medium-high'];
    const catalog = new BinaryWriter();
    for (const uid of ids) {
        catalog.tag(1, 2).bytes(catalogRow(uid, uid, 1));
    }
    assert.deepEqual(
        decodeCatalog(catalog.finish()).map(model => model.id),
        ids
    );
});

test('Devin 配额按重置时间还原零余额，忽略套餐隐藏的周期', () => {
    const status = new BinaryWriter().tag(1, 2).fork().tag(13, 2).fork();
    status.tag(1, 2).fork().tag(2, 2).string('Pro').tag(37, 0).bool(true).join();
    status.tag(17, 0).uint32(1800000000).tag(15, 0).uint32(90);
    assert.deepEqual(decodeDevinQuota(status.join().join().finish()), {
        plan: 'Pro',
        periods: [{ label: 'daily', remaining: 0, resetAt: 1800000000000 }]
    });
});

function frame(flags: number, content = '') {
    const data = envelope(flags & 1 ? gzipSync(content) : Buffer.from(content));
    data[0] = flags;
    return data;
}

async function readFrames(...frames: Uint8Array[]) {
    async function* chunks() {
        for (const byte of Buffer.concat(frames)) {
            yield Uint8Array.of(byte);
        }
    }
    const output: string[] = [];
    for await (const payload of decodeConnect(chunks())) {
        output.push(Buffer.from(payload).toString());
    }
    return output;
}

test('Connect 支持任意分片、gzip 和空结束帧，拒绝截断与越界', async () => {
    assert.deepEqual(await readFrames(frame(0, 'a'), frame(1, '中文'), frame(2)), ['a', '中文']);
    assert.deepEqual(await readFrames(frame(3, '{}')), []);
    await assert.rejects(readFrames(frame(0, 'ok')), { code: 'ECONNRESET' });
    await assert.rejects(readFrames(frame(2), frame(0)), /after Connect trailer/);
    await assert.rejects(readFrames(Uint8Array.of(0, 255, 255, 255, 255)), /header/);
});

test('Connect 错误区分临时限流和订阅额度耗尽，不回显正文', async () => {
    const fail = (code: string, message: string) => readFrames(frame(2, JSON.stringify({ error: { code, message } })));
    await assert.rejects(fail('resource_exhausted', 'daily quota reached'), {
        status: 429,
        code: 'usage_limit_reached'
    });
    await assert.rejects(fail('resource_exhausted', 'retry later'), { status: 429, code: undefined });
    await assert.rejects(fail('unauthenticated', 'sensitive'), { status: 401, message: /^Devin: Session expired/ });
});

function createStream() {
    const calls: [string, string, object][] = [];
    const text: string[] = [];
    const stream = new DevinStream(
        {
            reportText: value => text.push(value),
            reportToolCall: (id, name, input) => calls.push([rawCallId(id), name, input]),
            bufferThinking() {},
            setResponseId() {}
        },
        [
            {
                name: 'read',
                description: 'Read',
                inputSchema: { type: 'object', properties: { key: { type: 'number' } } }
            },
            { name: 'list', description: 'List' }
        ]
    );
    return { stream, calls, text };
}

function call(id: string, args: string, name = 'read') {
    const delta = new BinaryWriter().tag(6, 2).fork();
    return delta.tag(1, 2).string(id).tag(2, 2).string(name).tag(3, 2).string(args).join().finish();
}

test('Devin 只为无参工具补齐省略的空参数', () => {
    const { stream, calls } = createStream();
    const delta = new BinaryWriter().tag(6, 2).fork().tag(1, 2).string('a').tag(2, 2).string('list');
    stream.accept(delta.join().finish());
    stream.accept(call('b', '', 'list'));
    stream.finish();
    assert.deepEqual(calls, [
        ['a', 'list', {}],
        ['b', 'list', {}]
    ]);
    for (const invalid of [call('c', ''), call('c', '{', 'list'), call('c', '', 'unknown')]) {
        const next = createStream();
        next.stream.accept(invalid);
        assert.throws(() => next.stream.finish());
    }
});

test('Devin 按 ID 合并交错的工具参数，整批校验后才派发', () => {
    const { stream, calls } = createStream();
    stream.accept(call('a#1', '{"key":'));
    stream.accept(call('a#2', '{}'));
    stream.accept(call('', '42}', ''));
    assert.deepEqual(calls, []);
    assert.equal(stream.finish().finishReason, 'tool_calls');
    assert.deepEqual(calls, [
        ['a#1', 'read', { key: 42 }],
        ['a#2', 'read', {}]
    ]);
    assert.equal(rawCallId(localCallId('gcmp_devin_x')), 'gcmp_devin_x');
    for (const invalid of [call('b', '{'), call('b', '{}', 'unknown')]) {
        const next = createStream();
        next.stream.accept(call('a', '{}'));
        next.stream.accept(invalid);
        assert.throws(() => next.stream.finish());
        assert.deepEqual(next.calls, []);
    }
});

test('Devin 按字节拼接 UTF-8 和二进制签名，不重复计入缓存写入', () => {
    const { stream, text } = createStream();
    stream.accept(Buffer.from('1a01e45201ff', 'hex'));
    stream.accept(Buffer.from('1a02b8ad520100', 'hex'));
    const usage = new BinaryWriter().tag(7, 2).fork();
    usage.tag(2, 0).uint32(3).tag(3, 0).uint32(10).tag(4, 0).uint32(14361).tag(5, 0).uint32(50);
    stream.accept(usage.join().finish());
    assert.equal(stream.finish().signature, '/wA=');
    assert.deepEqual(text, ['中']);
    assert.ok(stream.usage);
    assert.equal(UsageParser.parseRawUsage(stream.usage).actualInput, 14414);
    const data = new BinaryWriter()
        .tag(1, 2)
        .bytes(catalogRow('test', 'Test', 1))
        .finish();
    const pricing = resolveVariant(decodeCatalog(data)[0]).tokenPricing;
    assert.equal(calculateCostWithBreakdown(stream.usage, pricing)?.total, 0.017979);
});

test('Devin 仅在用量两种口径吻合时扣除已经计入输入的写缓存', () => {
    const dimensions = new BinaryWriter().tag(28, 2).fork().tag(1, 2).string('Token Usage');
    const counts = { input_tokens: 100, cache_write_tokens: 50, cached_input_tokens: 20 };
    for (const [key, count] of Object.entries(counts)) {
        dimensions.tag(2, 2).fork().tag(5, 2).string(key).tag(4, 2).fork().tag(2, 5).float(count).join().join();
    }
    const display = dimensions.join().finish();
    for (const [input, read, expected] of [
        [100, 20, 50],
        [100, 15, 100],
        [2, 20, 2],
        [0, 20, 0]
    ]) {
        const { stream } = createStream();
        stream.accept(display);
        const usage = new BinaryWriter().tag(7, 2).fork();
        stream.accept(usage.tag(2, 0).uint32(input).tag(4, 0).uint32(50).tag(5, 0).uint32(read).join().finish());
        assert.equal(stream.usage?.input_tokens, expected);
    }
});

test('Devin 回放保留脱敏标记和签名，不发送已隐藏的思考原文', () => {
    const { stream } = createStream();
    stream.accept(
        new BinaryWriter().tag(3, 2).string('ok').tag(11, 0).bool(true).tag(20, 2).bytes(Uint8Array.of(255)).finish()
    );
    const { thinkingRedacted, geminiSignature } = stream.finish();
    assert.equal(geminiSignature, '/w==');
    const request = encodeChat('fake', {
        uid: 'model',
        sessionId: 'session',
        maxOutputTokens: 128,
        tools: [],
        system: '',
        prompts: [
            {
                source: 2,
                text: 'ok',
                thinkingRedacted,
                thinking: 'private',
                geminiSignature: Buffer.from(geminiSignature, 'base64')
            }
        ]
    });
    const prompt = new ProtoMessage(request).message(3);
    assert.equal(prompt?.number(13), 1);
    assert.equal(prompt?.string(11), '');
    assert.equal(prompt?.values(17)[0][0], 255);
    assert.throws(() => createStream().stream.finish(), { status: 502 });
});

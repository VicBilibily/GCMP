import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import test, { mock } from 'node:test';
import Ajv from 'ajv';
import { BinaryWriter } from '@bufbuild/protobuf/wire';
import type { GCMPConfig } from '../utils/config/configManager';
import { DevinUsage, Message } from './devin/protocol';
import { IMAGE_UNAVAILABLE_PLACEHOLDER, UNSUPPORTED_IMAGE_PLACEHOLDER } from './imagePlaceholder';
import { CustomDataPartMimeTypes } from './types';

class TextPart {
    constructor(public value: string) {}
}
class DataPart {
    constructor(
        public data: Uint8Array,
        public mimeType: string
    ) {}
}
class Call {
    name = 'read';
    input = {};
    constructor(public callId: string) {}
}
class Result {
    constructor(
        public callId: string,
        public content: unknown[]
    ) {}
}
const role = { User: 1, Assistant: 2, System: 3 };
const vscode = {
    env: { language: 'en' },
    EventEmitter: class {},
    Uri: { parse: (value: string) => value },
    LanguageModelChatMessageRole: role,
    LanguageModelTextPart: TextPart,
    LanguageModelDataPart: DataPart,
    LanguageModelToolCallPart: Call,
    LanguageModelToolResultPart: Result
};

const require = createRequire(import.meta.url);
const original = Module.prototype.require;
const stub = mock.method(Module.prototype, 'require', function (this: Module, id: string) {
    if (id === 'vscode') {
        return vscode;
    }
    return id.endsWith('?raw') ? '' : original.call(this, id);
});
const { convertMessages } = require('./devin/messages') as typeof import('./devin/messages');
const { ConfigManager } = require('../utils/config/configManager') as typeof import('../utils/config/configManager');
const { JsonSchemaProvider } =
    require('../utils/config/jsonSchemaProvider') as typeof import('../utils/config/jsonSchemaProvider');
stub.mock.restore();

test('Devin 允许覆盖代理和请求调度，保留固定端点', t => {
    t.mock.method(ConfigManager, 'getConfigProvider', () => ({}));
    const validate = new Ajv({ strict: false, validateFormats: false }).compile(JsonSchemaProvider.getSettingsSchema());
    const proxy = { proxy: 'http://localhost:8080', models: [{ id: 'swe', proxy: 'noproxy' }] };
    const devin = { ...proxy, retry: { maxAttempts: 1 }, limit: { parallel: 1 } };
    assert.equal(validate({ 'gcmp.machineOverrides': { devin: proxy }, 'gcmp.providerOverrides': { devin } }), true);
    assert.equal(validate({ 'gcmp.providerOverrides': { devin: { baseUrl: 'https://example.test' } } }), false);
});

for (const key of ['machineOverrides', 'providerOverrides'] as const) {
    test(`Devin 代理独立于 Compatible，并尊重 ${key} 的模型配置`, t => {
        const config = { proxy: 'http://global', providerOverrides: {}, machineOverrides: {} } as GCMPConfig;
        t.mock.method(ConfigManager, 'getConfig', () => config);
        config[key].compatible = { proxy: 'http://compatible' };
        assert.equal(ConfigManager.resolveProxyForModel(undefined, 'devin'), 'http://global');
        config[key].devin = { proxy: 'http://devin', models: [{ id: 'swe', proxy: 'noproxy' }] };
        assert.equal(ConfigManager.resolveProxyForModel(undefined, 'devin'), 'http://devin');
        assert.equal(ConfigManager.resolveProxyForModel({ id: 'swe' }, 'devin'), 'noproxy');
    });
}

test('并行工具结果先于补充文本，重复结果丢弃，缺失调用的结果保留说明', () => {
    const a = new Result('a', [new TextPart('A')]);
    const { prompts } = convertMessages(
        [
            { role: role.Assistant, content: [new Call('a'), new Call('b')] },
            { role: role.User, content: [a, new TextPart('follow-up')] },
            { role: role.Assistant, content: [new DataPart(Buffer.from('{}'), 'usage')] },
            { role: role.User, content: [a, new Result('b', [new TextPart('B')])] },
            { role: role.User, content: [new Result('c', [new TextPart('C')])] }
        ] as never,
        false
    );
    assert.deepEqual(
        prompts.map(p => [p.source, p.text]),
        [
            [2, ''],
            [4, 'A'],
            [4, 'B'],
            [1, 'follow-up'],
            [1, '[Tool result]\nC']
        ]
    );
});

test('仅解码明确的文本类型，过滤内部数据，为无法发送的图片保留说明', () => {
    const messages = [
        {
            role: role.User,
            content: [
                'text/plain',
                'text/markdown',
                'application/x-internal',
                ...Object.values(CustomDataPartMimeTypes)
            ].map(mime => new DataPart(Buffer.from(mime), mime))
        },
        { role: role.Assistant, content: [new Call('a')] },
        { role: role.User, content: [new Result('a', [new DataPart(Buffer.from('img'), 'image/png')])] },
        { role: role.User, content: [new DataPart(Buffer.alloc(0), 'image/png')] }
    ] as never;
    const { prompts } = convertMessages(messages, false);
    assert.equal(prompts[0].text, 'text/plaintext/markdown');
    assert.equal(prompts[2].text, IMAGE_UNAVAILABLE_PLACEHOLDER);
    assert.deepEqual(prompts[2].images, []);
    const vision = convertMessages(messages, true).prompts;
    assert.equal(vision[2].images[0].data, 'aW1n');
    assert.equal(vision[3].text, UNSUPPORTED_IMAGE_PLACEHOLDER);
});

function dimensions() {
    const writer = new BinaryWriter().tag(28, 2).fork().tag(1, 2).string('Token Usage');
    for (const [name, value] of Object.entries({ input_tokens: 100, output_tokens: 20, cached_input_tokens: 10 })) {
        writer.tag(2, 2).fork().tag(5, 2).string(name).tag(4, 2).fork().tag(2, 5).float(value).join().join();
    }
    return new Message(writer.join().finish());
}

test('仅有 Field 28 时读取 Token Usage', () => {
    const usage = new DevinUsage();
    usage.read(dimensions());
    assert.deepEqual(usage.getUsage(), {
        input_tokens: 100,
        output_tokens: 20,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 10
    });
});

test('Field 28 只补齐缺失值，保留 Field 7 的显式零值，跨帧不重复计数', () => {
    const primary = new BinaryWriter().tag(7, 2).fork().tag(2, 0).uint32(80).tag(5, 0).uint32(0).join();
    const frame = new Message(primary.finish());
    for (const frames of [
        [frame, dimensions()],
        [dimensions(), frame]
    ]) {
        const usage = new DevinUsage();
        frames.forEach(value => usage.read(value));
        assert.deepEqual(usage.getUsage(), {
            input_tokens: 80,
            output_tokens: 20,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0
        });
    }
});

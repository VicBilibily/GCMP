import assert from 'node:assert/strict';
import { BinaryWriter } from '@bufbuild/protobuf/wire';
import { encodeEnvelope } from '@connectrpc/connect/protocol';
import * as vscode from 'vscode';
import { DEVIN_SESSION } from '../../src/cli/auth/devinAuth';
import { DevinHandler } from '../../src/handlers/devin/devinHandler';
import { Message } from '../../src/handlers/devin/protocol';
import { DevinProvider } from '../../src/providers/devinProvider';
import { ConfigManager } from '../../src/utils/config/configManager';

suite('Devin Connect', () => {
    const original = ConfigManager.createProxyAwareFetch;
    const headers = { 'Content-Type': 'application/connect+proto' };
    const options = {
        requestInitiator: 'test',
        toolMode: vscode.LanguageModelChatToolMode.Auto,
        tools: [{ name: 'read', description: 'Read' }]
    };

    teardown(() => {
        ConfigManager.createProxyAwareFetch = original;
    });

    test('静默发现只读取 Devin 会话，换号后不复用旧目录', async () => {
        let session: string | undefined;
        const context = { secrets: { get: async (key: string) => (key === DEVIN_SESSION ? session : 'other') } };
        const provider = new DevinProvider(context as unknown as vscode.ExtensionContext);
        const cancellation = new vscode.CancellationTokenSource();
        const discover = () => provider.provideLanguageModelChatInformation({ silent: true }, cancellation.token);
        ConfigManager.createProxyAwareFetch = config => async (_, init) => {
            assert.equal(config?.skipHar, true);
            assert.equal(new Headers(init?.headers).get('Authorization'), `Basic ${session}-${session}`);
            const row = new BinaryWriter().tag(1, 2).fork().tag(22, 2).string(session!).tag(18, 0).uint32(8192).join();
            return new Response(row.finish(), { headers: { 'Content-Type': 'application/proto' } });
        };
        try {
            assert.deepEqual(await discover(), []);
            session = 'first';
            assert.equal((await discover())[0].id, 'gcmp.devin:::first');
            session = 'second';
            assert.equal((await discover())[0].id, 'gcmp.devin:::second');
        } finally {
            cancellation.dispose();
            await provider.dispose();
        }
    });

    test('工具分片只在完整结束后派发，后续请求还原调用 ID 和签名', async () => {
        const handler = new DevinHandler();
        const model = {
            id: 'swe-2-high',
            name: 'SWE-2',
            tooltip: '',
            maxInputTokens: 4096,
            maxOutputTokens: 1024,
            capabilities: { toolCalling: true, imageInput: false }
        };
        const parts: vscode.LanguageModelResponsePart2[] = [];
        const progress = { report: (part: vscode.LanguageModelResponsePart2) => parts.push(part) };
        const messages = [vscode.LanguageModelChatMessage.User('test')];
        const chat = () =>
            handler.chat('key', model, messages, options, progress, 'session', new AbortController().signal);
        const first = new BinaryWriter().tag(6, 2).fork().tag(1, 2).string('id#1').tag(2, 2).string('read');
        const second = new BinaryWriter().tag(6, 2).fork().tag(3, 2).string('1}').join().tag(10, 2).string('signature');
        const chunks = [
            encodeEnvelope(0, first.tag(3, 2).string('{"x":').join().finish()),
            encodeEnvelope(0, second.finish())
        ];
        ConfigManager.createProxyAwareFetch = () => async () => new Response(Buffer.concat(chunks), { headers });
        await assert.rejects(chat(), /incomplete/);
        assert.equal(parts.length, 0);
        const end = encodeEnvelope(2, Buffer.from('{}'));
        chunks.push(end);
        await chat();
        const call = parts[0];
        assert.ok(call instanceof vscode.LanguageModelToolCallPart);
        assert.deepEqual(call.input, { x: 1 });
        messages.push(vscode.LanguageModelChatMessage.Assistant([call]));
        messages.push(vscode.LanguageModelChatMessage.User([new vscode.LanguageModelToolResultPart(call.callId, [])]));
        ConfigManager.createProxyAwareFetch = () => async (_, init) => {
            assert.ok(init?.body instanceof Uint8Array);
            const request = new Message(init.body.subarray(5));
            const [, assistant, result] = request.messages(3);
            assert.equal(request.text(21), model.id);
            assert.equal(assistant.text(12), 'signature');
            assert.equal(result.text(7), 'id#1');
            const reply = new BinaryWriter().tag(3, 2).string('ok');
            return new Response(Buffer.concat([encodeEnvelope(0, reply.finish()), end]), { headers });
        };
        await chat();
    });
});

import assert from 'node:assert/strict';
import { BinaryWriter } from '@bufbuild/protobuf/wire';
import { encodeEnvelope } from '@connectrpc/connect/protocol';
import * as vscode from 'vscode';
import { DEVIN_SESSION } from '../../src/cli/auth/devinAuth';
import { SDK_EXPLORE_SUBAGENT, SDK_MAIN } from '../../src/handlers/classification/testFixtures/sdkPurposeSamples';
import { Message } from '../../src/handlers/devin/protocol';
import { DevinProvider } from '../../src/providers/devinProvider';
import { RateLimiter } from '../../src/rateLimit/rateLimiter';
import { ConfigManager } from '../../src/utils/config/configManager';

suite('Devin Connect', () => {
    const original = ConfigManager.createProxyAwareFetch;
    const overrides = ConfigManager.getProviderOverrides;
    const headers = { 'Content-Type': 'application/connect+proto' };
    const end = encodeEnvelope(2, Buffer.from('{}'));
    const text = () => new BinaryWriter().tag(3, 2).string('ok');
    const success = (body = text()) =>
        new Response(Buffer.concat([encodeEnvelope(0, body.finish()), end]), { headers });
    const user = vscode.LanguageModelChatMessage.User('test');
    const requests: Message[] = [];
    const reported: vscode.LanguageModelResponsePart2[] = [];
    let session: string | undefined;
    let context: vscode.ExtensionContext;
    let provider: DevinProvider;
    let cancellation: vscode.CancellationTokenSource;
    let respond: () => Response | Promise<Response>;

    setup(() => {
        session = 'swe';
        context = {
            subscriptions: [],
            secrets: { get: async (key: string) => (key === DEVIN_SESSION ? session : 'other') }
        } as unknown as vscode.ExtensionContext;
        provider = new DevinProvider(context);
        cancellation = new vscode.CancellationTokenSource();
        requests.length = 0;
        reported.length = 0;
        respond = success;
        ConfigManager.createProxyAwareFetch = config => async (url, init) => {
            assert.equal(config?.providerKey, 'devin');
            assert.equal(config.skipHar, true);
            assert.equal(new Headers(init?.headers).get('Authorization'), `Basic ${session}-${session}`);
            if (String(url).endsWith('/GetCliModelConfigs')) {
                assert.equal(config.modelConfig, undefined);
                const row = new BinaryWriter()
                    .tag(1, 2)
                    .fork()
                    .tag(22, 2)
                    .string(session!)
                    .tag(18, 0)
                    .uint32(8192)
                    .join();
                return new Response(row.finish(), { headers: { 'Content-Type': 'application/proto' } });
            }
            assert.equal(config.modelConfig?.id, session);
            assert.ok(init?.body instanceof Uint8Array);
            requests.push(new Message(init.body.subarray(5)));
            return respond();
        };
    });

    teardown(async () => {
        ConfigManager.createProxyAwareFetch = original;
        ConfigManager.getProviderOverrides = overrides;
        cancellation.dispose();
        context.subscriptions.forEach(item => item.dispose());
        await provider.dispose();
    });

    const discover = () => provider.provideLanguageModelChatInformation({ silent: true }, cancellation.token);
    const chat = async (messages = [user], conversationId?: string, token = cancellation.token) => {
        const [model] = await discover();
        const start = reported.length;
        await provider.provideLanguageModelChatResponse(
            model,
            messages,
            {
                requestInitiator: conversationId ? 'core' : 'github.copilot-chat',
                modelOptions: conversationId ? { _conversationId: conversationId } : undefined,
                toolMode: vscode.LanguageModelChatToolMode.Auto,
                tools: [{ name: 'read', description: 'Read' }]
            },
            { report: part => reported.push(part) },
            token
        );
        return reported
            .slice(start)
            .filter(
                part =>
                    part instanceof vscode.LanguageModelTextPart ||
                    part instanceof vscode.LanguageModelDataPart ||
                    part instanceof vscode.LanguageModelToolCallPart
            );
    };
    const thread = (request: Message) => request.messages(15)[0].text(1);

    test('静默发现只读取 Devin 会话，换号后不复用旧目录', async () => {
        session = undefined;
        assert.deepEqual(await discover(), []);
        session = 'first';
        assert.equal((await discover())[0].id, 'gcmp.devin:::first');
        session = 'second';
        assert.equal((await discover())[0].id, 'gcmp.devin:::second');
    });

    test('工具分片收到合法结束帧后才派发，仅回传工具调用也能恢复线程和签名', async () => {
        const first = new BinaryWriter().tag(6, 2).fork().tag(1, 2).string('id#1').tag(2, 2).string('read');
        const second = new BinaryWriter().tag(6, 2).fork().tag(3, 2).string('1}').join().tag(10, 2).string('signature');
        const chunks = [
            encodeEnvelope(0, first.tag(3, 2).string('{"x":').join().finish()),
            encodeEnvelope(0, second.finish())
        ];
        respond = () => new Response(Buffer.concat(chunks), { headers });
        await assert.rejects(chat(), /incomplete/);
        chunks.push(encodeEnvelope(2, Buffer.alloc(0)));
        await assert.rejects(chat(), /invalid end stream/);
        assert.equal(reported.length, 0);
        chunks[2] = end;
        const [call] = await chat();
        assert.ok(call instanceof vscode.LanguageModelToolCallPart);
        assert.deepEqual(call.input, { x: 1 });
        respond = success;
        const assistant = vscode.LanguageModelChatMessage.Assistant([call]);
        const result = vscode.LanguageModelChatMessage.User([new vscode.LanguageModelToolResultPart(call.callId, [])]);
        await chat([user, assistant, result]);
        assert.equal(thread(requests[2]), thread(requests[3]));
        const [, previous, tool] = requests[3].messages(3);
        assert.equal(previous.text(12), 'signature');
        assert.equal(tool.text(7), 'id#1');
        await chat([
            vscode.LanguageModelChatMessage.User([vscode.LanguageModelDataPart.text('edited')]),
            assistant,
            result
        ]);
        assert.equal(requests[4].messages(3)[0].text(3), 'edited');
        assert.equal(requests[4].messages(3)[1].text(12), '');
    });

    for (const [name, prompt] of [
        ['主代理', SDK_MAIN],
        ['子代理', SDK_EXPLORE_SUBAGENT]
    ]) {
        test(`${name}签名只跟随原回复，同文重新生成不沿用旧签名`, async () => {
            const history = [
                new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.System, prompt),
                user
            ];
            const run = (messages = history) => chat(messages, 'conversation');
            respond = () => success(text().tag(10, 2).string('signature'));
            const signed = await run();
            respond = success;
            const unsigned = await run();
            const follow = (parts: typeof signed) =>
                run([...history, vscode.LanguageModelChatMessage.Assistant(parts), user]);
            await follow(signed);
            await follow(unsigned);
            assert.equal(thread(requests[0]), thread(requests[2]));
            assert.equal(requests[2].messages(3)[1].text(12), 'signature');
            assert.equal(requests[3].messages(3)[1].text(12), '');
        });
    }

    test('503 可在预算内重试，关闭重试后保留 HTTP 状态', async () => {
        const retry = { enabled: true, maxAttempts: 1, initialDelayMs: 1 };
        ConfigManager.getProviderOverrides = () => ({ devin: { retry } });
        respond = () => (requests.length === 2 ? success() : new Response(null, { status: 503 }));
        await chat();
        assert.equal(requests.length, 2);
        await assert.rejects(chat(), { status: 503 });
        assert.equal(requests.length, 4);
        retry.enabled = false;
        await assert.rejects(chat(), { status: 503 });
        assert.equal(requests.length, 5);
    });

    test('输出后连接中断不重试', async () => {
        ConfigManager.getProviderOverrides = () => ({
            devin: { retry: { enabled: true, maxAttempts: 1, initialDelayMs: 1 } }
        });
        respond = () =>
            new Response(
                new ReadableStream({
                    start(controller) {
                        controller.enqueue(encodeEnvelope(0, text().finish()));
                        setTimeout(() => controller.error(new Error('terminated')), 10);
                    }
                }),
                { headers }
            );
        await assert.rejects(chat(), /terminated/);
        assert.ok(reported[0] instanceof vscode.LanguageModelTextPart);
        assert.equal(requests.length, 1);
    });

    test('并发上限为 1，成功、失败和取消后均可继续请求', async () => {
        RateLimiter.initialize(context);
        ConfigManager.getProviderOverrides = () => ({ devin: { limit: { parallel: 1 } } });
        let active = 0;
        let peak = 0;
        respond = async () => {
            peak = Math.max(peak, ++active);
            await new Promise(resolve => setTimeout(resolve, 30));
            active--;
            return success();
        };
        await Promise.all([chat(), chat()]);
        assert.equal(peak, 1);
        respond = () => new Response(null, { status: 401 });
        await assert.rejects(chat(), { status: 401 });
        const source = new vscode.CancellationTokenSource();
        respond = () => {
            source.cancel();
            return new Response(null, { status: 503 });
        };
        await assert.rejects(chat([user], undefined, source.token), vscode.CancellationError);
        source.dispose();
        respond = success;
        await chat();
        assert.equal(requests.length, 5);
    });
});

import assert from 'node:assert/strict';
import { BinaryWriter } from '@bufbuild/protobuf/wire';
import * as vscode from 'vscode';

import { DEVIN_SESSION_KEY } from '../../src/cli/auth/devinAuth';
import { resolveVariant } from '../../src/handlers/devin/catalog';
import { envelope } from '../../src/handlers/devin/connect';
import { handleDevinRequest } from '../../src/handlers/devin/devinHandler';
import { convertDevinMessages } from '../../src/handlers/devin/messages';
import { ProtoMessage } from '../../src/handlers/devin/wire';
import { decodeStatefulMarker } from '../../src/handlers/stateful/statefulMarker';
import { filterStatefulReplay, SdkReplayCache } from '../../src/handlers/stateful/statefulReplay';
import { CustomDataPartMimeTypes } from '../../src/handlers/types';
import { configProviders } from '../../src/providers/config';
import { DevinProvider } from '../../src/providers/devinProvider';
import { TokenUsagesManager, type UpdateActualTokensParams } from '../../src/usages/usagesManager';
import { ConfigManager } from '../../src/utils/config/configManager';
import { hasFinalStatusRecorded } from '../../src/utils/runtime/finalStatusMarker';

suite('Devin Connect', () => {
    const config = configProviders.devin.models[0];
    const model = { ...config, family: 'devin', version: '1' };
    const fetchFactory = ConfigManager.createProxyAwareFetch;
    const overrides = ConfigManager.getProviderOverrides;
    let updateUsage: typeof TokenUsagesManager.instance.updateActualTokens;
    let cancellation: vscode.CancellationTokenSource;
    let parts: vscode.LanguageModelResponsePart2[];
    let records: UpdateActualTokensParams[];

    setup(() => {
        cancellation = new vscode.CancellationTokenSource();
        parts = [];
        records = [];
        updateUsage = TokenUsagesManager.instance.updateActualTokens;
        TokenUsagesManager.instance.updateActualTokens = record => records.push(record);
    });

    teardown(() => {
        cancellation.dispose();
        ConfigManager.createProxyAwareFetch = fetchFactory;
        ConfigManager.getProviderOverrides = overrides;
        TokenUsagesManager.instance.updateActualTokens = updateUsage;
    });

    function chat(onPart?: (part: vscode.LanguageModelResponsePart2) => void) {
        return handleDevinRequest(
            model,
            config,
            [vscode.LanguageModelChatMessage.User('request')],
            {
                requestInitiator: 'test',
                toolMode: vscode.LanguageModelChatToolMode.Auto,
                tools: [{ name: 'read', description: 'Read file' }],
                modelConfiguration: { reasoningEffort: 'high' }
            },
            {
                report(part) {
                    parts.push(part);
                    onPart?.(part);
                }
            },
            'request',
            'session',
            cancellation.token,
            'fake',
            () => {},
            false
        );
    }

    test('静默发现只使用独立凭据，用户定价覆盖所有档位', async () => {
        let session: string | undefined;
        const context = { secrets: { get: async (key: string) => (key === DEVIN_SESSION_KEY ? session : 'other') } };
        const tokenPricing = { inputPrice: 15, outputPrice: 25, cacheWritePrice: 3 };
        ConfigManager.getProviderOverrides = () => ({ devin: { models: [{ id: 'test', tokenPricing }] } });
        ConfigManager.createProxyAwareFetch = () => async () => {
            const catalog = new BinaryWriter();
            for (const uid of ['test-low', 'test-high']) {
                catalog.tag(1, 2).fork().tag(22, 2).string(uid).tag(18, 0).uint32(131072).join();
            }
            return new Response(catalog.finish(), { headers: { 'Content-Type': 'application/proto' } });
        };
        const provider = new DevinProvider(
            context as unknown as vscode.ExtensionContext,
            'devin',
            configProviders.devin
        );
        const discover = () => provider.provideLanguageModelChatInformation({ silent: true }, cancellation.token);
        try {
            assert.deepEqual(await discover(), []);
            session = 'fake';
            const refreshed = new Promise<void>(resolve => provider.onDidChangeLanguageModelChatInformation(resolve));
            await discover();
            await refreshed;
            const [info] = await discover();
            assert.equal(info.id, 'gcmp.devin:::test');
            assert.equal(info.inputCost, 15);
            const [live] = provider.providerConfig.models;
            assert.deepEqual(resolveVariant(live, { reasoningEffort: 'high' }).tokenPricing, tokenPricing);
            session = undefined;
            provider.invalidateAndNotify();
            assert.deepEqual(await discover(), []);
        } finally {
            await provider.dispose();
        }
    });

    test('请求使用实际 UID，SDK 多轮调用只回放匹配的工具签名', async () => {
        ConfigManager.createProxyAwareFetch = options => async (url, init) => {
            assert.equal(options?.skipHar, true);
            assert.equal(url, 'https://server.codeium.com/exa.api_server_pb.ApiServerService/GetChatMessage');
            assert.equal(new Headers(init?.headers).get('Authorization'), 'Basic fake-fake');
            assert.ok(init?.body instanceof Uint8Array);
            const request = new ProtoMessage(init.body.subarray(5));
            assert.equal(request.message(1)?.string(3), 'fake');
            assert.equal(request.string(21), 'swe-2-1-high');
            assert.equal(request.message(3)?.string(3), 'request');
            assert.equal(request.message(10)?.string(1), 'read');
            const body = new BinaryWriter().tag(9, 2).string('think').tag(10, 2).bytes(Uint8Array.of(255));
            body.tag(6, 2).fork().tag(1, 2).string('call#1').tag(2, 2).string('read').tag(3, 2).string('{}').join();
            body.tag(7, 2).fork().tag(2, 0).uint32(10).tag(3, 0).uint32(2).join();
            const response = Buffer.concat([envelope(body.finish()), Uint8Array.of(2, 0, 0, 0, 0)]);
            return new Response(response, { headers: { 'Content-Type': 'application/connect+proto' } });
        };
        await chat();
        assert.deepEqual(
            records.map(record => record.status),
            ['completed']
        );
        const call = parts.find(part => part instanceof vscode.LanguageModelToolCallPart);
        const data = parts.find(
            part =>
                part instanceof vscode.LanguageModelDataPart && part.mimeType === CustomDataPartMimeTypes.StatefulMarker
        );
        assert.ok(call && data instanceof vscode.LanguageModelDataPart);
        const marker = decodeStatefulMarker(data.data)?.marker;
        assert.ok(marker);
        const cache = new SdkReplayCache();
        const identity = { ...marker, credentialId: 'first' };
        cache.rememberNativeReplay(marker, identity);
        const history = [
            vscode.LanguageModelChatMessage.Assistant([call]),
            vscode.LanguageModelChatMessage.User([
                new vscode.LanguageModelToolResultPart(call.callId, [new vscode.LanguageModelTextPart('result')])
            ])
        ];
        const replay = filterStatefulReplay(history, identity, cache);
        const { prompts } = convertDevinMessages(replay, 'swe-2-1-high', true);
        assert.equal(prompts[0].thinking, 'think');
        assert.deepEqual([...(prompts[0].signature ?? [])], [255]);
        assert.equal(prompts[0].calls?.[0].id, 'call#1');
        assert.equal(prompts[1].resultId, 'call#1');
        assert.equal(convertDevinMessages(replay, 'swe-2-1-low', true).prompts[0].signature, undefined);
        assert.equal(cache.getNativeReplay(history[0].content, { ...identity, credentialId: 'other' }), undefined);
        cache.rememberNativeReplay({ ...marker, devin: { uid: 'swe-2-1-low', signature: 'AA==' } }, identity);
        assert.equal(cache.getNativeReplay(history[0].content, identity), undefined);
        cache.dispose();
    });

    test('收到用量时同步取消，不重复写入完成和取消两条记录', async () => {
        ConfigManager.createProxyAwareFetch = () => async () => {
            const body = new BinaryWriter().tag(3, 2).string('ok').tag(7, 2).fork().tag(2, 0).uint32(2).join();
            return new Response(Buffer.concat([envelope(body.finish()), Uint8Array.of(2, 0, 0, 0, 0)]), {
                headers: { 'Content-Type': 'application/connect+proto' }
            });
        };
        const result = chat(part => {
            if (part instanceof vscode.LanguageModelDataPart && part.mimeType === CustomDataPartMimeTypes.Usage) {
                cancellation.cancel();
            }
        });
        await assert.rejects(result, hasFinalStatusRecorded);
        assert.deepEqual(
            records.map(record => record.status),
            ['cancelled']
        );
    });

    test('用户取消时终止请求，仅结算一次', async () => {
        ConfigManager.createProxyAwareFetch = () => async (_, init) => {
            cancellation.cancel();
            assert.equal(init?.signal?.aborted, true);
            throw new DOMException('cancelled', 'AbortError');
        };
        await assert.rejects(
            chat(),
            error => error instanceof vscode.CancellationError && hasFinalStatusRecorded(error)
        );
        assert.deepEqual(
            records.map(record => record.status),
            ['cancelled']
        );
        assert.equal(parts.length, 0);
    });
});

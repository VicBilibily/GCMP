import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { Stream } from 'openai/core/streaming';

const require = createRequire(import.meta.url);
const nodeModule = require('node:module') as { prototype: { require(id: string): unknown } };
const originalRequire = nodeModule.prototype.require;
nodeModule.prototype.require = function (id: string): unknown {
    return id === 'vscode' ? {} : originalRequire.call(this, id);
};
const modules = Promise.all([
    import('./openaiResponsesStreamProcessor'),
    import('./transport/responsePreprocessor')
]).finally(() => {
    nodeModule.prototype.require = originalRequire;
});

const message = (text: string) => ({
    id: 'msg',
    type: 'message',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }]
});
const delta = (text: string) => ({
    type: 'response.output_text.delta',
    item_id: 'msg',
    output_index: 0,
    content_index: 0,
    delta: text
});
const completed = (text: string) => ({ type: 'response.completed', response: { id: 'resp', output: [message(text)] } });

async function consume(events: unknown[], output: string[] = []) {
    const [{ OpenAIResponsesStreamProcessor }] = await modules;
    const processor = new OpenAIResponsesStreamProcessor({
        modelName: 'test',
        displayName: 'test',
        sessionId: 'test',
        token: { isCancellationRequested: false } as never,
        abortController: new AbortController(),
        streamReporter: {
            heartbeat() {},
            markStreamStarted() {},
            flushAll() {
                return true;
            },
            reportText(text: string) {
                output.push(text);
            },
            get hasContent() {
                return output.length > 0;
            }
        } as never
    });
    processor.attach();
    await processor.consume(
        (async function* () {
            yield* events;
        })() as never
    );
    return output.join('');
}

for (const ending of ['', '\n', '\n\n']) {
    test(`integrity: EOF delimiter ${JSON.stringify(ending)}`, async () => {
        const [, { OpenAIResponsePreprocessor }] = await modules;
        const raw = `data: ${JSON.stringify(completed('answer'))}${ending}`;
        const response = await new OpenAIResponsePreprocessor(() => 'test').preprocessSSEResponse(
            new Response(raw, { headers: { 'content-type': 'text/event-stream' } })
        );
        const events = [];
        for await (const event of Stream.fromSSEResponse(response, new AbortController())) {
            events.push(event);
        }
        assert.equal(events.length, ending === '\n\n' ? 1 : 0);
        if (ending !== '\n\n') {
            await assert.rejects(consume(events), /terminal/i);
        }
    });
}
test('integrity: incomplete JSON at EOF is discarded and cannot complete the response', async () => {
    const [, { OpenAIResponsePreprocessor }] = await modules;
    const response = await new OpenAIResponsePreprocessor(() => 'test').preprocessSSEResponse(
        new Response('data: {"type":', { headers: { 'content-type': 'text/event-stream' } })
    );
    const events = [];
    for await (const event of Stream.fromSSEResponse(response, new AbortController())) {
        events.push(event);
    }
    assert.equal(events.length, 0);
    await assert.rejects(consume(events), /terminal/i);
});
for (const endpoint of ['/responses', '/responses?route=test', '/responses/', '/custom-stream', '/chat/completions']) {
    for (const width of [1, 4096]) {
        test(`integrity: missing media type preserves upstream error for ${endpoint}, width ${width}`, async () => {
            const [, { OpenAIResponsePreprocessor }] = await modules;
            const upstreamError = JSON.stringify({
                error: { message: 'original upstream error', code: 'usage_limit_reached' }
            });
            const bytes = new TextEncoder().encode(`: heartbeat\n\n${upstreamError}`);
            let offset = 0;
            const body = new ReadableStream<Uint8Array>(
                {
                    pull(controller) {
                        if (offset < bytes.length) {
                            controller.enqueue(bytes.subarray(offset, offset + width));
                            offset += width;
                        } else {
                            controller.close();
                        }
                    }
                },
                { highWaterMark: 0 }
            );
            const response = new Response(body);
            Object.defineProperty(response, 'url', { value: `https://example.test/v1${endpoint}` });
            const processed = await new OpenAIResponsePreprocessor(() => 'test').preprocessSSEResponse(response);
            await assert.rejects(
                async () => {
                    for await (const event of Stream.fromSSEResponse(processed, new AbortController())) {
                        assert.fail(`unexpected event: ${JSON.stringify(event)}`);
                    }
                },
                error => error instanceof Error && error.message === upstreamError
            );
            assert.equal(body.locked, false);
        });
    }
}
for (const media of [undefined, 'text/event-stream']) {
    for (const newline of ['\n', '\r\n', '\r']) {
        for (const width of [1, 4096]) {
            for (const prefix of ['heartbeat', 'partial']) {
                test(`integrity: multiline upstream error: ${media ?? 'absent'}, ${JSON.stringify(newline)}, ${width}, ${prefix}`, async () => {
                    const [, { OpenAIResponsePreprocessor }] = await modules;
                    const upstreamError = {
                        error: { message: 'original upstream error', code: 'usage_limit_reached' }
                    };
                    const leading = prefix === 'heartbeat' ? ': heartbeat' : `data: ${JSON.stringify(delta('part'))}`;
                    const bytes = new TextEncoder().encode(
                        `${leading}${newline}${newline}${JSON.stringify(upstreamError, null, 2).replace(/\n/g, newline)}`
                    );
                    let offset = 0;
                    const body = new ReadableStream<Uint8Array>(
                        {
                            pull(controller) {
                                if (offset < bytes.length) {
                                    controller.enqueue(bytes.subarray(offset, offset + width));
                                    offset += width;
                                } else {
                                    controller.close();
                                }
                            }
                        },
                        { highWaterMark: 0 }
                    );
                    const response = await new OpenAIResponsePreprocessor(() => 'test').preprocessSSEResponse(
                        new Response(body, { headers: media ? { 'content-type': media } : {} })
                    );
                    const events: unknown[] = [];
                    await assert.rejects(
                        async () => {
                            for await (const event of Stream.fromSSEResponse(response, new AbortController())) {
                                events.push(event);
                            }
                        },
                        error => {
                            assert.ok(error instanceof Error);
                            assert.deepEqual(JSON.parse(error.message), upstreamError);
                            return true;
                        }
                    );
                    assert.equal(body.locked, false);
                    assert.equal(
                        events.filter(event => (event as { type?: string }).type === 'response.output_text.delta')
                            .length,
                        prefix === 'partial' ? 1 : 0
                    );
                });
            }
        }
    }
}
for (const message of ['\u9650\u989d\u8017\u5c3d-original', '\ud83c\udf0d-original']) {
    for (const width of [1, 2, 3, 4096]) {
        test(`integrity: JSON prefix probing preserves UTF-8: ${message}, ${width}`, async () => {
            const [, { OpenAIResponsePreprocessor }] = await modules;
            const bytes = new TextEncoder().encode(JSON.stringify({ error: { message, code: 'usage_limit_reached' } }));
            const firstCharacter = bytes.indexOf(new TextEncoder().encode(message)[0]);
            const split = Math.min(firstCharacter + width, bytes.length);
            const body = new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(bytes.subarray(0, split));
                    if (split < bytes.length) {
                        controller.enqueue(bytes.subarray(split));
                    }
                    controller.close();
                }
            });
            const response = await new OpenAIResponsePreprocessor(() => 'test').preprocessSSEResponse(
                new Response(body)
            );
            await assert.rejects(response.text(), error => {
                assert.ok(error instanceof Error);
                assert.ok(error.message.includes(message));
                return true;
            });
            assert.equal(body.locked, false);
        });
    }
}
for (const newline of ['\n', '\r\n', '\r']) {
    test(`integrity: bytewise UTF-8 and ${JSON.stringify(newline)} framing`, async () => {
        const [, { OpenAIResponsePreprocessor }] = await modules;
        const text = '\u4f60\u597d\ud83c\udf0d';
        const raw = `data: ${JSON.stringify(delta(text.slice(0, 1)))}${newline}${newline}data: ${JSON.stringify(completed(text))}${newline}${newline}`;
        const bytes = new TextEncoder().encode(raw);
        let offset = 0;
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                if (offset < bytes.length) {
                    controller.enqueue(bytes.slice(offset, ++offset));
                } else {
                    controller.close();
                }
            }
        });
        const response = await new OpenAIResponsePreprocessor(() => 'test').preprocessSSEResponse(
            new Response(body, { headers: { 'content-type': 'text/event-stream' } })
        );
        const events = [];
        for await (const event of Stream.fromSSEResponse(response, new AbortController())) {
            events.push(event);
        }
        assert.equal(await consume(events), text);
    });
}
test('integrity: EOF without terminal rejects partial output', async () => {
    await assert.rejects(consume([delta('part')]), /terminal/i);
});
for (const source of ['text', 'item', 'completed']) {
    test(`integrity: ${source} repairs suffix once`, async () => {
        const snapshot =
            source === 'text' ?
                {
                    type: 'response.output_text.done',
                    item_id: 'msg',
                    output_index: 0,
                    content_index: 0,
                    text: 'partial answer'
                }
            :   { type: 'response.output_item.done', output_index: 0, item: message('partial answer') };
        assert.equal(
            await consume([
                delta('partial'),
                ...(source === 'completed' ? [] : [snapshot]),
                completed('partial answer')
            ]),
            'partial answer'
        );
    });
}
test('integrity: contradictory snapshot rejects', async () => {
    await assert.rejects(consume([delta('wrong'), completed('answer')]), /text.*mismatch/i);
});
test('integrity: completed-only text is delivered', async () => {
    assert.equal(await consume([completed('answer')]), 'answer');
});
test('integrity: empty delta cannot suppress final text', async () => {
    assert.equal(await consume([delta(''), completed('answer')]), 'answer');
});
test('integrity: content part snapshot repairs suffix', async () => {
    assert.equal(
        await consume([
            delta('an'),
            {
                type: 'response.content_part.done',
                item_id: 'msg',
                output_index: 0,
                content_index: 0,
                part: { type: 'output_text', text: 'answer' }
            },
            completed('answer')
        ]),
        'answer'
    );
});
test('integrity: multiple content parts remain independent', async () => {
    const item = message('first');
    item.content.push({ type: 'output_text', text: 'second', annotations: [] });
    assert.equal(
        await consume([
            delta('first'),
            { ...delta('sec'), content_index: 1 },
            {
                type: 'response.completed',
                response: { id: 'resp', output: [item] }
            }
        ]),
        'firstsecond'
    );
});
test('integrity: late suffix cannot be appended after another part', async () => {
    const item = message('first complete');
    item.content.push({ type: 'output_text', text: 'second', annotations: [] });
    await assert.rejects(
        consume([
            delta('first'),
            { ...delta('second'), content_index: 1 },
            {
                type: 'response.completed',
                response: { id: 'resp', output: [item] }
            }
        ]),
        /text.*mismatch/i
    );
});
test('integrity: different messages remain separated', async () => {
    assert.equal(
        await consume([
            delta('first'),
            {
                type: 'response.completed',
                response: { id: 'resp', output: [message('first'), { ...message('second'), id: 'msg2' }] }
            }
        ]),
        'first\n\nsecond'
    );
});
test('integrity: changed message identity is rejected', async () => {
    await assert.rejects(
        consume([
            delta('part'),
            {
                type: 'response.completed',
                response: { id: 'resp', output: [{ ...message('partial'), id: 'other' }] }
            }
        ]),
        /identity mismatch/i
    );
});

test('integrity: completed response may reidentify a finished message with identical text', async () => {
    const item = message('partial answer');
    const reasoning = { id: 'stream-reasoning', type: 'reasoning' };
    assert.equal(
        await consume([
            { type: 'response.output_item.added', output_index: 0, item: reasoning },
            { type: 'response.output_item.done', output_index: 0, item: reasoning },
            { ...delta('partial'), output_index: 1 },
            { ...delta(' answer'), output_index: 1 },
            { type: 'response.output_item.done', output_index: 1, item },
            {
                type: 'response.completed',
                response: {
                    id: 'resp',
                    output: [
                        { ...reasoning, id: 'terminal-reasoning' },
                        { ...item, id: 'terminal-message' }
                    ]
                }
            }
        ]),
        'partial answer'
    );
});

for (const { layout, firstIndex, terminalIds } of [
    { layout: 'reordered', firstIndex: 1, terminalIds: ['later', 'unseen'] },
    { layout: 'compacted', firstIndex: 0, terminalIds: ['unseen', 'later'] },
    { layout: 'missing a streamed message', firstIndex: 0, terminalIds: ['unseen'] }
]) {
    test(`integrity: completed message id cannot change when terminal output is ${layout}`, async () => {
        const first = message('same');
        const later = { ...message('final'), id: 'later' };
        const output: string[] = [];
        await assert.rejects(
            consume(
                [
                    { type: 'response.output_item.done', output_index: firstIndex, item: first },
                    { type: 'response.output_item.done', output_index: 2, item: later },
                    {
                        type: 'response.completed',
                        response: {
                            id: 'resp',
                            output: terminalIds.map(id => (id === later.id ? later : { ...first, id }))
                        }
                    }
                ],
                output
            ),
            /identity mismatch/i
        );
        assert.equal(output.join(''), 'same\n\nfinal');
    });
}

const firstReasoning = { id: 'first-reasoning', type: 'reasoning' };
const lastReasoning = { id: 'last-reasoning', type: 'reasoning' };
const rewrittenMessage = { ...message('same'), id: 'terminal-message' };

for (const { mismatch, terminalOutput } of [
    { mismatch: 'moves a known reasoning id', terminalOutput: [lastReasoning, rewrittenMessage, firstReasoning] },
    {
        mismatch: 'changes the type of a known reasoning slot',
        terminalOutput: [{ ...message(''), id: 'empty-message' }, rewrittenMessage, lastReasoning]
    },
    { mismatch: 'omits a known reasoning slot', terminalOutput: [firstReasoning, rewrittenMessage] }
]) {
    test(`integrity: completed message id cannot change when terminal output ${mismatch}`, async () => {
        const output: string[] = [];
        await assert.rejects(
            consume(
                [
                    { type: 'response.output_item.added', output_index: 0, item: firstReasoning },
                    { type: 'response.output_item.done', output_index: 1, item: message('same') },
                    { type: 'response.output_item.done', output_index: 2, item: lastReasoning },
                    { type: 'response.completed', response: { id: 'resp', output: terminalOutput } }
                ],
                output
            ),
            /identity mismatch/i
        );
        assert.equal(output.join(''), 'same');
    });
}

for (const { name, itemDone, finalText } of [
    { name: 'the output item was not marked done', itemDone: false, finalText: 'answer' },
    { name: 'the terminal text changes', itemDone: true, finalText: 'different answer' },
    { name: 'the terminal text adds a suffix', itemDone: true, finalText: 'answer continued' }
]) {
    test(`integrity: completed message id change is rejected when ${name}`, async () => {
        const output: string[] = [];
        await assert.rejects(
            consume(
                [
                    delta('answer'),
                    ...(itemDone ?
                        [{ type: 'response.output_item.done', output_index: 0, item: message('answer') }]
                    :   []),
                    {
                        type: 'response.completed',
                        response: { id: 'resp', output: [{ ...message(finalText), id: 'terminal-message' }] }
                    }
                ],
                output
            ),
            /identity mismatch/i
        );
        assert.equal(output.join(''), 'answer');
    });
}

test('integrity: completed message cannot claim an unindexed streamed message id', async () => {
    await assert.rejects(
        consume([
            delta('answer'),
            { type: 'response.output_item.done', output_index: 0, item: message('answer') },
            { ...delta('other'), item_id: 'terminal-message', output_index: undefined },
            {
                type: 'response.completed',
                response: { id: 'resp', output: [{ ...message('answer'), id: 'terminal-message' }] }
            }
        ]),
        /identity mismatch/i
    );
});

test('integrity: a reidentified terminal message id cannot be repeated', async () => {
    const terminalItem = { ...message('answer'), id: 'terminal-message' };
    await assert.rejects(
        consume([
            delta('answer'),
            { type: 'response.output_item.done', output_index: 0, item: message('answer') },
            { type: 'response.completed', response: { id: 'resp', output: [terminalItem, terminalItem] } }
        ]),
        /identity mismatch/i
    );
});

test('integrity: binding an index migrates every content part', async () => {
    const item = message('first');
    item.content.push({ type: 'output_text', text: 'second', annotations: [] });
    assert.equal(
        await consume([
            { ...delta('first'), output_index: undefined },
            { ...delta('sec'), output_index: undefined, content_index: 1 },
            { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
            { type: 'response.output_text.done', item_id: 'msg', content_index: 1, text: 'second' },
            { type: 'response.completed', response: { id: 'resp', output: [item] } }
        ]),
        'firstsecond'
    );
});

test('integrity: unindexed delta uses known position to reject an earlier snapshot', async () => {
    const second = { ...message('second'), id: 'msg2' };
    await assert.rejects(
        consume([
            { type: 'response.output_item.added', output_index: 0, item: { ...message(''), content: [] } },
            { type: 'response.output_item.added', output_index: 1, item: { ...second, content: [] } },
            { ...delta('second'), item_id: 'msg2', output_index: undefined },
            { type: 'response.completed', response: { id: 'resp', output: [message('first'), second] } }
        ]),
        /out-of-order content/i
    );
});

test('integrity: unindexed deltas use known indices for paragraph separation', async () => {
    const second = { ...message('second'), id: 'msg2' };
    assert.equal(
        await consume([
            { type: 'response.output_item.added', output_index: 0, item: { ...message(''), content: [] } },
            { ...delta('first'), output_index: undefined },
            { type: 'response.output_item.added', output_index: 1, item: { ...second, content: [] } },
            { ...delta('second'), item_id: 'msg2', output_index: undefined },
            { type: 'response.completed', response: { id: 'resp', output: [message('first'), second] } }
        ]),
        'first\n\nsecond'
    );
});

test('integrity: migrated last part prevents appending an earlier missing part', async () => {
    const item = message('first');
    item.content.push({ type: 'output_text', text: 'second', annotations: [] });
    await assert.rejects(
        consume([
            { ...delta('second'), output_index: undefined, content_index: 1 },
            { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
            { type: 'response.completed', response: { id: 'resp', output: [item] } }
        ]),
        /out-of-order content/i
    );
});

test('integrity: migrated message still separates the following message', async () => {
    const second = { ...message('second'), id: 'msg2' };
    assert.equal(
        await consume([
            { ...delta('first'), output_index: undefined },
            { type: 'response.output_item.added', output_index: 0, item: { ...message(''), content: [] } },
            { type: 'response.completed', response: { id: 'resp', output: [message('first'), second] } }
        ]),
        'first\n\nsecond'
    );
});

test('integrity: terminal binds later streamed message before filling earlier missing message', async () => {
    const output: string[] = [];
    const second = { ...message('second'), id: 'msg2' };
    await assert.rejects(
        consume(
            [
                { ...delta('second'), item_id: 'msg2', output_index: undefined },
                { type: 'response.completed', response: { id: 'resp', output: [message('first'), second] } }
            ],
            output
        ),
        /out-of-order content/i
    );
    assert.equal(output.join(''), 'second');
});

test('integrity: terminal-only binding permits suffix after an empty earlier message', async () => {
    const second = { ...message('second complete'), id: 'msg2' };
    assert.equal(
        await consume([
            { ...delta('second'), item_id: 'msg2', output_index: undefined },
            { type: 'response.completed', response: { id: 'resp', output: [message(''), second] } }
        ]),
        'second complete'
    );
});

test('integrity: terminal-only binding preserves separator before a new later message', async () => {
    const second = { ...message('second'), id: 'msg2' };
    assert.equal(
        await consume([
            { ...delta('first'), output_index: undefined },
            { type: 'response.completed', response: { id: 'resp', output: [message('first'), second] } }
        ]),
        'first\n\nsecond'
    );
});

for (const stage of ['done', 'delta']) {
    test(`integrity: compact terminal retains known message index after ${stage}`, async () => {
        const item = message('complete answer');
        assert.equal(
            await consume([
                { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'reasoning' } },
                stage === 'done' ?
                    { type: 'response.output_item.done', output_index: 1, item }
                :   { ...delta('complete'), output_index: 1 },
                completed('complete answer')
            ]),
            'complete answer'
        );
    });
}

test('integrity: compact terminal cannot rebind later message to earlier message index', async () => {
    const second = { ...message('second complete'), id: 'msg2' };
    assert.equal(
        await consume([
            delta('first'),
            { ...delta('second'), item_id: 'msg2', output_index: 2 },
            { type: 'response.completed', response: { id: 'resp', output: [second] } }
        ]),
        'first\n\nsecond complete'
    );
});

test('integrity: repeated known message in compact terminal is rejected', async () => {
    const item = message('answer');
    await assert.rejects(
        consume([
            { ...delta('answer'), output_index: 2 },
            { type: 'response.completed', response: { id: 'resp', output: [item, item] } }
        ]),
        /identity mismatch/i
    );
});

test('integrity: unknown terminal message cannot claim a known message index', async () => {
    await assert.rejects(
        consume([
            { ...delta('answer'), output_index: 1 },
            {
                type: 'response.completed',
                response: { id: 'resp', output: [message('answer'), { ...message('foreign'), id: 'foreign' }] }
            }
        ]),
        /identity mismatch/i
    );
});

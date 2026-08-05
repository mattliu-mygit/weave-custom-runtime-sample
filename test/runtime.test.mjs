import assert from 'node:assert/strict';
import {AsyncLocalStorage} from 'node:async_hooks';
import test from 'node:test';

import {
  createRuntime,
  createWeaveTelemetry,
  DownstreamError,
  INFERENCE_TIMEOUT_MS,
  iterateSseJson,
} from '../src/runtime.mjs';

const config = {
  inferenceApiKey: 'inference-key',
  inferenceBaseUrl: 'https://inference.example.test/v1',
  inferenceModel: 'provider/downstream-model',
  inferenceProject: 'inference-project',
  runtimeId: 'logical-runtime',
  runtimeName: 'Logical Runtime',
};

const request = {
  model: 'logical-runtime',
  messages: [
    {role: 'system', content: 'Be concise.'},
    {role: 'user', content: 'Say hello.'},
  ],
  temperature: 0.25,
  max_tokens: 40,
  ignored_field: 'must not reach downstream inference',
};

function jsonResponse(body, {ok = true, status = 200} = {}) {
  return {
    ok,
    status,
    json: async () => body,
  };
}

function streamResponse(body, {ok = true, status = 200} = {}) {
  return {ok, status, body};
}

async function* sseChunks(parts) {
  const encoder = new TextEncoder();
  for (const part of parts) {
    yield encoder.encode(part);
  }
}

function createRecordingTelemetry({throwAt} = {}) {
  const events = [];
  const records = [];
  let flushes = 0;

  const telemetry = {
    runIsolated(fn) {
      return fn();
    },
    startConversation(options) {
      events.push({type: 'conversation:start', options});
      if (throwAt === 'conversation') {
        throw new Error('conversation initialization failed');
      }
      return {
        startTurn(turnOptions) {
          events.push({
            type: 'turn:start',
            conversationId: options.conversationId,
            options: turnOptions,
          });
          if (throwAt === 'turn') {
            throw new Error('turn initialization failed');
          }
          return {
            startLLM(llmOptions) {
              events.push({
                type: 'llm:start',
                conversationId: options.conversationId,
                options: llmOptions,
              });
              if (throwAt === 'llm') {
                throw new Error('LLM initialization failed');
              }
              return {
                record(record) {
                  records.push({
                    type: 'llm:record',
                    conversationId: options.conversationId,
                    record,
                  });
                },
                end(endOptions) {
                  events.push({
                    type: 'llm:end',
                    conversationId: options.conversationId,
                    endOptions,
                  });
                },
              };
            },
            record(record) {
              records.push({
                type: 'turn:record',
                conversationId: options.conversationId,
                record,
              });
            },
            end(endOptions) {
              events.push({
                type: 'turn:end',
                conversationId: options.conversationId,
                endOptions,
              });
            },
          };
        },
        end(endOptions) {
          events.push({
            type: 'conversation:end',
            conversationId: options.conversationId,
            endOptions,
          });
        },
      };
    },
    async flush() {
      flushes += 1;
    },
  };

  return {telemetry, events, records, get flushes() { return flushes; }};
}

function createDemoTelemetry() {
  function child() {
    return {
      startLLM() {
        return child();
      },
      startTool() {
        return child();
      },
      startSubagent() {
        return child();
      },
      record() {},
      end() {},
    };
  }

  return {
    runIsolated(fn) {
      return fn();
    },
    startConversation() {
      return {
        ...child(),
        startTurn() {
          return child();
        },
      };
    },
    async flush() {},
  };
}

function createPublicWeaveHarness() {
  const stateStorage = new AsyncLocalStorage();
  const defaultState = emptyState();
  const events = [];

  function currentState() {
    return stateStorage.getStore() ?? defaultState;
  }

  const weave = {
    runIsolated(fn) {
      return stateStorage.run(emptyState(), fn);
    },
    startConversation(options) {
      const state = currentState();
      if (state.conversation !== null) {
        throw new Error('A Conversation is already active in this async chain.');
      }
      events.push({type: 'conversation:start', conversationId: options.conversationId});
      const conversation = {
        startTurn() {
          if (state.turn !== null) {
            throw new Error('A Turn is already active in this async chain.');
          }
          events.push({type: 'turn:start', conversationId: options.conversationId});
          const turn = {
            startLLM() {
              if (state.llm !== null) {
                throw new Error('An LLM is already active in this async chain.');
              }
              events.push({type: 'llm:start', conversationId: options.conversationId});
              const llm = {
                record() {},
                end() {
                  events.push({type: 'llm:end', conversationId: options.conversationId});
                  state.llm = null;
                },
              };
              state.llm = llm;
              return llm;
            },
            record() {},
            end() {
              events.push({type: 'turn:end', conversationId: options.conversationId});
              state.turn = null;
            },
          };
          state.turn = turn;
          return turn;
        },
        end() {
          events.push({type: 'conversation:end', conversationId: options.conversationId});
          state.conversation = null;
        },
      };
      state.conversation = conversation;
      return conversation;
    },
    async flushOTel() {
      events.push({type: 'flush'});
    },
  };

  return {weave, events};
}

function emptyState() {
  return {conversation: null, turn: null, llm: null};
}

test('JSON completion sends only allowed fields to the fixed downstream destination', async () => {
  const observed = [];
  const recording = createRecordingTelemetry();
  const runtime = createRuntime({
    config,
    telemetry: recording.telemetry,
    fetchImpl: async (url, options) => {
      observed.push({url, options});
      return jsonResponse({
        id: 'chat-123',
        model: 'provider/downstream-model',
        choices: [{index: 0, message: {role: 'assistant', content: 'Hello.'}, finish_reason: 'stop'}],
        usage: {prompt_tokens: 7, completion_tokens: 2},
      });
    },
  });

  const response = await runtime.complete(request, {conversationId: 'conversation-123'});

  assert.equal(INFERENCE_TIMEOUT_MS, 60_000);
  assert.equal(observed.length, 1);
  assert.equal(observed[0].url, 'https://inference.example.test/v1/chat/completions');
  assert.deepEqual(observed[0].options.headers, {
    Authorization: 'Bearer inference-key',
    'Content-Type': 'application/json',
    'OpenAI-Project': 'inference-project',
  });
  assert.ok(observed[0].options.signal instanceof AbortSignal);
  assert.deepEqual(JSON.parse(observed[0].options.body), {
    model: 'provider/downstream-model',
    messages: request.messages,
    temperature: 0.25,
    max_tokens: 40,
    stream: false,
  });
  assert.equal(response.model, 'logical-runtime');
  assert.equal(response.choices[0].message.content, 'Hello.');
});

test('trip-planner mode runs the natural workflow while default mode stays pass-through', async () => {
  const responses = [
    jsonResponse({
      id: 'plan',
      model: config.inferenceModel,
      choices: [{message: {role: 'assistant', content: 'Compact plan.'}, finish_reason: 'stop'}],
    }),
    jsonResponse({
      id: 'research',
      model: config.inferenceModel,
      choices: [{message: {role: 'assistant', content: 'Transit works.'}, finish_reason: 'stop'}],
    }),
    jsonResponse({
      id: 'final',
      model: config.inferenceModel,
      choices: [{message: {role: 'assistant', content: 'Natural final answer.'}, finish_reason: 'stop'}],
    }),
  ];
  const demoRequests = [];
  const demoRuntime = createRuntime({
    config: {...config, demoMode: 'trip-planner'},
    telemetry: createDemoTelemetry(),
    fetchImpl: async (_url, options) => {
      demoRequests.push(JSON.parse(options.body));
      return responses.shift();
    },
  });

  const demoResult = await demoRuntime.complete(request, {
    conversationId: 'conversation-demo',
  });

  assert.equal(demoRequests.length, 3);
  assert.ok(demoRequests.every(demoRequest => demoRequest.max_tokens === 512));
  assert.equal(demoResult.id, 'final');
  assert.equal(demoResult.model, config.runtimeId);

  let defaultFetches = 0;
  const defaultRuntime = createRuntime({
    config: {...config, demoMode: null},
    telemetry: createRecordingTelemetry().telemetry,
    fetchImpl: async () => {
      defaultFetches += 1;
      return jsonResponse({choices: []});
    },
  });
  await defaultRuntime.complete(request, {conversationId: 'conversation-default'});
  assert.equal(defaultFetches, 1);
});

test('trip-planner mode adapts its final completion to the runtime stream contract', async () => {
  const responses = [
    jsonResponse({
      id: 'plan',
      choices: [{message: {role: 'assistant', content: 'Compact plan.'}, finish_reason: 'stop'}],
    }),
    jsonResponse({
      id: 'research',
      choices: [{message: {role: 'assistant', content: 'Transit works.'}, finish_reason: 'stop'}],
    }),
    jsonResponse({
      id: 'final',
      choices: [{message: {role: 'assistant', content: 'Natural final answer.'}, finish_reason: 'stop'}],
    }),
  ];
  const runtime = createRuntime({
    config: {...config, demoMode: 'trip-planner'},
    telemetry: createDemoTelemetry(),
    fetchImpl: async () => responses.shift(),
  });

  const chunks = [];
  for await (const chunk of runtime.stream(request, {
    conversationId: 'conversation-demo-stream',
  })) {
    chunks.push(chunk);
  }

  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].choices[0].delta.content, 'Natural final answer.');
  assert.equal(chunks[1].choices[0].finish_reason, 'stop');
});

test('JSON completion appends the fixed endpoint path before a configured inference query', async () => {
  let observedUrl;
  const runtime = createRuntime({
    config: {...config, inferenceBaseUrl: 'https://inference.example.test/v1?audience=blue'},
    telemetry: createRecordingTelemetry().telemetry,
    fetchImpl: async url => {
      observedUrl = url;
      return jsonResponse({choices: []});
    },
  });

  await runtime.complete(request, {conversationId: 'conversation-query'});

  assert.equal(
    observedUrl,
    'https://inference.example.test/v1/chat/completions?audience=blue',
  );
});

test('JSON telemetry records one correlated Conversation, Turn, and LLM lifecycle', async () => {
  const recording = createRecordingTelemetry();
  const runtime = createRuntime({
    config,
    telemetry: recording.telemetry,
    fetchImpl: async () =>
      jsonResponse({
        id: 'chat-456',
        model: 'provider/downstream-model',
        choices: [{message: {role: 'assistant', content: 'Hello.'}, finish_reason: 'stop'}],
        usage: {prompt_tokens: 5, completion_tokens: 1},
      }),
  });

  await runtime.complete(request, {conversationId: 'conversation-456'});

  const started = recording.events.filter(event => event.type.endsWith(':start'));
  assert.deepEqual(started.map(event => event.type), [
    'conversation:start',
    'turn:start',
    'llm:start',
  ]);
  assert.deepEqual(started.map(event => event.conversationId ?? event.options.conversationId), [
    'conversation-456',
    'conversation-456',
    'conversation-456',
  ]);
  assert.deepEqual(started[0].options, {
    conversationId: 'conversation-456',
    agentName: 'Logical Runtime',
    model: 'logical-runtime',
  });
  assert.deepEqual(started[1].options, {
    model: 'logical-runtime',
    userMessage: 'Say hello.',
    systemInstructions: ['Be concise.'],
  });
  assert.deepEqual(started[2].options, {
    model: 'provider/downstream-model',
    providerName: 'wandb-inference',
    systemInstructions: ['Be concise.'],
  });
  assert.deepEqual(recording.records, [
    {
      type: 'llm:record',
      conversationId: 'conversation-456',
      record: {
        inputMessages: request.messages,
        outputMessages: [{role: 'assistant', content: 'Hello.'}],
        usage: {inputTokens: 5, outputTokens: 1},
        responseId: 'chat-456',
        responseModel: 'provider/downstream-model',
        finishReasons: ['stop'],
      },
    },
    {
      type: 'turn:record',
      conversationId: 'conversation-456',
      record: {
        messages: request.messages,
        outputMessages: [{role: 'assistant', content: 'Hello.'}],
      },
    },
  ]);
  assert.deepEqual(
    recording.events.filter(event => event.type.endsWith(':end')).map(event => event.type),
    ['llm:end', 'turn:end', 'conversation:end'],
  );
  assert.equal(recording.flushes, 1);
});

test('JSON telemetry excludes prior model reasoning while the downstream request remains unchanged', async () => {
  const requestWithReasoning = {
    ...request,
    messages: [
      request.messages[0],
      {
        role: 'assistant',
        content: 'Prior answer.',
        reasoning_content: 'private-thought',
        parts: [
          {type: 'text', content: 'Prior answer.'},
          {type: 'reasoning', content: 'private-reasoning-part'},
        ],
      },
      request.messages[1],
    ],
  };
  const recording = createRecordingTelemetry();
  let downstreamMessages;
  const runtime = createRuntime({
    config,
    telemetry: recording.telemetry,
    fetchImpl: async (_url, options) => {
      downstreamMessages = JSON.parse(options.body).messages;
      return jsonResponse({choices: []});
    },
  });

  await runtime.complete(requestWithReasoning, {conversationId: 'conversation-private'});

  assert.deepEqual(downstreamMessages, requestWithReasoning.messages);
  for (const event of recording.records) {
    assert.doesNotMatch(JSON.stringify(event.record), /private-(thought|reasoning-part)/);
    assert.doesNotMatch(JSON.stringify(event.record), /reasoning_content/);
  }
});

test('downstream JSON errors are generic and close all telemetry spans', async () => {
  const recording = createRecordingTelemetry();
  const runtime = createRuntime({
    config,
    telemetry: recording.telemetry,
    fetchImpl: async () => jsonResponse({error: {message: 'secret downstream detail'}}, {ok: false, status: 401}),
  });

  await assert.rejects(
    () => runtime.complete(request, {conversationId: 'conversation-error'}),
    error =>
      error instanceof DownstreamError &&
      error.name === 'DownstreamError' &&
      error.message === 'Downstream inference failed' &&
      !error.message.includes('secret downstream detail'),
  );

  const ended = recording.events.filter(event => event.type.endsWith(':end'));
  assert.deepEqual(ended.map(event => event.type), [
    'llm:end',
    'turn:end',
    'conversation:end',
  ]);
  assert.ok(ended.every(event => event.endOptions?.error instanceof DownstreamError));
  assert.equal(recording.flushes, 1);
});

test('telemetry adapter invokes the public Weave Conversation, Turn, and LLM APIs', async () => {
  const calls = [];
  const weave = {
    runIsolated(fn) {
      calls.push(['runIsolated']);
      return fn();
    },
    startConversation(options) {
      calls.push(['conversation:start', options]);
      return {
        startTurn(options) {
          calls.push(['turn:start', options]);
          return {
            startLLM(options) {
              calls.push(['llm:start', options]);
              return {
                record(options) {
                  calls.push(['llm:record', options]);
                },
                end(options) {
                  calls.push(['llm:end', options]);
                },
              };
            },
            record(options) {
              calls.push(['turn:record', options]);
            },
            end(options) {
              calls.push(['turn:end', options]);
            },
          };
        },
        end(options) {
          calls.push(['conversation:end', options]);
        },
      };
    },
    async flushOTel() {
      calls.push(['flush']);
    },
  };
  const telemetry = createWeaveTelemetry(weave);
  await telemetry.runIsolated(async () => undefined);
  const conversation = telemetry.startConversation({conversationId: 'conversation-adapter'});
  const turn = conversation.startTurn({model: 'logical-runtime'});
  const llm = turn.startLLM({model: 'provider/downstream-model'});

  llm.record({outputMessages: [{role: 'assistant', content: 'Hello.'}]});
  llm.end();
  turn.end();
  conversation.end();
  await telemetry.flush();

  assert.deepEqual(calls.map(([name]) => name), [
    'runIsolated',
    'conversation:start',
    'turn:start',
    'llm:start',
    'llm:record',
    'llm:end',
    'turn:end',
    'conversation:end',
    'flush',
  ]);
});

test('public Weave telemetry isolates concurrent JSON completion lifecycles', async () => {
  const harness = createPublicWeaveHarness();
  const runtime = createRuntime({
    config,
    telemetry: createWeaveTelemetry(harness.weave),
    fetchImpl: async () => {
      await Promise.resolve();
      return jsonResponse({choices: []});
    },
  });

  const responses = await Promise.all([
    runtime.complete(request, {conversationId: 'conversation-json-one'}),
    runtime.complete(request, {conversationId: 'conversation-json-two'}),
  ]);

  assert.deepEqual(responses.map(response => response.model), [
    'logical-runtime',
    'logical-runtime',
  ]);
  assert.deepEqual(
    harness.events.filter(event => event.type === 'conversation:end').map(event => event.conversationId).sort(),
    ['conversation-json-one', 'conversation-json-two'],
  );
});

test('public Weave telemetry retains isolated state for concurrent stream iteration', async () => {
  const harness = createPublicWeaveHarness();
  const runtime = createRuntime({
    config,
    telemetry: createWeaveTelemetry(harness.weave),
    fetchImpl: async () => streamResponse(sseChunks([
      'data: {"id":"stream","model":"provider/downstream-model","choices":[{"index":0,"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n',
    ])),
  });

  const outputs = await Promise.all([
    collect(runtime.stream(request, {conversationId: 'conversation-stream-one'})),
    collect(runtime.stream(request, {conversationId: 'conversation-stream-two'})),
  ]);

  assert.deepEqual(outputs.map(chunks => chunks[0].model), [
    'logical-runtime',
    'logical-runtime',
  ]);
  assert.deepEqual(
    harness.events.filter(event => event.type === 'conversation:end').map(event => event.conversationId).sort(),
    ['conversation-stream-one', 'conversation-stream-two'],
  );
});

test('telemetry initialization failures close every previously opened scope and flush', async () => {
  const cases = [
    {throwAt: 'conversation', expectedEnds: []},
    {throwAt: 'turn', expectedEnds: ['conversation:end']},
    {throwAt: 'llm', expectedEnds: ['turn:end', 'conversation:end']},
  ];

  for (const {throwAt, expectedEnds} of cases) {
    const recording = createRecordingTelemetry({throwAt});
    const runtime = createRuntime({
      config,
      telemetry: recording.telemetry,
      fetchImpl: async () => jsonResponse({choices: []}),
    });

    await assert.rejects(
      () => runtime.complete(request, {conversationId: `conversation-${throwAt}`}),
      error => error instanceof DownstreamError && error.message === 'Downstream inference failed',
    );
    assert.deepEqual(
      recording.events.filter(event => event.type.endsWith(':end')).map(event => event.type),
      expectedEnds,
    );
    assert.equal(recording.flushes, 1);
  }
});

test('SSE parser incrementally yields data frames across split and grouped chunks until DONE', async () => {
  const chunks = sseChunks([
    'event: keepalive\nretry: 10\n\n',
    'data: {"id":"one","value":',
    '1}\n\ndata: {"id":"two","value":2}\n\n',
    'data: [DONE]\n\ndata: {"id":"three","value":3}\n\n',
  ]);

  const parsed = [];
  for await (const value of iterateSseJson(chunks)) {
    parsed.push(value);
  }

  assert.deepEqual(parsed, [
    {id: 'one', value: 1},
    {id: 'two', value: 2},
  ]);
});

test('SSE parser emits a complete final data frame when the downstream body ends without a separator', async () => {
  const parsed = [];
  for await (const value of iterateSseJson(sseChunks(['data: {"id":"tail","value":3}']))) {
    parsed.push(value);
  }

  assert.deepEqual(parsed, [{id: 'tail', value: 3}]);
});

test('SSE parser preserves whether the stream ended with DONE', async () => {
  const doneIterator = iterateSseJson(sseChunks(['data: [DONE]\n\n']));
  assert.deepEqual(await doneIterator.next(), {done: true, value: {sawDone: true}});

  const eofIterator = iterateSseJson(sseChunks(['data: {"id":"tail"}']));
  assert.deepEqual(await eofIterator.next(), {done: false, value: {id: 'tail'}});
  assert.deepEqual(await eofIterator.next(), {done: true, value: {sawDone: false}});
});

test('stream rewrites logical model and records only assistant text with usage', async () => {
  const recording = createRecordingTelemetry();
  const runtime = createRuntime({
    config,
    telemetry: recording.telemetry,
    fetchImpl: async (_url, options) => {
      assert.equal(JSON.parse(options.body).stream, true);
      return streamResponse(sseChunks([
        'data: {"id":"chat-stream","model":"provider/downstream-model","choices":[{"index":0,"delta":{"content":"Hel"}}]}\n\n',
        'data: {"id":"chat-stream","model":"provider/downstream-model","choices":[{"index":0,"delta":{"content":"lo"}}]}\n\ndata: {"id":"chat-stream","model":"provider/downstream-model","choices":[{"index":0,"delta":{"reasoning_content":"must-not-record"},"finish_reason":"stop"}],"usage":{"prompt_tokens":8,"completion_tokens":2}}\n\ndata: [DONE]\n\n',
      ]));
    },
  });

  const chunks = [];
  for await (const chunk of runtime.stream(request, {conversationId: 'conversation-stream'})) {
    chunks.push(chunk);
  }

  assert.deepEqual(chunks.map(chunk => chunk.model), [
    'logical-runtime',
    'logical-runtime',
    'logical-runtime',
  ]);
  assert.equal(
    chunks[2].choices[0].delta.reasoning_content,
    'must-not-record',
  );
  assert.deepEqual(recording.records, [
    {
      type: 'llm:record',
      conversationId: 'conversation-stream',
      record: {
        inputMessages: request.messages,
        outputMessages: [{role: 'assistant', content: 'Hello'}],
        usage: {inputTokens: 8, outputTokens: 2},
        responseId: 'chat-stream',
        responseModel: 'provider/downstream-model',
        finishReasons: ['stop'],
      },
    },
    {
      type: 'turn:record',
      conversationId: 'conversation-stream',
      record: {
        messages: request.messages,
        outputMessages: [{role: 'assistant', content: 'Hello'}],
      },
    },
  ]);
  assert.equal(recording.flushes, 1);
});

test('stream forwards Weave usage stream options to the fixed downstream model', async () => {
  let downstreamRequest;
  const runtime = createRuntime({
    config,
    telemetry: createRecordingTelemetry().telemetry,
    fetchImpl: async (_url, options) => {
      downstreamRequest = JSON.parse(options.body);
      return streamResponse(sseChunks([
        'data: {"id":"chat-options","choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      ]));
    },
  });

  await collect(
    runtime.stream(
      {...request, stream_options: {include_usage: true}},
      {conversationId: 'conversation-options'},
    ),
  );

  assert.deepEqual(downstreamRequest, {
    model: config.inferenceModel,
    messages: request.messages,
    temperature: request.temperature,
    max_tokens: request.max_tokens,
    stream_options: {include_usage: true},
    stream: true,
  });
});

test('stream converts an unterminated malformed final SSE frame to a generic downstream error', async () => {
  const recording = createRecordingTelemetry();
  const runtime = createRuntime({
    config,
    telemetry: recording.telemetry,
    fetchImpl: async () => streamResponse(sseChunks(['data: {broken final frame'])),
  });

  await assert.rejects(
    async () => {
      for await (const _chunk of runtime.stream(request, {conversationId: 'conversation-truncated'})) {
        // Consume the generator so its parser error reaches the runtime boundary.
      }
    },
    error => error instanceof DownstreamError && error.message === 'Downstream inference failed',
  );
  assert.deepEqual(
    recording.events.filter(event => event.type.endsWith(':end')).map(event => event.type),
    ['llm:end', 'turn:end', 'conversation:end'],
  );
  assert.equal(recording.flushes, 1);
});

test('stream rejects a valid partial EOF without a terminal marker after recording delivered assistant text', async () => {
  const recording = createRecordingTelemetry();
  const runtime = createRuntime({
    config,
    telemetry: recording.telemetry,
    fetchImpl: async () => streamResponse(sseChunks([
      'data: {"id":"chat-partial","model":"provider/downstream-model","choices":[{"index":0,"delta":{"content":"partial"}}]}',
    ])),
  });
  const iterator = runtime.stream(request, {conversationId: 'conversation-partial'});

  assert.deepEqual((await iterator.next()).value.model, 'logical-runtime');
  await assert.rejects(
    () => iterator.next(),
    error => error instanceof DownstreamError && error.message === 'Downstream inference failed',
  );
  assert.deepEqual(recording.records[0].record.outputMessages, [
    {role: 'assistant', content: 'partial'},
  ]);
  const ended = recording.events.filter(event => event.type.endsWith(':end'));
  assert.ok(ended.every(event => event.endOptions?.error instanceof DownstreamError));
  assert.equal(recording.flushes, 1);
});

test('stream accepts a final OpenAI finish reason without DONE', async () => {
  const runtime = createRuntime({
    config,
    telemetry: createRecordingTelemetry().telemetry,
    fetchImpl: async () => streamResponse(sseChunks([
      'data: {"id":"chat-finished","model":"provider/downstream-model","choices":[{"index":0,"delta":{"content":"complete"},"finish_reason":"stop"}]}\n\ndata: {"id":"chat-finished","model":"provider/downstream-model","choices":[],"usage":{"prompt_tokens":3,"completion_tokens":1}}\n\n',
    ])),
  });

  const chunks = await collect(runtime.stream(request, {conversationId: 'conversation-finished'}));

  assert.equal(chunks[0].choices[0].delta.content, 'complete');
});

test('stream rejects multi-choice EOF until every requested choice has finished', async () => {
  const recording = createRecordingTelemetry();
  const twoChoiceRequest = {...request, n: 2};
  const runtime = createRuntime({
    config,
    telemetry: recording.telemetry,
    fetchImpl: async () => streamResponse(sseChunks([
      'data: {"id":"chat-two-partial","model":"provider/downstream-model","choices":[{"index":0,"delta":{"content":"zero"}},{"index":1,"delta":{"content":"one"}}]}\n\ndata: {"id":"chat-two-partial","model":"provider/downstream-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
    ])),
  });
  const iterator = runtime.stream(twoChoiceRequest, {conversationId: 'conversation-two-partial'});

  const delivered = [(await iterator.next()).value, (await iterator.next()).value];
  assert.deepEqual(delivered.map(chunk => chunk.model), ['logical-runtime', 'logical-runtime']);
  await assert.rejects(
    () => iterator.next(),
    error => error instanceof DownstreamError && error.message === 'Downstream inference failed',
  );
  assert.deepEqual(recording.records[0].record.outputMessages, [
    {role: 'assistant', content: 'zero'},
    {role: 'assistant', content: 'one'},
  ]);
  assert.ok(
    recording.events
      .filter(event => event.type.endsWith(':end'))
      .every(event => event.endOptions?.error instanceof DownstreamError),
  );
  assert.equal(recording.flushes, 1);
});

test('stream accepts multi-choice EOF after every requested choice finishes', async () => {
  const twoChoiceRequest = {...request, n: 2};
  const runtime = createRuntime({
    config,
    telemetry: createRecordingTelemetry().telemetry,
    fetchImpl: async () => streamResponse(sseChunks([
      'data: {"id":"chat-two-finished","model":"provider/downstream-model","choices":[{"index":0,"delta":{"content":"zero"}},{"index":1,"delta":{"content":"one"}}]}\n\ndata: {"id":"chat-two-finished","model":"provider/downstream-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: {"id":"chat-two-finished","model":"provider/downstream-model","choices":[{"index":1,"delta":{},"finish_reason":"stop"}]}\n\ndata: {"id":"chat-two-finished","model":"provider/downstream-model","choices":[],"usage":{"prompt_tokens":4,"completion_tokens":2}}\n\n',
    ])),
  });

  const chunks = await collect(runtime.stream(twoChoiceRequest, {conversationId: 'conversation-two-finished'}));

  assert.equal(chunks.length, 4);
});

test('stream converts malformed downstream SSE JSON to a generic downstream error and closes spans', async () => {
  const recording = createRecordingTelemetry();
  const runtime = createRuntime({
    config,
    telemetry: recording.telemetry,
    fetchImpl: async () => streamResponse(sseChunks(['data: {broken downstream json}\n\n'])),
  });

  await assert.rejects(
    async () => {
      for await (const _chunk of runtime.stream(request, {conversationId: 'conversation-malformed'})) {
        // Consume the generator so its parser error reaches the runtime boundary.
      }
    },
    error =>
      error instanceof DownstreamError &&
      error.message === 'Downstream inference failed' &&
      !error.message.includes('broken downstream json'),
  );
  assert.deepEqual(
    recording.events.filter(event => event.type.endsWith(':end')).map(event => event.type),
    ['llm:end', 'turn:end', 'conversation:end'],
  );
  assert.equal(recording.flushes, 1);
});

test('stream cancellation closes and flushes telemetry while cancelling the downstream iterator', async () => {
  const recording = createRecordingTelemetry();
  let bodyClosed = false;
  async function* body() {
    try {
      yield new TextEncoder().encode(
        'data: {"id":"chat-cancel","model":"provider/downstream-model","choices":[{"index":0,"delta":{"role":"assistant","content":"first"}}]}\n\n',
      );
      yield new TextEncoder().encode(
        'data: {"id":"chat-cancel","model":"provider/downstream-model","choices":[{"index":0,"delta":{"content":"second"}}]}\n\n',
      );
    } finally {
      bodyClosed = true;
    }
  }
  const runtime = createRuntime({
    config,
    telemetry: recording.telemetry,
    fetchImpl: async () => streamResponse(body()),
  });

  for await (const chunk of runtime.stream(request, {conversationId: 'conversation-cancel'})) {
    assert.equal(chunk.model, 'logical-runtime');
    break;
  }

  assert.equal(bodyClosed, true);
  assert.deepEqual(
    recording.events.filter(event => event.type.endsWith(':end')).map(event => event.type),
    ['llm:end', 'turn:end', 'conversation:end'],
  );
  assert.equal(recording.flushes, 1);
});

test('stream closes telemetry when the downstream iterator throws', async () => {
  const recording = createRecordingTelemetry();
  async function* body() {
    yield new TextEncoder().encode(
      'data: {"id":"chat-throw","model":"provider/downstream-model","choices":[{"index":0,"delta":{"role":"assistant","content":"partial"}}]}\n\n',
    );
    throw new Error('private downstream iterator detail');
  }
  const runtime = createRuntime({
    config,
    telemetry: recording.telemetry,
    fetchImpl: async () => streamResponse(body()),
  });

  await assert.rejects(
    async () => {
      for await (const _chunk of runtime.stream(request, {conversationId: 'conversation-throw'})) {
        // Consume the generator so its source error reaches the runtime boundary.
      }
    },
    error =>
      error instanceof DownstreamError &&
      error.message === 'Downstream inference failed' &&
      !error.message.includes('private downstream iterator detail'),
  );
  assert.deepEqual(
    recording.events.filter(event => event.type.endsWith(':end')).map(event => event.type),
    ['llm:end', 'turn:end', 'conversation:end'],
  );
  assert.equal(recording.flushes, 1);
});

async function collect(iterable) {
  const values = [];
  for await (const value of iterable) {
    values.push(value);
  }
  return values;
}

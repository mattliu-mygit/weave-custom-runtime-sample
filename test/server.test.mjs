import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {once} from 'node:events';
import test from 'node:test';

import {createServer} from '../src/server.mjs';

const config = {
  runtimeId: 'sample-agent',
  runtimeAuthToken: 'expected-runtime-token',
};

const completionPath = '/v1/chat/completions';

function createRuntimeHarness({complete, stream} = {}) {
  const calls = {complete: [], stream: []};
  return {
    calls,
    runtime: {
      async complete(request, options) {
        calls.complete.push({request, options});
        if (complete !== undefined) {
          return complete(request, options);
        }
        return {
          id: 'chat-123',
          object: 'chat.completion',
          created: 1,
          model: config.runtimeId,
          choices: [
            {
              index: 0,
              message: {role: 'assistant', content: 'Hello.'},
              finish_reason: 'stop',
            },
          ],
        };
      },
      stream(request, options) {
        calls.stream.push({request, options});
        if (stream !== undefined) {
          return stream(request, options);
        }
        return (async function* () {})();
      },
    },
  };
}

async function withServer(runtime, run) {
  const server = createServer({config, runtime});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await run(server);
  } finally {
    server.close();
    await once(server, 'close');
  }
}

function serverAddress(server) {
  const address = server.address();
  assert.notEqual(typeof address, 'string');
  return {host: '127.0.0.1', port: address.port};
}

function request(server, {method = 'POST', path = completionPath, headers = {}, body} = {}) {
  const {host, port} = serverAddress(server);
  return new Promise((resolve, reject) => {
    const req = http.request({host, port, method, path, headers}, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        resolve({
          status: response.statusCode,
          headers: response.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

function requestUntilClosed(server, {
  method = 'POST',
  path = completionPath,
  headers = {},
  body,
  onData,
} = {}) {
  const {host, port} = serverAddress(server);
  return new Promise((resolve, reject) => {
    const req = http.request({host, port, method, path, headers}, response => {
      const chunks = [];
      let settled = false;
      const finish = result => {
        if (!settled) {
          settled = true;
          resolve({...result, status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString('utf8')});
        }
      };
      response.on('data', chunk => {
        chunks.push(chunk);
        onData?.(chunk);
      });
      response.on('end', () => finish({aborted: false}));
      response.on('aborted', () => finish({aborted: true}));
      response.on('error', error => {
        if (error.code === 'ECONNRESET') {
          finish({aborted: true});
          return;
        }
        reject(error);
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

function rawRequest(server, raw) {
  const {host, port} = serverAddress(server);
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({host, port});
    const chunks = [];
    socket.on('connect', () => socket.end(raw));
    socket.on('data', chunk => chunks.push(chunk));
    socket.on('error', reject);
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function readNextSocketResponse(socket) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const fail = error => {
      socket.removeListener('data', onData);
      socket.removeListener('end', onEnd);
      reject(error);
    };
    const onEnd = () => fail(new Error('Socket ended before an HTTP response completed'));
    const onData = chunk => {
      buffer += chunk.toString('utf8');
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        return;
      }
      socket.removeListener('data', onData);
      socket.removeListener('end', onEnd);
      resolve(buffer);
    };
    socket.on('data', onData);
    socket.once('end', onEnd);
    socket.once('error', fail);
  });
}

function readSocketToEnd(socket) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    socket.on('data', chunk => chunks.push(chunk));
    socket.once('error', reject);
    socket.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function completionRequest(overrides = {}) {
  return {
    model: config.runtimeId,
    messages: [{role: 'user', content: 'Hello.'}],
    ...overrides,
  };
}

function authenticatedHeaders(extra = {}) {
  return {
    'Content-Type': 'application/json',
    'X-Runtime-Auth': config.runtimeAuthToken,
    ...extra,
  };
}

function parseJson(response) {
  assert.match(response.headers['content-type'] ?? '', /^application\/json(?:;|$)/);
  return JSON.parse(response.body);
}

test('health endpoint succeeds without runtime authentication', async () => {
  const harness = createRuntimeHarness();
  await withServer(harness.runtime, async server => {
    const response = await request(server, {method: 'GET', path: '/health'});

    assert.equal(response.status, 200);
    assert.deepEqual(parseJson(response), {status: 'ok'});
    assert.equal(harness.calls.complete.length, 0);
  });
});

test('route failures use a generic JSON 404 response', async () => {
  await withServer(createRuntimeHarness().runtime, async server => {
    const response = await request(server, {method: 'GET', path: '/not-a-route'});

    assert.equal(response.status, 404);
    assert.deepEqual(parseJson(response), {
      error: {message: 'Not found', type: 'invalid_request_error'},
    });
  });
});

test('route rejects malformed request targets without terminating the server', {timeout: 1_000}, async () => {
  await withServer(createRuntimeHarness().runtime, async server => {
    const malformed = await rawRequest(
      server,
      [
        'GET http://example.com:abc/ HTTP/1.1',
        'Host: 127.0.0.1',
        'Connection: close',
        '',
        '',
      ].join('\r\n'),
    );

    assert.match(malformed, /^HTTP\/1\.1 400 /);
    assert.match(malformed, /Invalid request/);

    const health = await request(server, {method: 'GET', path: '/health'});
    assert.equal(health.status, 200);
    assert.deepEqual(parseJson(health), {status: 'ok'});
  });
});

test('completions reject missing or wrong auth without echoing either token', async () => {
  const harness = createRuntimeHarness();
  await withServer(harness.runtime, async server => {
    for (const headers of [
      {'Content-Type': 'application/json'},
      {'Content-Type': 'application/json', 'X-Runtime-Auth': 'supplied-wrong-token'},
    ]) {
      const response = await request(server, {
        headers,
        body: JSON.stringify(completionRequest()),
      });

      assert.equal(response.status, 401);
      assert.deepEqual(parseJson(response), {
        error: {message: 'Unauthorized', type: 'authentication_error'},
      });
      assert.doesNotMatch(response.body, /expected-runtime-token|supplied-wrong-token/);
    }
    assert.equal(harness.calls.complete.length, 0);
  });
});

test('completions reject duplicate conversation headers from raw HTTP fields', async () => {
  const harness = createRuntimeHarness();
  const body = JSON.stringify(completionRequest());
  await withServer(harness.runtime, async server => {
    const response = await rawRequest(
      server,
      [
        `POST ${completionPath} HTTP/1.1`,
        'Host: 127.0.0.1',
        'Content-Type: application/json',
        `Content-Length: ${Buffer.byteLength(body)}`,
        `X-Runtime-Auth: ${config.runtimeAuthToken}`,
        'X-Weave-Conversation-Id: first',
        'X-Weave-Conversation-Id: second',
        'Connection: close',
        '',
        body,
      ].join('\r\n'),
    );

    assert.match(response, /^HTTP\/1\.1 400 /);
    assert.match(response, /Invalid request/);
    assert.doesNotMatch(response, /first|second|expected-runtime-token/);
    assert.equal(harness.calls.complete.length, 0);
  });
});

test('completions reject malformed conversation context without invoking the runtime', async () => {
  const harness = createRuntimeHarness();
  await withServer(harness.runtime, async server => {
    for (const conversationId of ['', '%', '%0A', 'x'.repeat(257)]) {
      const response = await request(server, {
        headers: authenticatedHeaders({'X-Weave-Conversation-Id': conversationId}),
        body: JSON.stringify(completionRequest()),
      });

      assert.equal(response.status, 400);
      assert.deepEqual(parseJson(response), {
        error: {message: 'Invalid request', type: 'invalid_request_error'},
      });
    }
    assert.equal(harness.calls.complete.length, 0);
  });
});

test('invalid conversation context drains a large body before reusing its keep-alive socket', {timeout: 2_000}, async () => {
  await withServer(createRuntimeHarness().runtime, async server => {
    const {host, port} = serverAddress(server);
    const socket = net.createConnection({host, port});
    const body = JSON.stringify(completionRequest({
      messages: [{role: 'user', content: 'x'.repeat(512 * 1024)}],
    }));
    try {
      await once(socket, 'connect');
      const invalidResponse = readNextSocketResponse(socket);
      socket.write([
        `POST ${completionPath} HTTP/1.1`,
        'Host: 127.0.0.1',
        'Content-Type: application/json',
        `Content-Length: ${Buffer.byteLength(body)}`,
        `X-Runtime-Auth: ${config.runtimeAuthToken}`,
        'X-Weave-Conversation-Id: %',
        'Connection: keep-alive',
        '',
        '',
      ].join('\r\n'));
      assert.match(await invalidResponse, /^HTTP\/1\.1 400 /);

      const healthResponse = readSocketToEnd(socket);
      socket.end(body + [
        'GET /health HTTP/1.1',
        'Host: 127.0.0.1',
        'Connection: close',
        '',
        '',
      ].join('\r\n'));
      assert.match(await healthResponse, /^HTTP\/1\.1 200 /);
    } finally {
      socket.destroy();
    }
  });
});

test('completions reject invalid JSON and bodies over the one MiB limit', async () => {
  const harness = createRuntimeHarness();
  await withServer(harness.runtime, async server => {
    const invalidJson = await request(server, {
      headers: authenticatedHeaders(),
      body: '{not json',
    });
    assert.equal(invalidJson.status, 400);
    assert.deepEqual(parseJson(invalidJson), {
      error: {message: 'Invalid request', type: 'invalid_request_error'},
    });

    const overLimit = await request(server, {
      headers: authenticatedHeaders(),
      body: 'x'.repeat(1024 * 1024 + 1),
    });
    assert.equal(overLimit.status, 413);
    assert.deepEqual(parseJson(overLimit), {
      error: {message: 'Request too large', type: 'invalid_request_error'},
    });
    assert.equal(harness.calls.complete.length, 0);
  });
});

test('completions reject a caller-selected model, unsupported methods, and malformed requests', async () => {
  const harness = createRuntimeHarness();
  await withServer(harness.runtime, async server => {
    const wrongModel = await request(server, {
      headers: authenticatedHeaders(),
      body: JSON.stringify(completionRequest({model: 'caller-selected-model'})),
    });
    assert.equal(wrongModel.status, 400);

    const method = await request(server, {
      method: 'GET',
      headers: authenticatedHeaders(),
    });
    assert.equal(method.status, 405);
    assert.equal(method.headers.allow, 'POST');

    for (const malformed of [
      completionRequest({messages: []}),
      completionRequest({messages: [{role: 'user', content: 1}]}),
      completionRequest({temperature: 'warm'}),
      completionRequest({top_p: 2}),
      completionRequest({max_tokens: 0}),
      completionRequest({stop: [1]}),
      completionRequest({n: -1}),
      completionRequest({presence_penalty: 3}),
      completionRequest({frequency_penalty: Number.POSITIVE_INFINITY}),
      completionRequest({response_format: {type: 'unsupported'}}),
      completionRequest({tools: [{type: 'function', function: {name: 1}}]}),
      completionRequest({tool_choice: {type: 'function', function: {name: 1}}}),
      completionRequest({parallel_tool_calls: 'yes'}),
      completionRequest({stream: 'yes'}),
      completionRequest({stream_options: {include_usage: false}}),
      completionRequest({stream_options: {include_usage: true, extra: true}}),
      completionRequest({stream_options: [{include_usage: true}]}),
      completionRequest({base_url: 'https://caller-selected.example'}),
    ]) {
      const response = await request(server, {
        headers: authenticatedHeaders(),
        body: JSON.stringify(malformed),
      });
      assert.equal(response.status, 400);
      assert.deepEqual(parseJson(response), {
        error: {message: 'Invalid request', type: 'invalid_request_error'},
      });
    }
    assert.equal(harness.calls.complete.length, 0);
    assert.equal(harness.calls.stream.length, 0);
  });
});

test('JSON response forwards a decoded conversation context and preserves the narrow request fields', async () => {
  let signal;
  const harness = createRuntimeHarness({
    complete: async (_request, options) => {
      signal = options.signal;
      return {
        id: 'chat-456',
        object: 'chat.completion',
        created: 2,
        model: config.runtimeId,
        choices: [],
      };
    },
  });
  const completion = completionRequest({
    messages: [
      {role: 'system', content: 'Be concise.'},
      {role: 'user', content: 'Hello.'},
    ],
    temperature: 0.25,
    top_p: 0.9,
    max_tokens: 40,
    stop: ['END'],
    n: 1,
    presence_penalty: 0.5,
    frequency_penalty: -0.5,
    response_format: {type: 'json_object'},
    tools: [
      {
        type: 'function',
        function: {
          name: 'lookup',
          description: 'Find a value.',
          parameters: {type: 'object'},
          strict: true,
        },
      },
    ],
    tool_choice: {type: 'function', function: {name: 'lookup'}},
    parallel_tool_calls: false,
  });
  await withServer(harness.runtime, async server => {
    const response = await request(server, {
      headers: authenticatedHeaders({'X-Weave-Conversation-Id': 'team%2Fconversation'}),
      body: JSON.stringify(completion),
    });

    assert.equal(response.status, 200);
    assert.equal(response.headers['x-weave-conversation-id'], 'team%2Fconversation');
    assert.deepEqual(parseJson(response), {
      id: 'chat-456',
      object: 'chat.completion',
      created: 2,
      model: config.runtimeId,
      choices: [],
    });
    assert.deepEqual(harness.calls.complete, [
      {
        request: completion,
        options: {conversationId: 'team/conversation', signal},
      },
    ]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(signal.aborted, false);
  });
});

test('JSON completion accepts assistant reasoning in multi-turn history', async () => {
  const harness = createRuntimeHarness();
  const completion = completionRequest({
    messages: [
      {role: 'user', content: 'What is 37 times 14?'},
      {
        role: 'assistant',
        content: '37 times 14 is 518.',
        reasoning_content: 'Multiply 37 by 10 and by 4, then add.',
      },
      {role: 'user', content: 'Now add 2.'},
    ],
  });

  await withServer(harness.runtime, async server => {
    const response = await request(server, {
      headers: authenticatedHeaders(),
      body: JSON.stringify(completion),
    });

    assert.equal(response.status, 200);
    assert.deepEqual(harness.calls.complete[0].request, completion);
  });
});

test('JSON response preserves assistant reasoning returned by the runtime', async () => {
  const harness = createRuntimeHarness({
    complete: async () => ({
      id: 'reasoning-response',
      model: config.runtimeId,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: 'The concise final answer.',
            reasoning_content: 'private reasoning context',
          },
          finish_reason: 'stop',
        },
      ],
    }),
  });

  await withServer(harness.runtime, async server => {
    const response = await request(server, {
      headers: authenticatedHeaders(),
      body: JSON.stringify(completionRequest()),
    });

    assert.equal(response.status, 200);
    assert.equal(
      parseJson(response).choices[0].message.reasoning_content,
      'private reasoning context',
    );
  });
});

test('conversation header is generated for a direct JSON completion', async () => {
  const harness = createRuntimeHarness();
  await withServer(harness.runtime, async server => {
    const response = await request(server, {
      headers: authenticatedHeaders(),
      body: JSON.stringify(completionRequest()),
    });

    assert.equal(response.status, 200);
    assert.match(response.headers['x-weave-conversation-id'], /^[0-9a-f-]{36}$/);
    assert.equal(
      harness.calls.complete[0].options.conversationId,
      response.headers['x-weave-conversation-id'],
    );
  });
});

test('JSON response turns runtime failures into a generic 502 before headers are sent', async () => {
  const harness = createRuntimeHarness({
    complete: async () => {
      throw new Error('private downstream stack detail');
    },
  });
  await withServer(harness.runtime, async server => {
    const response = await request(server, {
      headers: authenticatedHeaders(),
      body: JSON.stringify(completionRequest()),
    });

    assert.equal(response.status, 502);
    assert.deepEqual(parseJson(response), {
      error: {message: 'Upstream service unavailable', type: 'api_error'},
    });
    assert.doesNotMatch(response.body, /private downstream stack detail/);
  });
});

test('SSE response frames runtime chunks, terminates with DONE, and does not abort a normal request', async () => {
  let signal;
  const harness = createRuntimeHarness({
    stream: (_request, options) => {
      signal = options.signal;
      return (async function* () {
        yield {id: 'chunk-1', model: config.runtimeId, choices: [{index: 0, delta: {content: 'Hel'}}]};
        yield {id: 'chunk-1', model: config.runtimeId, choices: [{index: 0, delta: {content: 'lo'}}]};
      })();
    },
  });
  await withServer(harness.runtime, async server => {
    const response = await request(server, {
      headers: authenticatedHeaders({'X-Weave-Conversation-Id': 'sse%2Fconversation'}),
      body: JSON.stringify(completionRequest({stream: true})),
    });

    assert.equal(response.status, 200);
    assert.match(response.headers['content-type'], /^text\/event-stream(?:;|$)/);
    assert.equal(response.headers['cache-control'], 'no-cache');
    assert.equal(response.headers.connection, 'keep-alive');
    assert.equal(response.headers['x-weave-conversation-id'], 'sse%2Fconversation');
    assert.equal(
      response.body,
      'data: {"id":"chunk-1","model":"sample-agent","choices":[{"index":0,"delta":{"content":"Hel"}}]}\n\n' +
        'data: {"id":"chunk-1","model":"sample-agent","choices":[{"index":0,"delta":{"content":"lo"}}]}\n\n' +
        'data: [DONE]\n\n',
    );
    assert.equal(harness.calls.complete.length, 0);
    assert.equal(harness.calls.stream[0].options.conversationId, 'sse/conversation');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(signal.aborted, false);
  });
});

test('SSE response preserves reasoning deltas returned by the runtime', async () => {
  const harness = createRuntimeHarness({
    stream: () =>
      (async function* () {
        yield {
          id: 'reasoning-chunk',
          model: config.runtimeId,
          choices: [
            {
              index: 0,
              delta: {reasoning_content: 'private reasoning context'},
              finish_reason: null,
            },
          ],
        };
      })(),
  });

  await withServer(harness.runtime, async server => {
    const response = await request(server, {
      headers: authenticatedHeaders(),
      body: JSON.stringify(completionRequest({stream: true})),
    });

    assert.equal(response.status, 200);
    assert.match(response.body, /"reasoning_content":"private reasoning context"/);
  });
});

test('SSE normal exhaustion does not cancel the runtime iterator', async () => {
  let nextIndex = 0;
  let returnCalls = 0;
  const chunks = [
    {id: 'normal-iterator', choices: [{index: 0, delta: {content: 'done'}}]},
  ];
  const harness = createRuntimeHarness({
    stream: () => ({
      [Symbol.asyncIterator]() {
        return {
          async next() {
            if (nextIndex === chunks.length) {
              return {done: true};
            }
            const value = chunks[nextIndex];
            nextIndex += 1;
            return {done: false, value};
          },
          async return() {
            returnCalls += 1;
            return {done: true};
          },
        };
      },
    }),
  });
  await withServer(harness.runtime, async server => {
    const response = await request(server, {
      headers: authenticatedHeaders(),
      body: JSON.stringify(completionRequest({stream: true})),
    });

    assert.equal(response.status, 200);
    assert.equal(returnCalls, 0);
  });
});

test('SSE accepts Weave usage stream options and passes them to the runtime', async () => {
  const harness = createRuntimeHarness();
  const completion = completionRequest({
    stream: true,
    stream_options: {include_usage: true},
  });
  await withServer(harness.runtime, async server => {
    const response = await request(server, {
      headers: authenticatedHeaders(),
      body: JSON.stringify(completion),
    });

    assert.equal(response.status, 200);
    assert.equal(harness.calls.complete.length, 0);
    assert.equal(harness.calls.stream.length, 1);
    assert.deepEqual(harness.calls.stream[0].request, completion);
  });
});

test('SSE failure before headers becomes a generic 502 JSON response', async () => {
  const harness = createRuntimeHarness({
    stream: () =>
      (async function* () {
        throw new Error('private pre-header downstream detail');
      })(),
  });
  await withServer(harness.runtime, async server => {
    const response = await request(server, {
      headers: authenticatedHeaders(),
      body: JSON.stringify(completionRequest({stream: true})),
    });

    assert.equal(response.status, 502);
    assert.deepEqual(parseJson(response), {
      error: {message: 'Upstream service unavailable', type: 'api_error'},
    });
    assert.doesNotMatch(response.body, /private pre-header downstream detail/);
  });
});

test('SSE failure after headers closes the response without a status rewrite', async () => {
  let releaseFailure;
  const waitForClientToReceiveFirstChunk = new Promise(resolve => {
    releaseFailure = resolve;
  });
  const harness = createRuntimeHarness({
    stream: () =>
      (async function* () {
        yield {id: 'chunk-2', choices: [{index: 0, delta: {content: 'partial'}}]};
        await waitForClientToReceiveFirstChunk;
        throw new Error('private post-header downstream detail');
      })(),
  });
  await withServer(harness.runtime, async server => {
    const response = await requestUntilClosed(server, {
      headers: authenticatedHeaders(),
      body: JSON.stringify(completionRequest({stream: true})),
      onData: () => releaseFailure(),
    });

    assert.equal(response.status, 200);
    assert.equal(response.aborted, true);
    assert.match(response.body, /^data: /);
    assert.match(response.body, /partial/);
    assert.doesNotMatch(response.body, /\[DONE\]|private post-header downstream detail|Upstream service unavailable/);
  });
});

test('SSE cleanup returns the runtime iterator when a chunk cannot be serialized', {timeout: 1_000}, async () => {
  const cyclicChunk = {};
  cyclicChunk.self = cyclicChunk;
  let closeIterator;
  const iteratorClosed = new Promise(resolve => {
    closeIterator = resolve;
  });
  let returnCalls = 0;
  const harness = createRuntimeHarness({
    stream: () => ({
      [Symbol.asyncIterator]() {
        return {
          async next() {
            return {done: false, value: cyclicChunk};
          },
          async return() {
            returnCalls += 1;
            closeIterator();
            return {done: true};
          },
        };
      },
    }),
  });
  await withServer(harness.runtime, async server => {
    const {host, port} = serverAddress(server);
    const client = http.request({
      host,
      port,
      method: 'POST',
      path: completionPath,
      headers: authenticatedHeaders(),
    });
    client.on('error', () => {});
    client.end(JSON.stringify(completionRequest({stream: true})));

    await iteratorClosed;
    assert.equal(returnCalls, 1);
  });
});

test('a disconnected client aborts the downstream signal after a fully read request', {timeout: 1_000}, async () => {
  let startCompletion;
  const started = new Promise(resolve => {
    startCompletion = resolve;
  });
  let observeAbort;
  const aborted = new Promise(resolve => {
    observeAbort = resolve;
  });
  const harness = createRuntimeHarness({
    complete: (_request, {signal}) => {
      startCompletion(signal);
      return new Promise(resolve => {
        signal.addEventListener('abort', () => {
          observeAbort(signal);
          resolve({choices: []});
        });
      });
    },
  });
  await withServer(harness.runtime, async server => {
    const {host, port} = serverAddress(server);
    const client = http.request({
      host,
      port,
      method: 'POST',
      path: completionPath,
      headers: authenticatedHeaders(),
    });
    client.on('error', () => {});
    client.end(JSON.stringify(completionRequest()));

    const signal = await started;
    client.destroy();
    const abortedSignal = await aborted;
    assert.equal(abortedSignal, signal);
    assert.equal(signal.aborted, true);
  });
});

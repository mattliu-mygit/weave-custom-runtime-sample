import assert from 'node:assert/strict';
import test from 'node:test';

import {pollUntil, runVerification} from '../scripts/verify-e2e.mjs';

const config = {
  inferenceModel: 'provider/downstream-model',
  wandbApiKey: 'wandb-secret',
  wandbProject: 'example-entity/example-project',
  runtimeAuthToken: 'runtime-secret',
  runtimeId: 'sample-agent',
  runtimeName: 'Example Runtime',
};

function completionResponse(conversationId, overrides = {}) {
  return {
    conversation_id: conversationId,
    span_id: 'ingress-span',
    trace_id: 'ingress-trace',
    response: {
      id: 'completion-response',
      choices: [
        {message: {role: 'assistant', content: 'Verified response.'}},
      ],
    },
    ...overrides,
  };
}

function correlatedSpans(conversationId) {
  return [
    {
      conversation_id: conversationId,
      span_id: 'ingress-span',
      trace_id: 'ingress-trace',
      operation_name: 'chat',
      agent_name: 'Weave Chat Playground',
    },
    {
      conversation_id: conversationId,
      span_id: 'runtime-turn',
      trace_id: 'runtime-trace',
      parent_span_id: null,
      operation_name: 'invoke_agent',
      agent_name: 'Example Runtime',
    },
    {
      conversation_id: conversationId,
      span_id: 'runtime-llm',
      trace_id: 'runtime-trace',
      parent_span_id: 'runtime-turn',
      operation_name: 'chat',
      agent_name: 'Example Runtime',
      provider_name: 'wandb-inference',
      request_model: 'provider/downstream-model',
      response_id: 'completion-response',
    },
  ];
}

test('verifies one tracked completion and its separate correlated runtime trace', async () => {
  const requests = [];
  const spanQueries = [];
  const lines = [];
  let conversationId;
  let spanQueryCount = 0;

  const result = await runVerification({
    config,
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      conversationId = body.conversation_id;
      requests.push({url, options, body});
      return new Response(JSON.stringify(completionResponse(conversationId)), {
        status: 200,
        headers: {'Content-Type': 'application/json'},
      });
    },
    client: {
      async getAgentSpans(options) {
        spanQueries.push(options);
        spanQueryCount += 1;
        return {
          data: {
            spans:
              spanQueryCount === 1 ? [] : correlatedSpans(conversationId),
          },
        };
      },
    },
    poll: async (check, options) => {
      assert.deepEqual(options, {intervalMs: 2_000, timeoutMs: 60_000});
      assert.equal(await check(), undefined);
      return check();
    },
    log: line => lines.push(line),
  });

  assert.match(conversationId, /^[0-9a-f]{8}-[0-9a-f-]{27}$/i);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://trace.wandb.ai/completions/create');
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(requests[0].options.headers['Content-Type'], 'application/json');
  assert.equal(
    Buffer.from(
      requests[0].options.headers.Authorization.slice('Basic '.length),
      'base64',
    ).toString('utf8'),
    'api:wandb-secret',
  );
  assert.deepEqual(requests[0].body, {
    project_id: 'example-entity/example-project',
    inputs: {
      model: 'custom::Example Runtime::sample-agent',
      messages: [
        {
          role: 'user',
          content: 'Reply with a short confirmation that the custom runtime is working.',
        },
      ],
    },
    track_llm_call: true,
    conversation_id: conversationId,
    source: 'custom-runtime-sample-e2e',
  });
  assert.equal(spanQueries.length, 2);
  assert.deepEqual(spanQueries[0], {
    query: {
      $expr: {
        $eq: [
          {$getField: 'conversation_id'},
          {$literal: conversationId},
        ],
      },
    },
    limit: 100,
  });
  assert.deepEqual(result, {
    conversationUrl:
      `https://wandb.ai/example-entity/example-project/weave/agents/conversations/${conversationId}`,
    wandbIngressSpanId: 'ingress-span',
    runtimeTurnSpanId: 'runtime-turn',
    runtimeLlmSpanId: 'runtime-llm',
  });
  assert.deepEqual(lines, [
    `Conversation verified: ${result.conversationUrl}`,
    'W&B ingress span: ingress-span',
    'Runtime turn span: runtime-turn',
    'Runtime LLM span: runtime-llm',
  ]);
  assert.doesNotMatch(
    JSON.stringify({result, lines}),
    /wandb-secret|runtime-secret/,
  );
});

test('rejects invalid tracked completion responses without exposing secrets', async () => {
  const invalidResponses = [
    id => completionResponse('different-conversation'),
    id => completionResponse(id, {span_id: ''}),
    id => completionResponse(id, {trace_id: ''}),
    id => completionResponse(id, {response: {
      id: '',
      choices: [{message: {role: 'assistant', content: 'Verified response.'}}],
    }}),
    id => completionResponse(id, {response: {choices: []}}),
    id => completionResponse(id, {
      response: {choices: [{message: {role: 'assistant', content: '  '}}]},
    }),
  ];

  for (const makeResponse of invalidResponses) {
    await assert.rejects(
      runVerification({
        config,
        fetchImpl: async (_url, options) => {
          const id = JSON.parse(options.body).conversation_id;
          return new Response(JSON.stringify(makeResponse(id)), {status: 200});
        },
        client: {getAgentSpans: assert.fail},
        poll: assert.fail,
        log: assert.fail,
      }),
      error =>
        error instanceof Error &&
        /completion response/.test(error.message) &&
        !/wandb-secret|runtime-secret/.test(error.message),
    );
  }
});

test('waits until the exact ingress and distinct root runtime Turn and LLM trace appear', async t => {
  const invalidSpanSets = [
    {
      name: 'missing exact ingress span',
      change: spans => spans.filter(span => span.span_id !== 'ingress-span'),
    },
    {
      name: 'runtime Turn is not a root',
      change: spans => spans.map(span =>
        span.span_id === 'runtime-turn'
          ? {...span, parent_span_id: 'unexpected-parent'}
          : span,
      ),
    },
    {
      name: 'runtime agent name differs',
      change: spans => spans.map(span =>
        span.span_id === 'runtime-turn'
          ? {...span, agent_name: 'Different Runtime'}
          : span,
      ),
    },
    {
      name: 'runtime LLM parent differs',
      change: spans => spans.map(span =>
        span.span_id === 'runtime-llm'
          ? {...span, parent_span_id: 'different-parent'}
          : span,
      ),
    },
    {
      name: 'runtime LLM provider differs',
      change: spans => spans.map(span =>
        span.span_id === 'runtime-llm'
          ? {...span, provider_name: 'different-provider'}
          : span,
      ),
    },
    {
      name: 'runtime LLM request model differs',
      change: spans => spans.map(span =>
        span.span_id === 'runtime-llm'
          ? {...span, request_model: 'different/model'}
          : span,
      ),
    },
    {
      name: 'runtime trace matches ingress trace',
      change: spans => spans.map(span =>
        span.trace_id === 'runtime-trace'
          ? {...span, trace_id: 'ingress-trace'}
          : span,
      ),
    },
    {
      name: 'runtime span ID matches ingress span ID',
      change: spans => spans.map(span =>
        span.span_id === 'runtime-turn'
          ? {...span, span_id: 'ingress-span'}
          : span.span_id === 'runtime-llm'
            ? {...span, parent_span_id: 'ingress-span'}
            : span,
      ),
    },
    {
      name: 'runtime LLM span ID matches ingress span ID',
      change: spans => spans.map(span =>
        span.span_id === 'runtime-llm'
          ? {...span, span_id: 'ingress-span'}
          : span,
      ),
    },
    {
      name: 'runtime LLM span ID matches runtime Turn span ID',
      change: spans => spans.map(span =>
        span.span_id === 'runtime-llm'
          ? {...span, span_id: 'runtime-turn'}
          : span,
      ),
    },
  ];

  for (const {name, change} of invalidSpanSets) {
    await t.test(name, async () => {
      let id;
      await assert.rejects(
        runVerification({
          config,
          fetchImpl: async (_url, options) => {
            id = JSON.parse(options.body).conversation_id;
            return new Response(JSON.stringify(completionResponse(id)), {status: 200});
          },
          client: {
            async getAgentSpans() {
              return {data: {spans: change(correlatedSpans(id))}};
            },
          },
          poll: async check => {
            assert.equal(await check(), undefined);
            throw new Error('Timed out waiting for correlated spans');
          },
          log: assert.fail,
        }),
        /Timed out waiting for correlated spans/,
      );
    });
  }
});

test('accepts absent, null, and empty root parent representations', async () => {
  for (const parentSpanId of [undefined, null, '']) {
    let id;
    const spansWithRoot = conversationId =>
      correlatedSpans(conversationId).map(span => {
        if (span.span_id !== 'runtime-turn') {
          return span;
        }
        if (parentSpanId === undefined) {
          const {parent_span_id: _removed, ...withoutParent} = span;
          return withoutParent;
        }
        return {...span, parent_span_id: parentSpanId};
      });

    const result = await runVerification({
      config,
      fetchImpl: async (_url, options) => {
        id = JSON.parse(options.body).conversation_id;
        return new Response(JSON.stringify(completionResponse(id)), {status: 200});
      },
      client: {
        async getAgentSpans() {
          return {data: {spans: spansWithRoot(id)}};
        },
      },
      poll: async check => check(),
      log: () => {},
    });

    assert.equal(result.runtimeTurnSpanId, 'runtime-turn');
  }
});

test('selects the successful runtime attempt for the tracked response', async () => {
  let id;

  const result = await runVerification({
    config,
    fetchImpl: async (_url, options) => {
      id = JSON.parse(options.body).conversation_id;
      return new Response(JSON.stringify(completionResponse(id)), {status: 200});
    },
    client: {
      async getAgentSpans() {
        const [ingress, successfulTurn, successfulLlm] = correlatedSpans(id);
        return {
          data: {
            spans: [
              ingress,
              {
                ...successfulTurn,
                span_id: 'failed-turn',
                trace_id: 'failed-trace',
                status_code: 'ERROR',
              },
              {
                ...successfulLlm,
                span_id: 'failed-llm',
                trace_id: 'failed-trace',
                parent_span_id: 'failed-turn',
                response_id: 'different-response',
                status_code: 'ERROR',
              },
              {...successfulTurn, status_code: 'OK'},
              {...successfulLlm, status_code: 'UNSET'},
            ],
          },
        };
      },
    },
    poll: async check => check(),
    log: () => {},
  });

  assert.equal(result.runtimeTurnSpanId, 'runtime-turn');
  assert.equal(result.runtimeLlmSpanId, 'runtime-llm');
});

test('does not match when the only runtime attempt failed or belongs to another response', async t => {
  const badAttempts = [
    {
      name: 'errored Turn',
      change: spans => spans.map(span =>
        span.span_id === 'runtime-turn'
          ? {...span, status_code: 'ERROR'}
          : span,
      ),
    },
    {
      name: 'errored LLM call',
      change: spans => spans.map(span =>
        span.span_id === 'runtime-llm'
          ? {...span, status_code: 'ERROR'}
          : span,
      ),
    },
    {
      name: 'LLM call for a different response',
      change: spans => spans.map(span =>
        span.span_id === 'runtime-llm'
          ? {...span, response_id: 'different-response'}
          : span,
      ),
    },
  ];

  for (const {name, change} of badAttempts) {
    await t.test(name, async () => {
      let id;
      await assert.rejects(
        runVerification({
          config,
          fetchImpl: async (_url, options) => {
            id = JSON.parse(options.body).conversation_id;
            return new Response(JSON.stringify(completionResponse(id)), {status: 200});
          },
          client: {
            async getAgentSpans() {
              return {data: {spans: change(correlatedSpans(id))}};
            },
          },
          poll: async check => {
            assert.equal(await check(), undefined);
            throw new Error('Timed out waiting for correlated spans');
          },
          log: assert.fail,
        }),
        /Timed out waiting for correlated spans/,
      );
    });
  }
});

test('accepts public Weave success status representations', async () => {
  for (const statusCode of [undefined, 'UNSET', 'OK']) {
    let id;
    const spansWithStatus = conversationId =>
      correlatedSpans(conversationId).map(span =>
        span.operation_name === 'invoke_agent' || span.span_id === 'runtime-llm'
          ? {...span, status_code: statusCode}
          : span,
      );

    const result = await runVerification({
      config,
      fetchImpl: async (_url, options) => {
        id = JSON.parse(options.body).conversation_id;
        return new Response(JSON.stringify(completionResponse(id)), {status: 200});
      },
      client: {
        async getAgentSpans() {
          return {data: {spans: spansWithStatus(id)}};
        },
      },
      poll: async check => check(),
      log: () => {},
    });

    assert.equal(result.runtimeTurnSpanId, 'runtime-turn');
    assert.equal(result.runtimeLlmSpanId, 'runtime-llm');
  }
});

test('bounds a tracked completion even when fetch ignores its abort signal', {timeout: 200}, async () => {
  let signal;
  await assert.rejects(
    runVerification({
      config,
      completionTimeoutMs: 10,
      fetchImpl: async (_url, options) => {
        signal = options.signal;
        return new Promise(() => {});
      },
      client: {getAgentSpans: assert.fail},
      poll: assert.fail,
      log: assert.fail,
    }),
    error =>
      error instanceof Error &&
      /Tracked completion request failed/.test(error.message) &&
      !/wandb-secret|runtime-secret/.test(error.message),
  );
  assert.equal(signal instanceof AbortSignal, true);
  assert.equal(signal.aborted, true);
});

test('retries transient span-query failures until correlated spans arrive', async () => {
  const transientErrors = [
    new TypeError('network unavailable'),
    {status: 408},
    {response: {status: 429}},
    {statusCode: 503},
  ];
  let id;
  let attempts = 0;

  const result = await runVerification({
    config,
    fetchImpl: async (_url, options) => {
      id = JSON.parse(options.body).conversation_id;
      return new Response(JSON.stringify(completionResponse(id)), {status: 200});
    },
    client: {
      async getAgentSpans() {
        const error = transientErrors[attempts];
        attempts += 1;
        if (error !== undefined) {
          throw error;
        }
        return {data: {spans: correlatedSpans(id)}};
      },
    },
    poll: async check => {
      for (let index = 0; index <= transientErrors.length; index += 1) {
        const matched = await check();
        if (matched !== undefined) {
          return matched;
        }
      }
      assert.fail('Expected correlated spans after transient failures');
    },
    log: () => {},
  });

  assert.equal(attempts, transientErrors.length + 1);
  assert.equal(result.runtimeTurnSpanId, 'runtime-turn');
});

test('fails fast and safely on permanent span-query client errors', async () => {
  for (const permanentError of [
    {status: 400, message: 'wandb-secret'},
    {response: {status: 401}, message: 'runtime-secret'},
    {statusCode: 422, message: 'sensitive response body'},
  ]) {
    let id;
    let attempts = 0;
    await assert.rejects(
      runVerification({
        config,
        fetchImpl: async (_url, options) => {
          id = JSON.parse(options.body).conversation_id;
          return new Response(JSON.stringify(completionResponse(id)), {status: 200});
        },
        client: {
          async getAgentSpans() {
            attempts += 1;
            throw permanentError;
          },
        },
        poll: async check => check(),
        log: assert.fail,
      }),
      error =>
        error instanceof Error &&
        /Agent span query failed/.test(error.message) &&
        !/wandb-secret|runtime-secret|sensitive/.test(error.message),
    );
    assert.equal(attempts, 1);
  }
});

test('bounds polling even when a span query never settles', {timeout: 200}, async () => {
  await assert.rejects(
    pollUntil(() => new Promise(() => {}), {intervalMs: 1, timeoutMs: 10}),
    /Timed out waiting for correlated spans/,
  );
});

import assert from 'node:assert/strict';
import test from 'node:test';

import {pollUntil, runVerification} from '../scripts/verify-e2e.mjs';

const config = {
  inferenceModel: 'provider/downstream-model',
  wandbApiKey: 'wandb-secret',
  wandbProject: 'example-entity/example-project',
  runtimeAuthToken: 'runtime-secret',
  runtimeId: 'sample-agent',
  runtimeName: 'example-runtime',
};

function completionResponse(conversationId, overrides = {}) {
  return {
    conversation_id: conversationId,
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
      span_id: 'runtime-turn',
      trace_id: 'runtime-trace',
      parent_span_id: null,
      operation_name: 'invoke_agent',
      agent_name: 'example-runtime',
    },
    {
      conversation_id: conversationId,
      span_id: 'planning-llm',
      trace_id: 'runtime-trace',
      parent_span_id: 'runtime-turn',
      operation_name: 'chat',
      provider_name: 'wandb-inference',
      request_model: 'provider/downstream-model',
      response_id: 'planning-response',
    },
    {
      conversation_id: conversationId,
      span_id: 'local-tool',
      trace_id: 'runtime-trace',
      parent_span_id: 'runtime-turn',
      operation_name: 'execute_tool',
      tool_name: 'lookup_local_options',
    },
    {
      conversation_id: conversationId,
      span_id: 'researcher',
      trace_id: 'runtime-trace',
      parent_span_id: 'runtime-turn',
      operation_name: 'invoke_agent',
      agent_name: 'researcher',
    },
    {
      conversation_id: conversationId,
      span_id: 'research-tool',
      trace_id: 'runtime-trace',
      parent_span_id: 'researcher',
      operation_name: 'execute_tool',
      tool_name: 'search_neighborhood_notes',
    },
    {
      conversation_id: conversationId,
      span_id: 'research-context-tool',
      trace_id: 'runtime-trace',
      parent_span_id: 'researcher',
      operation_name: 'execute_tool',
      tool_name: 'assemble_research_context',
      tool_call_result:
        '{"proposedPlan":"Draft","localOptions":{"coffee":{"name":"Storyville Coffee at Pike Place"},"indoorBackup":{"name":"Seattle Art Museum"},"dinner":{"name":"Pioneer Square dinner"},"transit":{"name":"Link light rail"}},"neighborhoodNotes":{"neighborhood":"Pioneer Square","notes":["Walkable"]}}',
    },
    {
      conversation_id: conversationId,
      span_id: 'research-llm',
      trace_id: 'runtime-trace',
      parent_span_id: 'researcher',
      operation_name: 'chat',
      provider_name: 'wandb-inference',
      request_model: 'provider/downstream-model',
      response_id: 'research-response',
    },
    {
      conversation_id: conversationId,
      span_id: 'final-context-tool',
      trace_id: 'runtime-trace',
      parent_span_id: 'runtime-turn',
      operation_name: 'execute_tool',
      tool_name: 'assemble_final_context',
      tool_call_result:
        '{"originalRequest":[{"role":"user","content":"Plan an afternoon"}],"proposedPlan":"Draft","localOptions":{"coffee":{"name":"Storyville Coffee at Pike Place"},"indoorBackup":{"name":"Seattle Art Museum"},"dinner":{"name":"Pioneer Square dinner"},"transit":{"name":"Link light rail"}},"researcherReview":"Review"}',
    },
    {
      conversation_id: conversationId,
      span_id: 'runtime-llm',
      trace_id: 'runtime-trace',
      parent_span_id: 'runtime-turn',
      operation_name: 'chat',
      agent_name: 'example-runtime',
      provider_name: 'wandb-inference',
      request_model: 'provider/downstream-model',
      response_id: 'completion-response',
    },
  ];
}

function completionFetch(conversationId = 'server-generated-conversation') {
  return async (_url, options) => {
    assert.equal(JSON.parse(options.body).conversation_id, undefined);
    return new Response(JSON.stringify(completionResponse(conversationId)), {
      status: 200,
    });
  };
}

test('verifies server-generated context and only the runtime-owned trace', async () => {
  const requests = [];
  const spanQueries = [];
  const lines = [];
  let conversationId;
  let spanQueryCount = 0;

  const result = await runVerification({
    config,
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      assert.equal(body.conversation_id, undefined);
      conversationId = 'server-generated-conversation';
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
      model: 'custom::example-runtime::sample-agent',
      messages: [
        {
          role: 'user',
          content:
            'Plan a relaxed Saturday afternoon in Seattle for two friends. Include coffee, an indoor backup, dinner, and simple transit.',
        },
      ],
    },
    track_llm_call: true,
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
    runtimeTurnSpanId: 'runtime-turn',
    planningLlmSpanId: 'planning-llm',
    localToolSpanId: 'local-tool',
    researcherSpanId: 'researcher',
    researchToolSpanId: 'research-tool',
    researchContextToolSpanId: 'research-context-tool',
    researchLlmSpanId: 'research-llm',
    finalContextToolSpanId: 'final-context-tool',
    finalLlmSpanId: 'runtime-llm',
  });
  assert.deepEqual(lines, [
    `Conversation verified: ${result.conversationUrl}`,
    'Runtime turn span: runtime-turn',
    'Planning LLM span: planning-llm',
    'Local tool span: local-tool',
    'Researcher span: researcher',
    'Research tool span: research-tool',
    'Research context tool span: research-context-tool',
    'Research LLM span: research-llm',
    'Final context tool span: final-context-tool',
    'Final LLM span: runtime-llm',
  ]);
  assert.doesNotMatch(
    JSON.stringify({result, lines}),
    /wandb-secret|runtime-secret/,
  );
});

test('rejects invalid context-only completion responses without exposing secrets', async () => {
  const invalidResponses = [
    () => completionResponse(''),
    () => completionResponse('conversation', {weave_call_id: 'unexpected-call'}),
    () => completionResponse('conversation', {span_id: 'unexpected-span'}),
    () => completionResponse('conversation', {trace_id: 'unexpected-trace'}),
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
        fetchImpl: async () => {
          return new Response(JSON.stringify(makeResponse('conversation')), {status: 200});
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

test('waits until the complete runtime-owned trip-planner hierarchy appears', async t => {
  const invalidSpanSets = [
    {
      name: 'missing runtime Turn',
      change: spans => spans.filter(span => span.span_id !== 'runtime-turn'),
    },
    {
      name: 'missing planning LLM',
      change: spans => spans.filter(span => span.span_id !== 'planning-llm'),
    },
    {
      name: 'missing local tool',
      change: spans => spans.filter(span => span.span_id !== 'local-tool'),
    },
    {
      name: 'missing researcher',
      change: spans => spans.filter(span => span.span_id !== 'researcher'),
    },
    {
      name: 'missing research tool',
      change: spans => spans.filter(span => span.span_id !== 'research-tool'),
    },
    {
      name: 'missing research context tool',
      change: spans =>
        spans.filter(span => span.span_id !== 'research-context-tool'),
    },
    {
      name: 'incomplete research context tool result',
      change: spans =>
        spans.map(span =>
          span.span_id === 'research-context-tool'
            ? {...span, tool_call_result: '{"proposedPlan":"Draft"}'}
            : span,
        ),
    },
    {
      name: 'mismatched research context tool result',
      change: spans =>
        spans.map(span =>
          span.span_id === 'research-context-tool'
            ? {
                ...span,
                tool_call_result:
                  '{"proposedPlan":"Draft","localOptions":{"coffee":{"name":"Storyville Coffee at Pike Place"},"indoorBackup":{"name":"Seattle Art Museum"},"dinner":{"name":"Pioneer Square dinner"},"transit":{"name":"Link light rail"}},"neighborhoodNotes":{"neighborhood":"Capitol Hill","notes":["Walkable"]}}',
              }
            : span,
        ),
    },
    {
      name: 'mismatched deterministic local options',
      change: spans =>
        spans.map(span =>
          span.span_id === 'research-context-tool'
            ? {
                ...span,
                tool_call_result: span.tool_call_result.replace(
                  'Storyville Coffee at Pike Place',
                  'Unrelated coffee shop',
                ),
              }
            : span,
        ),
    },
    {
      name: 'missing research LLM',
      change: spans => spans.filter(span => span.span_id !== 'research-llm'),
    },
    {
      name: 'missing final context tool',
      change: spans => spans.filter(span => span.span_id !== 'final-context-tool'),
    },
    {
      name: 'invalid final context tool result',
      change: spans =>
        spans.map(span =>
          span.span_id === 'final-context-tool'
            ? {...span, tool_call_result: 'not-json'}
            : span,
        ),
    },
    {
      name: 'empty final context tool result',
      change: spans =>
        spans.map(span =>
          span.span_id === 'final-context-tool'
            ? {
                ...span,
                tool_call_result:
                  '{"originalRequest":[],"proposedPlan":"","localOptions":{},"researcherReview":""}',
              }
            : span,
        ),
    },
    {
      name: 'unexpected W&B ingress span',
      change: spans => [
        ...spans,
        {
          conversation_id: spans[0].conversation_id,
          span_id: 'unexpected-ingress',
          trace_id: 'unexpected-ingress-trace',
          parent_span_id: null,
          operation_name: 'chat',
          response_id: 'completion-response',
        },
      ],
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
      name: 'runtime LLM trace differs from its Turn',
      change: spans => spans.map(span =>
        span.span_id === 'runtime-llm'
          ? {...span, trace_id: 'different-runtime-trace'}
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
          fetchImpl: completionFetch(),
          client: {
            async getAgentSpans() {
              id = 'server-generated-conversation';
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
    const id = 'server-generated-conversation';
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
      fetchImpl: completionFetch(id),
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

test('selects the successful runtime attempt for the completion response', async () => {
  const id = 'server-generated-conversation';

  const result = await runVerification({
    config,
    fetchImpl: completionFetch(id),
    client: {
      async getAgentSpans() {
        const successful = correlatedSpans(id);
        const failed = successful.map(span => ({
          ...span,
          span_id: `failed-${span.span_id}`,
          trace_id: 'failed-trace',
          parent_span_id:
            span.parent_span_id == null
              ? span.parent_span_id
              : `failed-${span.parent_span_id}`,
          response_id:
            span.span_id === 'runtime-llm'
              ? 'different-response'
              : span.response_id,
          status_code: 'ERROR',
        }));
        return {
          data: {
            spans: [
              ...failed,
              ...successful.map((span, index) => ({
                ...span,
                status_code: index % 2 === 0 ? 'OK' : 'UNSET',
              })),
            ],
          },
        };
      },
    },
    poll: async check => check(),
    log: () => {},
  });

  assert.equal(result.runtimeTurnSpanId, 'runtime-turn');
  assert.equal(result.finalLlmSpanId, 'runtime-llm');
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
      const id = 'server-generated-conversation';
      await assert.rejects(
        runVerification({
          config,
          fetchImpl: completionFetch(id),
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
    const id = 'server-generated-conversation';
    const spansWithStatus = conversationId =>
      correlatedSpans(conversationId).map(span => ({
        ...span,
        status_code: statusCode,
      }));

    const result = await runVerification({
      config,
      fetchImpl: completionFetch(id),
      client: {
        async getAgentSpans() {
          return {data: {spans: spansWithStatus(id)}};
        },
      },
      poll: async check => check(),
      log: () => {},
    });

    assert.equal(result.runtimeTurnSpanId, 'runtime-turn');
    assert.equal(result.finalLlmSpanId, 'runtime-llm');
  }
});

test('bounds a completion even when fetch ignores its abort signal', {timeout: 200}, async () => {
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
      /Completion request failed/.test(error.message) &&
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
  const id = 'server-generated-conversation';
  let attempts = 0;

  const result = await runVerification({
    config,
    fetchImpl: completionFetch(id),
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
    const id = 'server-generated-conversation';
    let attempts = 0;
    await assert.rejects(
      runVerification({
        config,
        fetchImpl: completionFetch(id),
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

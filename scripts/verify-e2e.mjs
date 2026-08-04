import {randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

import {loadConfig} from '../src/config.mjs';
import {initializeClient, runtimeSelector} from './register.mjs';

const COMPLETIONS_URL = 'https://trace.wandb.ai/completions/create';
const POLL_INTERVAL_MS = 2_000;
const POLL_TIMEOUT_MS = 60_000;
const TRACKED_COMPLETION_TIMEOUT_MS = 60_000;

class TrackedCompletionTimeoutError extends Error {}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function conversationUrl(projectPath, conversationId) {
  const parts = projectPath.split('/');
  if (parts.length !== 2 || parts.some(part => part === '')) {
    throw new Error('WANDB_PROJECT must use the entity/project form');
  }
  const [entity, project] = parts.map(encodeURIComponent);
  return `https://wandb.ai/${entity}/${project}/weave/agents/conversations/${encodeURIComponent(conversationId)}`;
}

function validateCompletionResponse(value, expectedConversationId) {
  const assistantContent =
    value?.response?.choices?.[0]?.message?.content;
  if (
    value?.conversation_id !== expectedConversationId ||
    !isNonEmptyString(value?.span_id) ||
    !isNonEmptyString(value?.trace_id) ||
    !isNonEmptyString(value?.response?.id) ||
    !isNonEmptyString(assistantContent)
  ) {
    throw new Error('Invalid tracked completion response');
  }
  return value;
}

function findCorrelatedSpans(spans, completion, config) {
  const ingress = spans.find(
    span =>
      span.conversation_id === completion.conversation_id &&
      span.span_id === completion.span_id &&
      span.trace_id === completion.trace_id &&
      span.operation_name === 'chat',
  );
  if (ingress === undefined) {
    return undefined;
  }

  const turns = spans.filter(
    span =>
      span.conversation_id === completion.conversation_id &&
      span.operation_name === 'invoke_agent' &&
      span.agent_name === config.runtimeName &&
      span.status_code !== 'ERROR' &&
      (span.parent_span_id == null || span.parent_span_id === '') &&
      isNonEmptyString(span.span_id) &&
      isNonEmptyString(span.trace_id) &&
      span.span_id !== ingress.span_id &&
      span.trace_id !== ingress.trace_id,
  );

  for (const turn of turns) {
    const llm = spans.find(
      span =>
        span.conversation_id === completion.conversation_id &&
        span.operation_name === 'chat' &&
        span.parent_span_id === turn.span_id &&
        span.trace_id === turn.trace_id &&
        span.provider_name === 'wandb-inference' &&
        span.request_model === config.inferenceModel &&
        span.response_id === completion.response.id &&
        span.status_code !== 'ERROR' &&
        isNonEmptyString(span.span_id) &&
        span.span_id !== ingress.span_id &&
        span.span_id !== turn.span_id,
    );
    if (llm !== undefined) {
      return {ingress, turn, llm};
    }
  }

  return undefined;
}

export async function pollUntil(
  check,
  {
    intervalMs = POLL_INTERVAL_MS,
    timeoutMs = POLL_TIMEOUT_MS,
    sleep = duration => new Promise(resolveSleep => setTimeout(resolveSleep, duration)),
  } = {},
) {
  let timeoutHandle;
  const timeout = new Promise((_, reject) => {
    timeoutHandle = setTimeout(
      () => reject(new Error('Timed out waiting for correlated spans')),
      timeoutMs,
    );
  });
  try {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const result = await Promise.race([check(), timeout]);
      if (result !== undefined) {
        return result;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error('Timed out waiting for correlated spans');
      }
      await Promise.race([sleep(Math.min(intervalMs, remaining)), timeout]);
    }
  } finally {
    clearTimeout(timeoutHandle);
  }
}

async function createTrackedCompletion({
  config,
  conversationId,
  fetchImpl,
  timeoutMs,
}) {
  const abortController = new AbortController();
  let timeoutHandle;
  const timeout = new Promise((_, reject) => {
    timeoutHandle = setTimeout(() => {
      abortController.abort();
      reject(new TrackedCompletionTimeoutError());
    }, timeoutMs);
  });

  try {
    let response;
    try {
      response = await Promise.race([
        fetchImpl(COMPLETIONS_URL, {
          method: 'POST',
          headers: {
            Authorization: `Basic ${Buffer.from(`api:${config.wandbApiKey}`).toString('base64')}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            project_id: config.wandbProject,
            inputs: {
              model: runtimeSelector(config),
              messages: [
                {
                  role: 'user',
                  content:
                    'Reply with a short confirmation that the custom runtime is working.',
                },
              ],
            },
            track_llm_call: true,
            conversation_id: conversationId,
            source: 'custom-runtime-sample-e2e',
          }),
          signal: abortController.signal,
        }),
        timeout,
      ]);
    } catch {
      throw new Error('Tracked completion request failed');
    }
    if (!response.ok) {
      throw new Error('Tracked completion request failed');
    }

    let body;
    try {
      body = await Promise.race([response.json(), timeout]);
    } catch (error) {
      if (error instanceof TrackedCompletionTimeoutError) {
        throw new Error('Tracked completion request failed');
      }
      throw new Error('Invalid tracked completion response');
    }
    return validateCompletionResponse(body, conversationId);
  } finally {
    clearTimeout(timeoutHandle);
  }
}

function errorStatus(error) {
  const candidates = [
    error?.status,
    error?.statusCode,
    error?.response?.status,
    error?.response?.statusCode,
  ];
  return candidates.find(status => Number.isInteger(status));
}

function isPermanentSpanQueryError(error) {
  const status = errorStatus(error);
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

export async function runVerification({
  config,
  client,
  fetchImpl = fetch,
  poll = pollUntil,
  log = console.log,
  completionTimeoutMs = TRACKED_COMPLETION_TIMEOUT_MS,
}) {
  const conversationId = randomUUID();
  const completion = await createTrackedCompletion({
    config,
    conversationId,
    fetchImpl,
    timeoutMs: completionTimeoutMs,
  });

  const matched = await poll(
    async () => {
      let response;
      try {
        response = await client.getAgentSpans({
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
      } catch (error) {
        if (isPermanentSpanQueryError(error)) {
          throw new Error('Agent span query failed');
        }
        return undefined;
      }
      return findCorrelatedSpans(response?.data?.spans ?? [], completion, config);
    },
    {intervalMs: POLL_INTERVAL_MS, timeoutMs: POLL_TIMEOUT_MS},
  );

  const result = {
    conversationUrl: conversationUrl(config.wandbProject, conversationId),
    wandbIngressSpanId: matched.ingress.span_id,
    runtimeTurnSpanId: matched.turn.span_id,
    runtimeLlmSpanId: matched.llm.span_id,
  };
  log(`Conversation verified: ${result.conversationUrl}`);
  log(`W&B ingress span: ${result.wandbIngressSpanId}`);
  log(`Runtime turn span: ${result.runtimeTurnSpanId}`);
  log(`Runtime LLM span: ${result.runtimeLlmSpanId}`);
  return result;
}

export async function main({env = process.env, log = console.log} = {}) {
  const config = loadConfig(env);
  const weave = await import('weave');
  const client = await initializeClient(weave, config.wandbProject);
  return runVerification({config, client, log});
}

const isMain =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isMain) {
  main().catch(() => {
    console.error('End-to-end verification failed');
    process.exitCode = 1;
  });
}

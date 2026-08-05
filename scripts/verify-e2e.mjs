import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

import {loadConfig} from '../src/config.mjs';
import {initializeClient, runtimeSelector} from './register.mjs';

const COMPLETIONS_URL = 'https://trace.wandb.ai/completions/create';
const POLL_INTERVAL_MS = 2_000;
const POLL_TIMEOUT_MS = 60_000;
const COMPLETION_TIMEOUT_MS = 60_000;
const EXPECTED_LOCAL_OPTION_NAMES = {
  coffee: 'Storyville Coffee at Pike Place',
  indoorBackup: 'Seattle Art Museum',
  dinner: 'Pioneer Square dinner',
  transit: 'Link light rail',
};

class CompletionTimeoutError extends Error {}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function parseJsonObject(value) {
  if (!isNonEmptyString(value)) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(value);
    return (
      parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed)
        ? parsed
        : undefined
    );
  } catch {
    return undefined;
  }
}

function hasExpectedLocalOptions(value) {
  return Object.entries(EXPECTED_LOCAL_OPTION_NAMES).every(
    ([option, expectedName]) => value?.[option]?.name === expectedName,
  );
}

function hasExpectedResearchContext(value) {
  const context = parseJsonObject(value);
  return (
    isNonEmptyString(context?.proposedPlan) &&
    hasExpectedLocalOptions(context.localOptions) &&
    context.neighborhoodNotes?.neighborhood === 'Pioneer Square' &&
    Array.isArray(context.neighborhoodNotes.notes) &&
    context.neighborhoodNotes.notes.some(isNonEmptyString)
  );
}

function hasExpectedFinalContext(value) {
  const context = parseJsonObject(value);
  return (
    Array.isArray(context?.originalRequest) &&
    context.originalRequest.some(
      message =>
        message?.role === 'user' && isNonEmptyString(message.content),
    ) &&
    isNonEmptyString(context.proposedPlan) &&
    hasExpectedLocalOptions(context.localOptions) &&
    isNonEmptyString(context.researcherReview)
  );
}

function conversationUrl(projectPath, conversationId) {
  const parts = projectPath.split('/');
  if (parts.length !== 2 || parts.some(part => part === '')) {
    throw new Error('WANDB_PROJECT must use the entity/project form');
  }
  const [entity, project] = parts.map(encodeURIComponent);
  return `https://wandb.ai/${entity}/${project}/weave/agents/conversations/${encodeURIComponent(conversationId)}`;
}

function validateCompletionResponse(value) {
  const assistantContent =
    value?.response?.choices?.[0]?.message?.content;
  if (
    !isNonEmptyString(value?.conversation_id) ||
    value?.weave_call_id != null ||
    value?.span_id != null ||
    value?.trace_id != null ||
    !isNonEmptyString(value?.response?.id) ||
    !isNonEmptyString(assistantContent)
  ) {
    throw new Error('Invalid completion response');
  }
  return value;
}

function findRuntimeSpans(spans, completion, config) {
  const unexpectedIngress = spans.some(
    span =>
      span.conversation_id === completion.conversation_id &&
      span.operation_name === 'chat' &&
      (span.parent_span_id == null || span.parent_span_id === '') &&
      span.response_id === completion.response.id,
  );
  if (unexpectedIngress) {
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
      isNonEmptyString(span.trace_id),
  );

  for (const turn of turns) {
    const isTurnChild = span =>
      span.conversation_id === completion.conversation_id &&
      span.parent_span_id === turn.span_id &&
      span.trace_id === turn.trace_id &&
      span.status_code !== 'ERROR' &&
      isNonEmptyString(span.span_id) &&
      span.span_id !== turn.span_id;
    const isExpectedLlm = span =>
      span.operation_name === 'chat' &&
      span.provider_name === 'wandb-inference' &&
      span.request_model === config.inferenceModel;

    const planningLlm = spans.find(
      span =>
        isTurnChild(span) &&
        isExpectedLlm(span) &&
        span.response_id !== completion.response.id,
    );
    const localTool = spans.find(
      span =>
        isTurnChild(span) &&
        span.operation_name === 'execute_tool' &&
        span.tool_name === 'lookup_local_options',
    );
    const researcher = spans.find(
      span =>
        isTurnChild(span) &&
        span.operation_name === 'invoke_agent' &&
        span.agent_name === 'researcher',
    );
    const finalLlm = spans.find(
      span =>
        isTurnChild(span) &&
        isExpectedLlm(span) &&
        span.response_id === completion.response.id,
    );
    const finalContextTool = spans.find(
      span =>
        isTurnChild(span) &&
        span.operation_name === 'execute_tool' &&
        span.tool_name === 'assemble_final_context' &&
        hasExpectedFinalContext(span.tool_call_result),
    );
    if (
      planningLlm === undefined ||
      localTool === undefined ||
      researcher === undefined ||
      finalContextTool === undefined ||
      finalLlm === undefined
    ) {
      continue;
    }

    const isResearcherChild = span =>
      span.conversation_id === completion.conversation_id &&
      span.parent_span_id === researcher.span_id &&
      span.trace_id === turn.trace_id &&
      span.status_code !== 'ERROR' &&
      isNonEmptyString(span.span_id) &&
      span.span_id !== researcher.span_id;
    const researchTool = spans.find(
      span =>
        isResearcherChild(span) &&
        span.operation_name === 'execute_tool' &&
        span.tool_name === 'search_neighborhood_notes',
    );
    const researchLlm = spans.find(
      span => isResearcherChild(span) && isExpectedLlm(span),
    );
    const researchContextTool = spans.find(
      span =>
        isResearcherChild(span) &&
        span.operation_name === 'execute_tool' &&
        span.tool_name === 'assemble_research_context' &&
        hasExpectedResearchContext(span.tool_call_result),
    );
    const matched = [
      turn,
      planningLlm,
      localTool,
      researcher,
      researchTool,
      researchContextTool,
      researchLlm,
      finalContextTool,
      finalLlm,
    ];
    if (
      researchTool !== undefined &&
      researchContextTool !== undefined &&
      researchLlm !== undefined &&
      new Set(matched.map(span => span.span_id)).size === matched.length
    ) {
      return {
        turn,
        planningLlm,
        localTool,
        researcher,
        researchTool,
        researchContextTool,
        researchLlm,
        finalContextTool,
        finalLlm,
      };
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

async function createCompletion({
  config,
  fetchImpl,
  timeoutMs,
}) {
  const abortController = new AbortController();
  let timeoutHandle;
  const timeout = new Promise((_, reject) => {
    timeoutHandle = setTimeout(() => {
      abortController.abort();
      reject(new CompletionTimeoutError());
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
                    'Plan a relaxed Saturday afternoon in Seattle for two friends. Include coffee, an indoor backup, dinner, and simple transit.',
                },
              ],
            },
            track_llm_call: true,
            source: 'custom-runtime-sample-e2e',
          }),
          signal: abortController.signal,
        }),
        timeout,
      ]);
    } catch {
      throw new Error('Completion request failed');
    }
    if (!response.ok) {
      throw new Error('Completion request failed');
    }

    let body;
    try {
      body = await Promise.race([response.json(), timeout]);
    } catch (error) {
      if (error instanceof CompletionTimeoutError) {
        throw new Error('Completion request failed');
      }
      throw new Error('Invalid completion response');
    }
    return validateCompletionResponse(body);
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
  completionTimeoutMs = COMPLETION_TIMEOUT_MS,
}) {
  const completion = await createCompletion({
    config,
    fetchImpl,
    timeoutMs: completionTimeoutMs,
  });
  const conversationId = completion.conversation_id;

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
      return findRuntimeSpans(response?.data?.spans ?? [], completion, config);
    },
    {intervalMs: POLL_INTERVAL_MS, timeoutMs: POLL_TIMEOUT_MS},
  );

  const result = {
    conversationUrl: conversationUrl(config.wandbProject, conversationId),
    runtimeTurnSpanId: matched.turn.span_id,
    planningLlmSpanId: matched.planningLlm.span_id,
    localToolSpanId: matched.localTool.span_id,
    researcherSpanId: matched.researcher.span_id,
    researchToolSpanId: matched.researchTool.span_id,
    researchContextToolSpanId: matched.researchContextTool.span_id,
    researchLlmSpanId: matched.researchLlm.span_id,
    finalContextToolSpanId: matched.finalContextTool.span_id,
    finalLlmSpanId: matched.finalLlm.span_id,
  };
  log(`Conversation verified: ${result.conversationUrl}`);
  log(`Runtime turn span: ${result.runtimeTurnSpanId}`);
  log(`Planning LLM span: ${result.planningLlmSpanId}`);
  log(`Local tool span: ${result.localToolSpanId}`);
  log(`Researcher span: ${result.researcherSpanId}`);
  log(`Research tool span: ${result.researchToolSpanId}`);
  log(`Research context tool span: ${result.researchContextToolSpanId}`);
  log(`Research LLM span: ${result.researchLlmSpanId}`);
  log(`Final context tool span: ${result.finalContextToolSpanId}`);
  log(`Final LLM span: ${result.finalLlmSpanId}`);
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

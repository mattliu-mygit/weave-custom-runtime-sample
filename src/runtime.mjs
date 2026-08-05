import {createTripPlanner} from './trip-planner.mjs';

export const INFERENCE_TIMEOUT_MS = 60_000;

const FORWARDED_REQUEST_FIELDS = [
  'temperature',
  'top_p',
  'max_tokens',
  'stop',
  'n',
  'presence_penalty',
  'frequency_penalty',
  'response_format',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'stream_options',
];

export class DownstreamError extends Error {
  constructor() {
    super('Downstream inference failed');
    this.name = 'DownstreamError';
  }
}

class StreamCancelled extends Error {}

export function createWeaveTelemetry(weaveModule) {
  return {
    runIsolated(fn) {
      return weaveModule.runIsolated(fn);
    },
    startConversation(options) {
      return weaveModule.startConversation(options);
    },
    flush() {
      return weaveModule.flushOTel();
    },
  };
}

export function createRuntime({config, telemetry, fetchImpl = globalThis.fetch}) {
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('fetchImpl must be a function');
  }

  const tripPlanner =
    config.demoMode === 'trip-planner'
      ? createTripPlanner({
          config,
          telemetry,
          completeInference: async ({messages, signal}) => {
            const response = await fetchDownstream({
              config,
              fetchImpl,
              request: {model: config.runtimeId, messages, max_tokens: 512},
              signal,
              stream: false,
            });
            return parseJsonResponse(response);
          },
        })
      : null;

  return {
    async complete(request, {conversationId, signal} = {}) {
      if (tripPlanner !== null) {
        return tripPlanner.complete(request, {conversationId, signal});
      }
      return telemetry.runIsolated(async () => {
        const scope = createTelemetryScope(telemetry);
        let failure;

        try {
          startTelemetry(scope, config, request, conversationId);
          const response = await fetchDownstream({
            config,
            fetchImpl,
            request,
            signal,
            stream: false,
          });
          const result = await parseJsonResponse(response);
          recordResult(scope, scope.inputMessages, result);
          return {...result, model: config.runtimeId};
        } catch (error) {
          failure = toDownstreamError(error);
          throw failure;
        } finally {
          await finishTelemetry(scope, failure);
        }
      });
    },

    async *stream(request, {conversationId, signal} = {}) {
      if (tripPlanner !== null) {
        yield* tripPlanner.stream(request, {conversationId, signal});
        return;
      }
      const handoff = createStreamHandoff();
      const producer = telemetry.runIsolated(async () => {
        const scope = createTelemetryScope(telemetry);
        const streamed = createStreamRecord(request);
        let failure;
        let chunks;

        try {
          startTelemetry(scope, config, request, conversationId);
          const response = await fetchDownstream({
            config,
            fetchImpl,
            request,
            signal,
            stream: true,
          });
          if (response.body === null || response.body === undefined) {
            throw new DownstreamError();
          }

          chunks = iterateSseJson(response.body);
          while (true) {
            const next = await chunks.next();
            if (next.done) {
              if (!next.value.sawDone && !allChoicesTerminal(streamed)) {
                throw new DownstreamError();
              }
              break;
            }
            const chunk = next.value;
            if (!isObject(chunk)) {
              throw new SyntaxError('Invalid downstream SSE JSON');
            }
            recordStreamChunk(streamed, chunk);
            await handoff.emit({...chunk, model: config.runtimeId});
          }
        } catch (error) {
          if (error instanceof StreamCancelled) {
            await chunks?.return();
            return;
          }
          failure = toDownstreamError(error);
          throw failure;
        } finally {
          if (scope.llm !== null && scope.turn !== null) {
            recordStreamResult(scope, scope.inputMessages, streamed);
          }
          await finishTelemetry(scope, failure);
        }
      });
      producer.then(
        () => handoff.close(),
        error => handoff.fail(error),
      );

      try {
        while (true) {
          const next = await handoff.take();
          if (next.done) {
            return;
          }
          yield next.value;
        }
      } finally {
        handoff.cancel();
        await producer.catch(() => {});
      }
    },
  };
}

function createStreamHandoff() {
  let pending = null;
  let sent = null;
  let waiting = null;
  let closed = false;
  let failed = null;
  let cancelled = false;

  function settle() {
    if (waiting === null) {
      return;
    }
    if (pending !== null) {
      const {resolve} = waiting;
      waiting = null;
      sent = pending;
      pending = null;
      resolve({done: false, value: sent.value});
      return;
    }
    if (failed !== null) {
      const {reject} = waiting;
      waiting = null;
      reject(failed);
      return;
    }
    if (closed || cancelled) {
      const {resolve} = waiting;
      waiting = null;
      resolve({done: true});
    }
  }

  return {
    emit(value) {
      if (cancelled) {
        return Promise.reject(new StreamCancelled());
      }
      return new Promise((resolve, reject) => {
        pending = {value, resolve, reject};
        settle();
      });
    },
    take() {
      if (sent !== null) {
        sent.resolve();
        sent = null;
      }
      return new Promise((resolve, reject) => {
        waiting = {resolve, reject};
        settle();
      });
    },
    close() {
      closed = true;
      settle();
    },
    fail(error) {
      failed = error;
      settle();
    },
    cancel() {
      if (cancelled || failed !== null || closed) {
        return;
      }
      cancelled = true;
      if (pending !== null) {
        pending.reject(new StreamCancelled());
        pending = null;
      }
      if (sent !== null) {
        sent.reject(new StreamCancelled());
        sent = null;
      }
      settle();
    },
  };
}

export async function* iterateSseJson(body) {
  const decoder = new TextDecoder();
  let buffer = '';

  for await (const bytes of readBody(body)) {
    buffer += decoder.decode(bytes, {stream: true});
    let separator;
    while ((separator = buffer.match(/\r?\n\r?\n/)) !== null) {
      const frame = buffer.slice(0, separator.index);
      buffer = buffer.slice(separator.index + separator[0].length);
      const data = readDataFrame(frame);
      if (data === null) {
        continue;
      }
      if (data === '[DONE]') {
        return {sawDone: true};
      }
      yield JSON.parse(data);
    }
  }

  buffer += decoder.decode();
  const data = readDataFrame(buffer);
  if (data === null) {
    return {sawDone: false};
  }
  if (data === '[DONE]') {
    return {sawDone: true};
  }
  yield JSON.parse(data);
  return {sawDone: false};
}

async function* readBody(body) {
  if (body?.[Symbol.asyncIterator]) {
    yield* body;
    return;
  }
  if (typeof body?.getReader !== 'function') {
    throw new TypeError('Invalid downstream response body');
  }

  const reader = body.getReader();
  let completed = false;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) {
        completed = true;
        return;
      }
      yield value;
    }
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}

function readDataFrame(frame) {
  const dataLines = [];
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).replace(/^ /, ''));
    }
  }
  return dataLines.length === 0 ? null : dataLines.join('\n');
}

function createTelemetryScope(telemetry) {
  return {
    telemetry,
    conversation: null,
    turn: null,
    llm: null,
    inputMessages: [],
  };
}

function startTelemetry(scope, config, request, conversationId) {
  const systemInstructions = getSystemInstructions(request.messages);
  const userMessage = getUserMessage(request.messages);
  scope.conversation = scope.telemetry.startConversation({
    conversationId,
    agentName: config.runtimeName,
    model: config.runtimeId,
  });
  scope.turn = scope.conversation.startTurn({
    model: config.runtimeId,
    userMessage,
    systemInstructions,
  });
  scope.llm = scope.turn.startLLM({
    model: config.inferenceModel,
    providerName: 'wandb-inference',
    systemInstructions,
  });
  scope.inputMessages = sanitizeTelemetryMessages(request.messages);
}

async function finishTelemetry(scope, error) {
  const options = error === undefined ? undefined : {error};
  try {
    scope.llm?.end(options);
  } finally {
    try {
      scope.turn?.end(options);
    } finally {
      try {
        scope.conversation?.end(options);
      } finally {
        await scope.telemetry.flush();
      }
    }
  }
}

async function fetchDownstream({config, fetchImpl, request, signal, stream}) {
  let response;
  try {
    response = await fetchImpl(inferenceCompletionsUrl(config.inferenceBaseUrl), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.inferenceApiKey}`,
        'Content-Type': 'application/json',
        'OpenAI-Project': config.inferenceProject,
      },
      body: JSON.stringify(createDownstreamRequest(config, request, stream)),
      signal: createTimeoutSignal(signal),
    });
  } catch {
    throw new DownstreamError();
  }

  if (!response?.ok) {
    throw new DownstreamError();
  }
  return response;
}

function inferenceCompletionsUrl(inferenceBaseUrl) {
  const url = new URL(inferenceBaseUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/chat/completions`;
  url.hash = '';
  return url.toString();
}

function createTimeoutSignal(signal) {
  const timeout = AbortSignal.timeout(INFERENCE_TIMEOUT_MS);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

function createDownstreamRequest(config, request, stream) {
  const downstreamRequest = {
    model: config.inferenceModel,
    messages: request.messages,
  };
  for (const field of FORWARDED_REQUEST_FIELDS) {
    if (Object.hasOwn(request, field)) {
      downstreamRequest[field] = request[field];
    }
  }
  downstreamRequest.stream = stream;
  return downstreamRequest;
}

async function parseJsonResponse(response) {
  let result;
  try {
    result = await response.json();
  } catch {
    throw new DownstreamError();
  }
  if (!isObject(result)) {
    throw new DownstreamError();
  }
  return result;
}

function recordResult(scope, inputMessages, result) {
  const outputMessages = getAssistantMessages(result.choices);
  const record = {
    inputMessages,
    outputMessages,
    usage: toUsage(result.usage),
  };
  if (typeof result.id === 'string') {
    record.responseId = result.id;
  }
  if (typeof result.model === 'string') {
    record.responseModel = result.model;
  }
  const finishReasons = getFinishReasons(result.choices);
  if (finishReasons.length > 0) {
    record.finishReasons = finishReasons;
  }
  scope.llm.record(record);
  scope.turn.record({messages: inputMessages, outputMessages});
}

function createStreamRecord(request) {
  return {
    contentByChoice: new Map(),
    expectedChoiceCount:
      Number.isSafeInteger(request.n) && request.n > 0 ? request.n : undefined,
    observedChoices: new Set(),
    terminalChoices: new Set(),
    finishReasons: [],
    responseId: undefined,
    responseModel: undefined,
    usage: {},
  };
}

function recordStreamChunk(streamed, chunk) {
  if (typeof chunk.id === 'string') {
    streamed.responseId = chunk.id;
  }
  if (typeof chunk.model === 'string') {
    streamed.responseModel = chunk.model;
  }
  if (isObject(chunk.usage)) {
    streamed.usage = toUsage(chunk.usage);
  }
  if (!Array.isArray(chunk.choices)) {
    return;
  }
  for (const choice of chunk.choices) {
    if (!isObject(choice)) {
      continue;
    }
    const index = Number.isInteger(choice.index) ? choice.index : 0;
    streamed.observedChoices.add(index);
    const delta = isObject(choice.delta) ? choice.delta : {};
    if (
      (delta.role === undefined || delta.role === 'assistant') &&
      typeof delta.content === 'string'
    ) {
      streamed.contentByChoice.set(
        index,
        (streamed.contentByChoice.get(index) ?? '') + delta.content,
      );
    }
    if (typeof choice.finish_reason === 'string') {
      streamed.finishReasons.push(choice.finish_reason);
      streamed.terminalChoices.add(index);
    } else {
      streamed.terminalChoices.delete(index);
    }
  }
}

function allChoicesTerminal(streamed) {
  const expectedChoices = new Set(streamed.observedChoices);
  for (let index = 0; index < streamed.expectedChoiceCount; index += 1) {
    expectedChoices.add(index);
  }
  return (
    expectedChoices.size > 0 &&
    [...expectedChoices].every(index => streamed.terminalChoices.has(index))
  );
}

function recordStreamResult(scope, inputMessages, streamed) {
  const outputMessages = [...streamed.contentByChoice.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, content]) => ({role: 'assistant', content}));
  const record = {
    inputMessages,
    outputMessages,
    usage: streamed.usage,
  };
  if (streamed.responseId !== undefined) {
    record.responseId = streamed.responseId;
  }
  if (streamed.responseModel !== undefined) {
    record.responseModel = streamed.responseModel;
  }
  if (streamed.finishReasons.length > 0) {
    record.finishReasons = streamed.finishReasons;
  }
  scope.llm.record(record);
  scope.turn.record({messages: inputMessages, outputMessages});
}

function sanitizeTelemetryMessages(messages) {
  return messages
    .map(sanitizeTelemetryValue)
    .filter(message => message !== undefined);
}

function sanitizeTelemetryValue(value) {
  if (Array.isArray(value)) {
    return value
      .map(sanitizeTelemetryValue)
      .filter(item => item !== undefined);
  }
  if (!isObject(value)) {
    return value;
  }
  if (value.type === 'reasoning' || value.type === 'thinking') {
    return undefined;
  }

  const sanitized = {};
  for (const [key, item] of Object.entries(value)) {
    if (isReasoningField(key)) {
      continue;
    }
    const sanitizedItem = sanitizeTelemetryValue(item);
    if (sanitizedItem !== undefined) {
      sanitized[key] = sanitizedItem;
    }
  }
  return sanitized;
}

function isReasoningField(key) {
  return /(^|_)(reasoning|think|thinking)(_|$)/i.test(key);
}

function getSystemInstructions(messages) {
  return messages
    .filter(message => message?.role === 'system' && typeof message.content === 'string')
    .map(message => message.content);
}

function getUserMessage(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'user' && typeof message.content === 'string') {
      return message.content;
    }
  }
  return undefined;
}

function getAssistantMessages(choices) {
  if (!Array.isArray(choices)) {
    return [];
  }
  return choices.flatMap(choice => {
    const message = choice?.message;
    return message?.role === 'assistant' && typeof message.content === 'string'
      ? [{role: 'assistant', content: message.content}]
      : [];
  });
}

function getFinishReasons(choices) {
  if (!Array.isArray(choices)) {
    return [];
  }
  return choices.flatMap(choice =>
    typeof choice?.finish_reason === 'string' ? [choice.finish_reason] : [],
  );
}

function toUsage(usage) {
  if (!isObject(usage)) {
    return {};
  }
  const result = {};
  if (typeof usage.prompt_tokens === 'number') {
    result.inputTokens = usage.prompt_tokens;
  }
  if (typeof usage.completion_tokens === 'number') {
    result.outputTokens = usage.completion_tokens;
  }
  return result;
}

function toDownstreamError(error) {
  return error instanceof DownstreamError ? error : new DownstreamError();
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

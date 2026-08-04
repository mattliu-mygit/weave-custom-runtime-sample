import {createHash, timingSafeEqual} from 'node:crypto';
import {once} from 'node:events';
import {createServer as createNodeServer} from 'node:http';
import {pathToFileURL} from 'node:url';

import {loadConfig} from './config.mjs';
import {CONVERSATION_HEADER, resolveConversationContext} from './context.mjs';
import {createRuntime, createWeaveTelemetry} from './runtime.mjs';

const COMPLETIONS_PATH = '/v1/chat/completions';
const HEALTH_PATH = '/health';
const MAX_BODY_BYTES = 1024 * 1024;
const JSON_HEADERS = {'Content-Type': 'application/json; charset=utf-8'};
const COMPLETION_FIELDS = new Set([
  'model',
  'messages',
  'stream',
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
]);

class RequestTooLargeError extends Error {}

class InvalidRequestError extends Error {}

export function createServer({config, runtime}) {
  const server = createNodeServer((request, response) => {
    void handleRequest(request, response, {config, runtime});
  });

  server.headersTimeout = 15_000;
  server.requestTimeout = 65_000;
  server.keepAliveTimeout = 5_000;
  server.on('clientError', (_error, socket) => {
    if (!socket.writable) {
      return;
    }
    const body = JSON.stringify(genericError('Invalid request'));
    socket.end(
      `HTTP/1.1 400 Bad Request\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    );
  });
  return server;
}

async function handleRequest(request, response, {config, runtime}) {
  let pathname;
  try {
    pathname = new URL(request.url ?? '/', 'http://runtime.local').pathname;
  } catch {
    discardRequest(request);
    sendJson(response, 400, genericError('Invalid request'));
    return;
  }
  if (pathname === HEALTH_PATH) {
    if (request.method !== 'GET') {
      discardRequest(request);
      sendJson(response, 405, genericError('Method not allowed'), {Allow: 'GET'});
      return;
    }
    discardRequest(request);
    sendJson(response, 200, {status: 'ok'});
    return;
  }

  if (pathname !== COMPLETIONS_PATH) {
    discardRequest(request);
    sendJson(response, 404, genericError('Not found'));
    return;
  }

  if (request.method !== 'POST') {
    discardRequest(request);
    sendJson(response, 405, genericError('Method not allowed'), {Allow: 'POST'});
    return;
  }

  if (!hasValidRuntimeAuth(request, config.runtimeAuthToken)) {
    discardRequest(request);
    sendJson(response, 401, genericError('Unauthorized', 'authentication_error'));
    return;
  }

  const abortController = new AbortController();
  request.once('aborted', () => abortController.abort());
  response.once('close', () => {
    if (!response.writableEnded) {
      abortController.abort();
    }
  });

  try {
    const context = resolveRequestContext(request);
    const completion = validateCompletionRequest(
      await readJsonBody(request),
      config.runtimeId,
    );
    const options = {conversationId: context.conversationId, signal: abortController.signal};
    if (completion.stream === true) {
      await sendSseCompletion(response, runtime, completion, options, context.encodedConversationId);
      return;
    }
    const result = await runtime.complete(completion, options);
    if (!response.destroyed) {
      sendJson(response, 200, result, {
        'X-Weave-Conversation-Id': context.encodedConversationId,
      });
    }
  } catch (error) {
    if (response.destroyed) {
      return;
    }
    discardRequest(request);
    if (response.headersSent) {
      response.destroy();
      return;
    }
    if (error instanceof RequestTooLargeError) {
      sendJson(response, 413, genericError('Request too large'));
      return;
    }
    if (error instanceof InvalidRequestError) {
      sendJson(response, 400, genericError('Invalid request'));
      return;
    }
    sendJson(response, 502, genericError('Upstream service unavailable', 'api_error'));
  }
}

function hasValidRuntimeAuth(request, expectedToken) {
  let suppliedToken;
  try {
    suppliedToken = readSingleRawHeader(request, 'x-runtime-auth');
  } catch {
    return false;
  }
  if (typeof suppliedToken !== 'string') {
    return false;
  }
  const expectedHash = createHash('sha256').update(expectedToken).digest();
  const suppliedHash = createHash('sha256').update(suppliedToken).digest();
  return timingSafeEqual(expectedHash, suppliedHash);
}

function readSingleRawHeader(request, name) {
  const expectedName = name.toLowerCase();
  const values = [];
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index].toLowerCase() === expectedName) {
      values.push(request.rawHeaders[index + 1]);
    }
  }
  if (values.length === 0) {
    return undefined;
  }
  if (values.length !== 1) {
    throw new InvalidRequestError();
  }
  return values[0];
}

function resolveRequestContext(request) {
  try {
    return resolveConversationContext(readSingleRawHeader(request, CONVERSATION_HEADER));
  } catch {
    throw new InvalidRequestError();
  }
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    function fail(error) {
      if (settled) {
        return;
      }
      settled = true;
      reject(error);
    }

    request.on('aborted', () => fail(new InvalidRequestError()));
    request.on('error', () => fail(new InvalidRequestError()));
    request.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        fail(new RequestTooLargeError());
        return;
      }
      if (!settled) {
        chunks.push(chunk);
      }
    });
    request.on('end', () => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new InvalidRequestError());
      }
    });
  });
}

function validateCompletionRequest(value, runtimeId) {
  if (!isPlainObject(value)) {
    throw new InvalidRequestError();
  }
  for (const field of Object.keys(value)) {
    if (!COMPLETION_FIELDS.has(field)) {
      throw new InvalidRequestError();
    }
  }
  if (value.model !== runtimeId || !Array.isArray(value.messages) || value.messages.length === 0) {
    throw new InvalidRequestError();
  }
  if (!value.messages.every(isValidMessage)) {
    throw new InvalidRequestError();
  }
  if (Object.hasOwn(value, 'stream') && typeof value.stream !== 'boolean') {
    throw new InvalidRequestError();
  }
  if (Object.hasOwn(value, 'temperature') && !isNumberInRange(value.temperature, 0, 2)) {
    throw new InvalidRequestError();
  }
  if (Object.hasOwn(value, 'top_p') && !isNumberInRange(value.top_p, 0, 1)) {
    throw new InvalidRequestError();
  }
  if (Object.hasOwn(value, 'max_tokens') && !isPositiveInteger(value.max_tokens)) {
    throw new InvalidRequestError();
  }
  if (Object.hasOwn(value, 'stop') && !isValidStop(value.stop)) {
    throw new InvalidRequestError();
  }
  if (Object.hasOwn(value, 'n') && !isPositiveInteger(value.n)) {
    throw new InvalidRequestError();
  }
  if (
    (Object.hasOwn(value, 'presence_penalty') &&
      !isNumberInRange(value.presence_penalty, -2, 2)) ||
    (Object.hasOwn(value, 'frequency_penalty') &&
      !isNumberInRange(value.frequency_penalty, -2, 2))
  ) {
    throw new InvalidRequestError();
  }
  if (Object.hasOwn(value, 'response_format') && !isValidResponseFormat(value.response_format)) {
    throw new InvalidRequestError();
  }
  if (Object.hasOwn(value, 'tools') && !isValidTools(value.tools)) {
    throw new InvalidRequestError();
  }
  if (Object.hasOwn(value, 'tool_choice') && !isValidToolChoice(value.tool_choice)) {
    throw new InvalidRequestError();
  }
  if (
    Object.hasOwn(value, 'parallel_tool_calls') &&
    typeof value.parallel_tool_calls !== 'boolean'
  ) {
    throw new InvalidRequestError();
  }
  if (
    Object.hasOwn(value, 'stream_options') &&
    (value.stream !== true || !isValidStreamOptions(value.stream_options))
  ) {
    throw new InvalidRequestError();
  }
  return value;
}

function isValidMessage(message) {
  if (!isPlainObject(message) || typeof message.role !== 'string') {
    return false;
  }
  if (Object.hasOwn(message, 'name') && !isNonEmptyString(message.name)) {
    return false;
  }
  if (['system', 'developer', 'user'].includes(message.role)) {
    return (
      hasOnlyFields(message, ['role', 'content', 'name']) && typeof message.content === 'string'
    );
  }
  if (message.role === 'tool') {
    return (
      hasOnlyFields(message, ['role', 'content', 'tool_call_id']) &&
      typeof message.content === 'string' &&
      isNonEmptyString(message.tool_call_id)
    );
  }
  if (message.role === 'assistant') {
    if (
      !hasOnlyFields(message, [
        'role',
        'content',
        'name',
        'reasoning_content',
        'tool_calls',
      ])
    ) {
      return false;
    }
    if (message.content !== null && typeof message.content !== 'string') {
      return false;
    }
    if (
      Object.hasOwn(message, 'reasoning_content') &&
      typeof message.reasoning_content !== 'string'
    ) {
      return false;
    }
    if (Object.hasOwn(message, 'tool_calls') && !isValidToolCalls(message.tool_calls)) {
      return false;
    }
    return message.content !== null || Object.hasOwn(message, 'tool_calls');
  }
  return false;
}

function isValidToolCalls(toolCalls) {
  return (
    Array.isArray(toolCalls) &&
    toolCalls.length > 0 &&
    toolCalls.every(toolCall =>
      isPlainObject(toolCall) &&
      hasOnlyFields(toolCall, ['id', 'type', 'function']) &&
      isNonEmptyString(toolCall.id) &&
      toolCall.type === 'function' &&
      isPlainObject(toolCall.function) &&
      hasOnlyFields(toolCall.function, ['name', 'arguments']) &&
      isNonEmptyString(toolCall.function.name) &&
      typeof toolCall.function.arguments === 'string',
    )
  );
}

function isValidStop(value) {
  return (
    typeof value === 'string' ||
    (Array.isArray(value) && value.length > 0 && value.length <= 4 && value.every(item => typeof item === 'string'))
  );
}

function isValidResponseFormat(value) {
  return (
    isPlainObject(value) &&
    hasOnlyFields(value, ['type']) &&
    (value.type === 'text' || value.type === 'json_object')
  );
}

function isValidTools(value) {
  return Array.isArray(value) && value.every(isValidTool);
}

function isValidTool(tool) {
  if (!isPlainObject(tool) || !hasOnlyFields(tool, ['type', 'function']) || tool.type !== 'function') {
    return false;
  }
  const definition = tool.function;
  return (
    isPlainObject(definition) &&
    hasOnlyFields(definition, ['name', 'description', 'parameters', 'strict']) &&
    isNonEmptyString(definition.name) &&
    (!Object.hasOwn(definition, 'description') || typeof definition.description === 'string') &&
    (!Object.hasOwn(definition, 'parameters') || isPlainObject(definition.parameters)) &&
    (!Object.hasOwn(definition, 'strict') || typeof definition.strict === 'boolean')
  );
}

function isValidToolChoice(value) {
  if (['none', 'auto', 'required'].includes(value)) {
    return true;
  }
  return (
    isPlainObject(value) &&
    hasOnlyFields(value, ['type', 'function']) &&
    value.type === 'function' &&
    isPlainObject(value.function) &&
    hasOnlyFields(value.function, ['name']) &&
    isNonEmptyString(value.function.name)
  );
}

function isValidStreamOptions(value) {
  return (
    isPlainObject(value) &&
    hasOnlyFields(value, ['include_usage']) &&
    value.include_usage === true
  );
}

async function sendSseCompletion(response, runtime, request, options, encodedConversationId) {
  let iterator;
  let exhausted = false;
  try {
    iterator = runtime.stream(request, options)[Symbol.asyncIterator]();
    let started = false;
    while (true) {
      const next = await iterator.next();
      if (next.done) {
        exhausted = true;
        break;
      }
      if (response.destroyed) {
        break;
      }
      if (!started) {
        response.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'X-Weave-Conversation-Id': encodedConversationId,
        });
        started = true;
      }
      if (!response.write(`data: ${JSON.stringify(next.value)}\n\n`)) {
        await waitForDrain(response);
      }
    }
    if (!response.destroyed) {
      if (!started) {
        response.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'X-Weave-Conversation-Id': encodedConversationId,
        });
      }
      response.end('data: [DONE]\n\n');
    }
  } catch {
    if (!response.destroyed && !response.headersSent) {
      sendJson(response, 502, genericError('Upstream service unavailable', 'api_error'));
      return;
    }
    if (!response.destroyed) {
      response.destroy();
    }
  } finally {
    if (!exhausted) {
      await iterator?.return?.().catch(() => {});
    }
  }
}

function waitForDrain(response) {
  return new Promise(resolve => {
    const finish = () => {
      response.removeListener('drain', finish);
      response.removeListener('close', finish);
      resolve();
    };
    response.once('drain', finish);
    response.once('close', finish);
  });
}

function discardRequest(request) {
  if (!request.readableEnded) {
    request.resume();
  }
}

function sendJson(response, status, body, headers = {}) {
  const serialized = JSON.stringify(body);
  response.writeHead(status, {...JSON_HEADERS, ...headers});
  response.end(serialized);
}

function genericError(message, type = 'invalid_request_error') {
  return {error: {message, type}};
}

function isPositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function isNumberInRange(value, minimum, maximum) {
  return typeof value === 'number' && Number.isFinite(value) && value >= minimum && value <= maximum;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function hasOnlyFields(value, fields) {
  return Object.keys(value).every(field => fields.includes(field));
}

export async function main({env = process.env, weaveModule} = {}) {
  const config = loadConfig(env);
  const weave = weaveModule ?? (await import('weave'));
  await weave.init(config.wandbProject);
  const runtime = createRuntime({config, telemetry: createWeaveTelemetry(weave)});
  const server = createServer({config, runtime});
  server.listen(config.port);
  await once(server, 'listening');
  return server;
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(() => {
    process.exitCode = 1;
  });
}

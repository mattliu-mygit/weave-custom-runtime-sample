const DEFAULT_PORT = 3000;
const DEFAULT_INFERENCE_BASE_URL = 'https://api.inference.wandb.ai/v1';
const DEFAULT_INFERENCE_MODEL = 'openai/gpt-oss-20b';
const DEFAULT_RUNTIME_ID = 'sample-agent';

function requiredString(env, name) {
  const value = env[name];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value.trim();
}

function optionalString(env, name, defaultValue) {
  const value = env[name];
  if (value === undefined) {
    return defaultValue;
  }
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`Invalid environment variable: ${name}`);
  }
  return value.trim();
}

function normalizeUrl(value, name, allowedProtocols, {allowSearchAndHash = true} = {}) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid environment variable: ${name}`);
  }

  if (
    !allowedProtocols.includes(url.protocol) ||
    url.hostname === '' ||
    url.username !== '' ||
    url.password !== '' ||
    (!allowSearchAndHash && (url.search !== '' || url.hash !== ''))
  ) {
    throw new Error(`Invalid environment variable: ${name}`);
  }

  const normalizedPathname = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${normalizedPathname}${url.search}${url.hash}`;
}

function parsePort(env) {
  const value = env.PORT;
  if (value === undefined) {
    return DEFAULT_PORT;
  }
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) {
    throw new Error('Invalid environment variable: PORT');
  }

  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid environment variable: PORT');
  }
  return port;
}

function parseDemoMode(env) {
  const value = env.RUNTIME_DEMO;
  if (value === undefined) {
    return null;
  }
  if (value === 'trip-planner') {
    return value;
  }
  throw new Error('Invalid environment variable: RUNTIME_DEMO');
}

function parseRuntimeName(env) {
  const value = requiredString(env, 'RUNTIME_NAME');
  if (!/^[^\s:]*(?::[^\s:]+)*:?$/.test(value)) {
    throw new Error('Invalid environment variable: RUNTIME_NAME');
  }
  return value;
}

export function loadConfig(env) {
  const suppliedEnv = env && typeof env === 'object' ? env : {};
  const wandbApiKey = requiredString(suppliedEnv, 'WANDB_API_KEY');
  const publicBaseUrl = suppliedEnv.PUBLIC_BASE_URL;

  const config = {
    port: parsePort(suppliedEnv),
    wandbApiKey,
    wandbProject: requiredString(suppliedEnv, 'WANDB_PROJECT'),
    inferenceApiKey:
      suppliedEnv.WANDB_INFERENCE_API_KEY === undefined
        ? wandbApiKey
        : requiredString(suppliedEnv, 'WANDB_INFERENCE_API_KEY'),
    inferenceProject: requiredString(suppliedEnv, 'WANDB_INFERENCE_PROJECT'),
    inferenceBaseUrl: normalizeUrl(
      optionalString(
        suppliedEnv,
        'INFERENCE_BASE_URL',
        DEFAULT_INFERENCE_BASE_URL,
      ),
      'INFERENCE_BASE_URL',
      ['http:', 'https:'],
    ),
    inferenceModel: optionalString(
      suppliedEnv,
      'INFERENCE_MODEL',
      DEFAULT_INFERENCE_MODEL,
    ),
    demoMode: parseDemoMode(suppliedEnv),
    runtimeId: optionalString(suppliedEnv, 'RUNTIME_ID', DEFAULT_RUNTIME_ID),
    runtimeName: parseRuntimeName(suppliedEnv),
    runtimeAuthToken: requiredString(suppliedEnv, 'RUNTIME_AUTH_TOKEN'),
  };

  if (publicBaseUrl !== undefined && publicBaseUrl !== '') {
    if (typeof publicBaseUrl !== 'string') {
      throw new Error('Invalid environment variable: PUBLIC_BASE_URL');
    }
    config.publicBaseUrl = normalizeUrl(
      publicBaseUrl.trim(),
      'PUBLIC_BASE_URL',
      ['https:'],
      {allowSearchAndHash: false},
    );
  }

  return config;
}

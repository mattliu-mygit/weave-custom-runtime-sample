import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

import {loadConfig} from '../src/config.mjs';

function registrationBaseUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Invalid environment variable: PUBLIC_BASE_URL');
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname === '' ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    throw new Error('Invalid environment variable: PUBLIC_BASE_URL');
  }

  url.pathname = `${url.pathname.replace(/\/+$/, '')}/v1`;
  return url.toString();
}

export function runtimeSelector(config) {
  return `custom::${config.runtimeName}::${config.runtimeId}`;
}

export function registrationFromConfig(config) {
  return {
    name: config.runtimeName,
    baseUrl: registrationBaseUrl(config.publicBaseUrl),
    headers: {'X-Runtime-Auth': config.runtimeAuthToken},
    runtimeIds: [{id: config.runtimeId, maxTokens: 4096}],
  };
}

export async function initializeClient(weave, project) {
  return weave.init(project, {printCallLink: false});
}

export async function registerRuntime({config, client, log = console.log}) {
  const registration = registrationFromConfig(config);
  await client.registerCustomRuntime(registration);

  const result = {
    name: config.runtimeName,
    selector: runtimeSelector(config),
    baseUrl: registration.baseUrl,
  };
  log(`Registered runtime: ${result.name}`);
  log(`Selector: ${result.selector}`);
  log(`Base URL: ${result.baseUrl}`);
  return result;
}

export async function main({env = process.env, log = console.log} = {}) {
  const config = loadConfig(env);
  if (config.publicBaseUrl === undefined) {
    throw new Error('Missing required environment variable: PUBLIC_BASE_URL');
  }
  const weave = await import('weave');
  const client = await initializeClient(weave, config.wandbProject);
  return registerRuntime({config, client, log});
}

const isMain =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isMain) {
  main().catch(() => {
    console.error('Runtime registration failed');
    process.exitCode = 1;
  });
}

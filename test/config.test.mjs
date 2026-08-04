import assert from 'node:assert/strict';
import test from 'node:test';

import {loadConfig} from '../src/config.mjs';

const requiredEnv = {
  WANDB_API_KEY: 'weave-api-key',
  WANDB_PROJECT: 'example-entity/example-project',
  WANDB_INFERENCE_PROJECT: 'example-inference-project',
  RUNTIME_AUTH_TOKEN: 'runtime-auth-token',
  RUNTIME_NAME: 'example-runtime',
};

test('requires the public runtime configuration without echoing supplied values', () => {
  const environment = {
    ...requiredEnv,
    WANDB_PROJECT: '',
    RUNTIME_AUTH_TOKEN: 'must-not-appear-in-errors',
  };

  assert.throws(
    () => loadConfig(environment),
    error =>
      error instanceof Error &&
      /WANDB_PROJECT/.test(error.message) &&
      !error.message.includes(environment.RUNTIME_AUTH_TOKEN),
  );
});

test('uses documented defaults and only the supplied environment object', () => {
  const config = loadConfig(requiredEnv);

  assert.deepEqual(config, {
    port: 3000,
    wandbApiKey: 'weave-api-key',
    wandbProject: 'example-entity/example-project',
    inferenceApiKey: 'weave-api-key',
    inferenceProject: 'example-inference-project',
    inferenceBaseUrl: 'https://api.inference.wandb.ai/v1',
    inferenceModel: 'openai/gpt-oss-20b',
    demoMode: null,
    runtimeId: 'sample-agent',
    runtimeName: 'example-runtime',
    runtimeAuthToken: 'runtime-auth-token',
  });
});

test('enables only the explicit trip-planner demo mode', () => {
  assert.equal(
    loadConfig({...requiredEnv, RUNTIME_DEMO: 'trip-planner'}).demoMode,
    'trip-planner',
  );

  for (const demoMode of ['', 'true', 'trip-planner ']) {
    assert.throws(
      () => loadConfig({...requiredEnv, RUNTIME_DEMO: demoMode}),
      error =>
        error instanceof Error &&
        error.message === 'Invalid environment variable: RUNTIME_DEMO',
    );
  }
});

test('rejects runtime names that the registration API cannot address', () => {
  for (const runtimeName of ['Example Runtime', 'runtime\tname', 'runtime\nname']) {
    assert.throws(
      () => loadConfig({...requiredEnv, RUNTIME_NAME: runtimeName}),
      error =>
        error instanceof Error &&
        error.message === 'Invalid environment variable: RUNTIME_NAME',
    );
  }
});

test('accepts a whole-number port and rejects invalid ports', () => {
  assert.equal(loadConfig({...requiredEnv, PORT: '8080'}).port, 8080);

  for (const port of ['0', '65536', '3000.5', 'not-a-port', '']) {
    assert.throws(() => loadConfig({...requiredEnv, PORT: port}), /PORT/);
  }
});

test('uses WANDB_INFERENCE_API_KEY when supplied and falls back to WANDB_API_KEY', () => {
  assert.equal(loadConfig(requiredEnv).inferenceApiKey, requiredEnv.WANDB_API_KEY);
  assert.equal(
    loadConfig({...requiredEnv, WANDB_INFERENCE_API_KEY: 'inference-api-key'})
      .inferenceApiKey,
    'inference-api-key',
  );
});

test('keeps the logical runtime ID separate from the downstream inference model', () => {
  const config = loadConfig({
    ...requiredEnv,
    RUNTIME_ID: 'example-runtime-id',
    INFERENCE_MODEL: 'provider/example-model',
  });

  assert.equal(config.runtimeId, 'example-runtime-id');
  assert.equal(config.inferenceModel, 'provider/example-model');
});

test('normalizes configured base URLs and permits only plain HTTPS public URLs', () => {
  const config = loadConfig({
    ...requiredEnv,
    INFERENCE_BASE_URL: 'http://localhost:8080/v1///',
    PUBLIC_BASE_URL: 'https://runtime.example.test/path///',
  });

  assert.equal(config.inferenceBaseUrl, 'http://localhost:8080/v1');
  assert.equal(config.publicBaseUrl, 'https://runtime.example.test/path');

  for (const publicBaseUrl of [
    'http://runtime.example.test',
    'https://',
    'not a url',
    'https://runtime.example.test?token=secret',
    'https://runtime.example.test#fragment',
  ]) {
    assert.throws(
      () => loadConfig({...requiredEnv, PUBLIC_BASE_URL: publicBaseUrl}),
      /PUBLIC_BASE_URL/,
    );
  }
});

test('normalizes only URL paths and rejects URLs with embedded credentials', () => {
  const config = loadConfig({
    ...requiredEnv,
    INFERENCE_BASE_URL: 'https://inference.example.test/v1///?audience=blue/',
  });

  assert.equal(
    config.inferenceBaseUrl,
    'https://inference.example.test/v1?audience=blue/',
  );

  for (const urlNameAndValue of [
    ['INFERENCE_BASE_URL', 'https://secret@inference.example.test/v1'],
    ['PUBLIC_BASE_URL', 'https://secret@runtime.example.test'],
  ]) {
    const [name, value] = urlNameAndValue;
    assert.throws(() => loadConfig({...requiredEnv, [name]: value}), /environment variable/);
  }
});

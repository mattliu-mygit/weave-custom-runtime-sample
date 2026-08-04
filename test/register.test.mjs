import assert from 'node:assert/strict';
import test from 'node:test';

import {
  initializeClient,
  registerRuntime,
  registrationFromConfig,
} from '../scripts/register.mjs';

const config = {
  wandbApiKey: 'wandb-secret',
  wandbProject: 'example-entity/example-project',
  publicBaseUrl: 'https://runtime.example.test/customer/path',
  runtimeAuthToken: 'runtime-secret',
  runtimeId: 'sample-agent',
  runtimeName: 'Example Runtime',
};

test('builds the complete desired registration with only static runtime auth', () => {
  const registration = registrationFromConfig(config);

  assert.deepEqual(registration, {
    name: 'Example Runtime',
    baseUrl: 'https://runtime.example.test/customer/path/v1',
    headers: {'X-Runtime-Auth': 'runtime-secret'},
    runtimeIds: [{id: 'sample-agent', maxTokens: 4096}],
  });
  assert.equal(
    Object.keys(registration.headers).some(
      name => name.toLowerCase() === 'x-weave-conversation-id',
    ),
    false,
  );
});

test('rejects unsafe public registration URLs even when called without loadConfig', () => {
  for (const publicBaseUrl of [
    undefined,
    'http://runtime.example.test',
    'https://user:secret@runtime.example.test',
    'https://runtime.example.test?destination=elsewhere',
    'https://runtime.example.test#fragment',
  ]) {
    assert.throws(
      () => registrationFromConfig({...config, publicBaseUrl}),
      /PUBLIC_BASE_URL/,
    );
  }
});

test('registers once and prints only non-secret registration details', async () => {
  const calls = [];
  const lines = [];
  const result = await registerRuntime({
    config,
    client: {
      async registerCustomRuntime(registration) {
        calls.push(registration);
        return {data: {name: registration.name}};
      },
    },
    log: line => lines.push(line),
  });

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], registrationFromConfig(config));
  assert.deepEqual(result, {
    name: 'Example Runtime',
    selector: 'custom::Example Runtime::sample-agent',
    baseUrl: 'https://runtime.example.test/customer/path/v1',
  });
  assert.deepEqual(lines, [
    'Registered runtime: Example Runtime',
    'Selector: custom::Example Runtime::sample-agent',
    'Base URL: https://runtime.example.test/customer/path/v1',
  ]);
  assert.doesNotMatch(lines.join('\n'), /wandb-secret|runtime-secret/);
});

test('initializes with SDK call links disabled without replacing the console', async () => {
  const originalLog = console.log;
  const originalError = console.error;
  const client = {registerCustomRuntime: assert.fail};

  const initialized = await initializeClient(
    {
      async init(project, settings) {
        assert.equal(project, config.wandbProject);
        assert.deepEqual(settings, {printCallLink: false});
        assert.equal(console.log, originalLog);
        assert.equal(console.error, originalError);
        return client;
      },
    },
    config.wandbProject,
  );

  assert.equal(initialized, client);
  assert.equal(console.log, originalLog);
  assert.equal(console.error, originalError);
});

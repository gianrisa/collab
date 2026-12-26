import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_CONFIG,
  defaultConfigPath,
  loadConfig,
  modelEnv,
  validateConfig,
} from '../config.js';

function tempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'collab-config-test-'));
}

test('first run creates a default config with claude on, dsh and qwen off', () => {
  const dir = tempDir();
  try {
    const configPath = path.join(dir, 'nested', 'config.json');
    const loaded = loadConfig(configPath);
    assert.equal(loaded.created, true);
    assert.equal(loaded.path, configPath);
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.deepEqual(parsed, DEFAULT_CONFIG);
    assert.equal(loaded.config.turnLimit, 6);
    assert.deepEqual(
      loaded.config.models.map((m) => ({ name: m.name, type: m.type, enabled: m.enabled ?? true })),
      [
        { name: 'claude', type: 'claude-code', enabled: true },
        { name: 'dsh', type: 'dsh', enabled: false },
        { name: 'qwen', type: 'openai', enabled: false },
      ],
    );
    // The default local endpoint (Ollama) needs no API key.
    assert.equal(loaded.config.models[2].apiKeyEnv, undefined);
    // Owner-only config file and directory.
    assert.equal(statSync(configPath).mode & 0o777, 0o600);
    assert.equal(statSync(path.dirname(configPath)).mode & 0o077, 0);

    const again = loadConfig(configPath);
    assert.equal(again.created, false);
    assert.deepEqual(again.config, loaded.config);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('existing config is read and defaults enabled=true, commands and turnLimit', () => {
  const dir = tempDir();
  const configPath = path.join(dir, 'config.json');
  try {
    writeFileSync(
      configPath,
      JSON.stringify({
        models: [
          { name: 'alpha', type: 'claude-code' },
          { name: 'beta', type: 'claude-code', command: '/opt/beta' },
          { name: 'local', type: 'openai', baseUrl: 'http://x/v1', model: 'q', apiKeyEnv: 'KEY' },
        ],
      }),
    );
    const loaded = loadConfig(configPath);
    assert.equal(loaded.created, false);
    assert.equal(loaded.config.turnLimit, 6);
    assert.equal(loaded.config.models[0].enabled, true);
    assert.equal(loaded.config.models[0].command, 'claude');
    assert.equal(loaded.config.models[1].command, '/opt/beta');
    assert.equal(loaded.config.models[2].enabled, true);
    assert.equal(loaded.config.models[2].model, 'q');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('config validation rejects bad names, duplicates, reserved names, types, and incomplete openai entries', () => {
  const bad: unknown[] = [
    null,
    [],
    {},
    { turnLimit: 0, models: [{ name: 'a', type: 'openai', baseUrl: 'u', model: 'm' }] },
    { turnLimit: 1.5, models: [{ name: 'a', type: 'openai', baseUrl: 'u', model: 'm' }] },
    { models: [] },
    { models: [{ name: 'You', type: 'dsh' }] },
    { models: [{ name: 'you', type: 'dsh' }] },
    { models: [{ name: 'all', type: 'dsh' }] },
    { models: [{ name: 'owner', type: 'dsh' }] },
    { models: [{ name: 'ok', type: 'unknown' }] },
    { models: [{ name: 'ok', type: 'dsh' }, { name: 'ok', type: 'dsh' }] },
    { models: [{ name: 'ok', type: 'openai' }] },
    { models: [{ name: 'ok', type: 'openai', baseUrl: 'u' }] },
    { models: [{ name: 'ok', type: 'dsh', command: 5 }] },
    { models: [{ name: 'ok', type: 'dsh', enabled: true }, null] },
  ];
  for (const raw of bad) {
    assert.throws(() => validateConfig(raw), `should reject ${JSON.stringify(raw)}`);
  }
  const good = validateConfig({
    turnLimit: 3,
    models: [
      { name: 'dsh-a', type: 'dsh' },
      { name: 'qwen_1', type: 'openai', baseUrl: 'http://localhost:11434/v1', model: 'qwen' },
    ],
  });
  assert.equal(good.models[0].command, 'dsh');
  assert.equal(good.models[0].enabled, true);
  assert.equal(good.models[1].apiKeyEnv, undefined);
});

test('default config path can be overridden by COLLAB_CONFIG', () => {
  const old = process.env.COLLAB_CONFIG;
  try {
    process.env.COLLAB_CONFIG = '/tmp/some-collab-config.json';
    assert.equal(defaultConfigPath(), '/tmp/some-collab-config.json');
    delete process.env.COLLAB_CONFIG;
    assert.match(defaultConfigPath(), /\.config\/collab\/config\.json$/);
  } finally {
    if (old === undefined) delete process.env.COLLAB_CONFIG;
    else process.env.COLLAB_CONFIG = old;
  }
});

test('API keys come from the configured environment variable', () => {
  const old = process.env.COLLAB_TEST_KEY;
  try {
    process.env.COLLAB_TEST_KEY = 'secret-value';
    assert.equal(
      modelEnv(
        { name: 'q', type: 'openai', baseUrl: 'u', model: 'm', apiKeyEnv: 'COLLAB_TEST_KEY' },
        'x',
      ),
      'secret-value',
    );
    delete process.env.COLLAB_TEST_KEY;
    assert.equal(
      modelEnv(
        { name: 'q', type: 'openai', baseUrl: 'u', model: 'm', apiKeyEnv: 'COLLAB_TEST_KEY' },
        'x',
      ),
      undefined,
    );
  } finally {
    if (old === undefined) delete process.env.COLLAB_TEST_KEY;
    else process.env.COLLAB_TEST_KEY = old;
  }
});

test('unreadable config path reports a JSON error rather than overwriting', () => {
  const dir = tempDir();
  const configPath = path.join(dir, 'config.json');
  try {
    mkdirSync(configPath);
    assert.throws(() => loadConfig(configPath));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('helper config names an enabled model, rejects unknown or dsh, and helper is a reserved model name', () => {
  const ok = validateConfig({
    models: [
      { name: 'claude', type: 'claude-code' },
      { name: 'q', type: 'openai', baseUrl: 'http://x/v1', model: 'm' },
    ],
    helper: 'q',
  });
  assert.equal(ok.helper, 'q');
  const bad: unknown[] = [
    { models: [{ name: 'claude', type: 'claude-code' }], helper: 'nope' },
    { models: [{ name: 'claude', type: 'claude-code' }], helper: 5 },
    { models: [{ name: 'd', type: 'dsh' }, { name: 'claude', type: 'claude-code' }], helper: 'd' },
    { models: [{ name: 'helper', type: 'claude-code' }] },
  ];
  for (const raw of bad) {
    assert.throws(() => validateConfig(raw), `should reject ${JSON.stringify(raw)}`);
  }
});

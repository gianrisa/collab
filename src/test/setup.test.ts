import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateConfig } from '../config.js';
import { findExecutable, formatInitResult, initConfigStore, runDoctor } from '../setup.js';

function tempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'collab-setup-test-'));
}

function makeBin(dir: string, name: string, executable = true): string {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  writeFileSync(file, '#!/bin/sh\nexit 0\n');
  chmodSync(file, executable ? 0o755 : 0o644);
  return file;
}

test('findExecutable resolves PATH entries, absolute paths, and rejects non-executables', () => {
  const dir = tempDir();
  try {
    const bin = path.join(dir, 'bin');
    const tool = makeBin(bin, 'tool');
    const notExec = makeBin(bin, 'not-exec', false);
    const pathEnv = `${path.join(dir, 'empty')}${path.delimiter}${bin}`;
    assert.equal(findExecutable('tool', pathEnv, 'linux'), tool);
    assert.equal(findExecutable('not-exec', pathEnv, 'linux'), null);
    assert.equal(findExecutable('missing', pathEnv, 'linux'), null);
    assert.equal(findExecutable(tool, '', 'linux'), tool);
    assert.equal(findExecutable(notExec, '', 'linux'), null);
    assert.equal(notExec.length > 0, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('initConfigStore detects supported agents and writes an owner-only tailored config', () => {
  const dir = tempDir();
  try {
    const bin = path.join(dir, 'bin');
    makeBin(bin, 'claude');
    makeBin(bin, 'claude-deepseek');
    makeBin(bin, 'dsh');
    makeBin(bin, 'codex'); // planned, not supported yet
    const configPath = path.join(dir, 'nested', 'config.json');

    const result = initConfigStore({ configPath, pathEnv: bin, platform: 'linux' });
    assert.equal(result.wrote, true);
    assert.equal(result.alreadyExists, undefined);
    assert.deepEqual(result.enabledNames, ['claude', 'deepseek']);
    assert.deepEqual(result.disabledNames, ['dsh']);
    assert.equal(existsSync(configPath), true);
    assert.equal(statSync(configPath).mode & 0o777, 0o600);
    assert.equal(statSync(path.dirname(configPath)).mode & 0o077, 0);

    const parsed = validateConfig(JSON.parse(readFileSync(configPath, 'utf8')));
    assert.deepEqual(
      parsed.models.map((m) => ({ name: m.name, type: m.type, enabled: m.enabled, command: m.command })),
      [
        { name: 'claude', type: 'claude-code', enabled: true, command: 'claude' },
        { name: 'deepseek', type: 'claude-code', enabled: true, command: 'claude-deepseek' },
        { name: 'dsh', type: 'dsh', enabled: false, command: 'dsh' },
      ],
    );

    const text = formatInitResult(result).join('\n');
    assert.match(text, /✓ claude — Claude Code/);
    assert.match(text, /✓ claude-deepseek/);
    assert.match(text, /dsh has no approval prompts/);
    assert.match(text, /codex — Codex CLI \(installed, connector not supported yet\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('initConfigStore includes a disabled Ollama example when ollama is installed', () => {
  const dir = tempDir();
  try {
    const bin = path.join(dir, 'bin');
    makeBin(bin, 'ollama');
    const configPath = path.join(dir, 'config.json');
    const result = initConfigStore({ configPath, pathEnv: bin, platform: 'linux' });
    assert.equal(result.wrote, true);
    assert.deepEqual(result.enabledNames, []);
    assert.deepEqual(result.disabledNames, ['qwen']);
    const parsed = validateConfig(JSON.parse(readFileSync(configPath, 'utf8')));
    assert.deepEqual(parsed.models, [
      {
        name: 'qwen',
        type: 'openai',
        enabled: false,
        baseUrl: 'http://localhost:11434/v1',
        model: 'qwen',
      },
    ]);
    const text = formatInitResult(result).join('\n');
    assert.match(text, /Warning: no model is enabled/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('initConfigStore keeps an existing config unless --force and reports no supported agents', () => {
  const dir = tempDir();
  try {
    const bin = path.join(dir, 'bin');
    makeBin(bin, 'claude');
    const configPath = path.join(dir, 'config.json');
    writeFileSync(configPath, '{"sentinel":true}');

    const kept = initConfigStore({ configPath, pathEnv: bin, platform: 'linux' });
    assert.equal(kept.wrote, false);
    assert.equal(kept.alreadyExists, true);
    assert.equal(readFileSync(configPath, 'utf8'), '{"sentinel":true}');
    assert.match(formatInitResult(kept).join('\n'), /already exists .*--force/);

    const forced = initConfigStore({
      configPath,
      pathEnv: bin,
      platform: 'linux',
      force: true,
    });
    assert.equal(forced.wrote, true);
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.deepEqual(
      parsed.models.map((m: any) => m.name),
      ['claude'],
    );

    const emptyBin = path.join(dir, 'empty-bin');
    mkdirSync(emptyBin, { recursive: true });
    const none = initConfigStore({
      configPath: path.join(dir, 'none.json'),
      pathEnv: emptyBin,
      platform: 'linux',
    });
    assert.equal(none.wrote, false);
    assert.equal(none.alreadyExists, undefined);
    assert.equal(existsSync(path.join(dir, 'none.json')), false);
    assert.match(formatInitResult(none).join('\n'), /No supported agent CLI found in PATH/);

    makeBin(emptyBin, 'codex');
    const plannedOnly = initConfigStore({
      configPath: path.join(dir, 'planned.json'),
      pathEnv: emptyBin,
      platform: 'linux',
    });
    assert.equal(plannedOnly.wrote, false);
    assert.match(
      formatInitResult(plannedOnly).join('\n'),
      /codex — Codex CLI \(installed, connector not supported yet\)/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runDoctor reports a ready config with an available enabled model', () => {
  const dir = tempDir();
  try {
    const bin = path.join(dir, 'bin');
    makeBin(bin, 'claude');
    makeBin(bin, 'codex');
    const configPath = path.join(dir, 'config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        turnLimit: 6,
        models: [
          { name: 'claude', type: 'claude-code', command: 'claude' },
          {
            name: 'qwen',
            type: 'openai',
            enabled: false,
            baseUrl: 'http://localhost:11434/v1',
            model: 'qwen',
          },
        ],
      }),
    );
    const report = runDoctor({
      configPath,
      pathEnv: bin,
      env: { PATH: bin },
      platform: 'linux',
      nodeVersion: '22.5.0',
    });
    assert.equal(report.ok, true);
    const text = report.lines.join('\n');
    assert.match(text, /✓ Node\.js 22\.5\.0/);
    assert.match(text, /✓ Config:/);
    assert.match(text, /✓ claude \(claude-code, on\):/);
    assert.match(text, /✓ qwen \(openai, off\): http:\/\/localhost:11434\/v1 model=qwen \(no API key required\)/);
    assert.match(text, /✓ Ready: 1 enabled model available\./);
    assert.match(text, /! codex — Codex CLI \(installed, connector not supported yet\)/);
    assert.match(text, /Doctor: OK$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runDoctor reports missing config, invalid config, missing commands, API keys and old Node', () => {
  const dir = tempDir();
  try {
    const bin = path.join(dir, 'bin');
    makeBin(bin, 'claude');
    const configPath = path.join(dir, 'config.json');

    const missing = runDoctor({
      configPath,
      pathEnv: bin,
      env: { PATH: bin },
      platform: 'linux',
      nodeVersion: '22.0.0',
    });
    assert.equal(missing.ok, false);
    assert.match(missing.lines.join('\n'), /Config not found/);
    assert.match(missing.lines.join('\n'), /Run `collab init`/);

    writeFileSync(configPath, '{broken');
    const invalid = runDoctor({
      configPath,
      pathEnv: bin,
      env: { PATH: bin },
      platform: 'linux',
      nodeVersion: '22.0.0',
    });
    assert.equal(invalid.ok, false);
    assert.match(invalid.lines.join('\n'), /Config error/);

    writeFileSync(
      configPath,
      JSON.stringify({
        turnLimit: 6,
        models: [
          { name: 'claude', type: 'claude-code', command: 'claude' },
          { name: 'deepseek', type: 'claude-code', command: 'claude-deepseek' },
          {
            name: 'qwen',
            type: 'openai',
            baseUrl: 'http://localhost:11434/v1',
            model: 'qwen',
            apiKeyEnv: 'MISSING_KEY',
          },
        ],
      }),
    );
    const report = runDoctor({
      configPath,
      pathEnv: bin,
      env: { PATH: bin },
      platform: 'linux',
      nodeVersion: '20.0.0',
    });
    assert.equal(report.ok, false);
    const text = report.lines.join('\n');
    assert.match(text, /✗ Node\.js 20\.0\.0 \(need 22\+\)/);
    assert.match(text, /command not found in PATH: claude-deepseek/);
    assert.match(text, /API key MISSING_KEY is not set/);
    assert.match(text, /Doctor: 3 issues to fix/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('initConfigStore creates folders as 700, preserves existing folders, and tightens only its default config folder', () => {
  const dir = tempDir();
  const oldConfigEnv = process.env.COLLAB_CONFIG;
  const oldHome = process.env.HOME;
  try {
    const bin = path.join(dir, 'bin');
    makeBin(bin, 'claude');

    const createdDir = path.join(dir, 'created');
    const created = initConfigStore({
      configPath: path.join(createdDir, 'config.json'),
      pathEnv: bin,
      platform: 'linux',
    });
    assert.equal(created.wrote, true);
    assert.equal(statSync(createdDir).mode & 0o777, 0o700);

    const projectDir = path.join(dir, 'project');
    mkdirSync(projectDir);
    chmodSync(projectDir, 0o755);
    const existingConfig = path.join(projectDir, 'c.json');
    const plain = initConfigStore({ configPath: existingConfig, pathEnv: bin, platform: 'linux' });
    assert.equal(plain.wrote, true);
    assert.equal(statSync(projectDir).mode & 0o777, 0o755);

    chmodSync(projectDir, 0o755);
    const forced = initConfigStore({
      configPath: existingConfig,
      pathEnv: bin,
      platform: 'linux',
      force: true,
    });
    assert.equal(forced.wrote, true);
    assert.equal(statSync(projectDir).mode & 0o777, 0o755, '--force must not change an existing folder');

    // COLLAB_CONFIG can point the default config into an existing folder; that is not collab's own folder.
    const envDir = path.join(dir, 'env-config');
    mkdirSync(envDir);
    chmodSync(envDir, 0o755);
    process.env.COLLAB_CONFIG = path.join(envDir, 'config.json');
    const envConfigured = initConfigStore({ pathEnv: bin, platform: 'linux' });
    assert.equal(envConfigured.wrote, true);
    assert.equal(envConfigured.path, path.join(envDir, 'config.json'));
    assert.equal(statSync(envDir).mode & 0o777, 0o755, 'COLLAB_CONFIG folder keeps its permissions');

    // The real default folder (~/.config/collab) is tightened to 700 even if it existed.
    delete process.env.COLLAB_CONFIG;
    const fakeHome = path.join(dir, 'home');
    const ownDir = path.join(fakeHome, '.config', 'collab');
    mkdirSync(ownDir, { recursive: true });
    chmodSync(ownDir, 0o755);
    process.env.HOME = fakeHome;
    const own = initConfigStore({ pathEnv: bin, platform: 'linux' });
    assert.equal(own.wrote, true);
    assert.equal(own.path, path.join(ownDir, 'config.json'));
    assert.equal(statSync(ownDir).mode & 0o777, 0o700, 'collab default config folder stays private');
  } finally {
    if (oldConfigEnv === undefined) delete process.env.COLLAB_CONFIG;
    else process.env.COLLAB_CONFIG = oldConfigEnv;
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('init --force saves a private backup and never overwrites an earlier backup', () => {
  const dir = tempDir();
  try {
    const bin = path.join(dir, 'bin');
    makeBin(bin, 'claude');
    const configPath = path.join(dir, 'config.json');
    const original = '{"original": true}\n';
    writeFileSync(configPath, original);

    const first = initConfigStore({ configPath, pathEnv: bin, platform: 'linux', force: true });
    assert.equal(first.wrote, true);
    assert.equal(first.backupPath, `${configPath}.bak`);
    assert.equal(readFileSync(first.backupPath!, 'utf8'), original);
    assert.equal(statSync(first.backupPath!).mode & 0o777, 0o600);
    assert.ok(formatInitResult(first).join('\n').includes(first.backupPath!));

    const secondContents = '{"second": true}\n';
    writeFileSync(configPath, secondContents);
    const second = initConfigStore({ configPath, pathEnv: bin, platform: 'linux', force: true });
    assert.equal(second.wrote, true);
    assert.equal(second.backupPath, `${configPath}.bak.1`);
    assert.equal(readFileSync(first.backupPath!, 'utf8'), original, 'first backup was not replaced');
    assert.equal(readFileSync(second.backupPath!, 'utf8'), secondContents);
    assert.equal(statSync(second.backupPath!).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('init --force leaves the config untouched when the backup fails', () => {
  const dir = tempDir();
  try {
    const bin = path.join(dir, 'bin');
    makeBin(bin, 'claude');
    const configPath = path.join(dir, 'config.json');
    writeFileSync(configPath, '{"keep":true}\n');
    chmodSync(configPath, 0o000);
    const result = initConfigStore({ configPath, pathEnv: bin, platform: 'linux', force: true });
    assert.equal(result.wrote, false);
    assert.match(result.error ?? '', /Could not read the existing config|Could not back up/);
    assert.match(formatInitResult(result).join('\n'), /not changed/);
    chmodSync(configPath, 0o600);
    assert.equal(readFileSync(configPath, 'utf8'), '{"keep":true}\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

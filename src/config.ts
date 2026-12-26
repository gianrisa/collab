import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config, ModelConfig, ModelKind } from './types.js';

export const DEFAULT_CONFIG: Config = {
  turnLimit: 6,
  models: [
    { name: 'claude', type: 'claude-code', command: 'claude' },
    { name: 'dsh', type: 'dsh', enabled: false },
    {
      name: 'qwen',
      type: 'openai',
      enabled: false,
      baseUrl: 'http://localhost:11434/v1',
      model: 'qwen',
    },
  ],
};

export function defaultConfigPath(): string {
  return process.env.COLLAB_CONFIG || path.join(os.homedir(), '.config', 'collab', 'config.json');
}

const NAME_RE = /^[a-z][a-z0-9_-]*$/;
const KINDS: ModelKind[] = ['claude-code', 'dsh', 'openai'];

export function validateConfig(raw: unknown): Config {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('config must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  const limit = obj.turnLimit ?? 6;
  if (!Number.isInteger(limit) || (limit as number) < 1) {
    throw new Error('turnLimit must be a positive integer');
  }
  if (!Array.isArray(obj.models) || obj.models.length === 0) {
    throw new Error('models must be a non-empty array');
  }
  let helper: string | undefined;
  if (obj.helper !== undefined) {
    if (typeof obj.helper !== 'string' || !obj.helper) {
      throw new Error('helper must be a model name');
    }
    helper = obj.helper;
  }
  const seen = new Set<string>();
  const models: ModelConfig[] = obj.models.map((item, i) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`models[${i}] must be an object`);
    }
    const m = item as Record<string, unknown>;
    if (typeof m.name !== 'string' || !NAME_RE.test(m.name)) {
      throw new Error(`models[${i}].name must be lowercase (letters, digits, _ or -)`);
    }
    if (m.name === 'you' || m.name === 'all' || m.name === 'owner' || m.name === 'helper') {
      throw new Error(`model name "${m.name}" is reserved`);
    }
    if (seen.has(m.name)) throw new Error(`duplicate model name "${m.name}"`);
    seen.add(m.name);
    if (typeof m.type !== 'string' || !KINDS.includes(m.type as ModelKind)) {
      throw new Error(`models[${i}].type must be one of ${KINDS.join(', ')}`);
    }
    const out: ModelConfig = {
      name: m.name,
      type: m.type as ModelKind,
      enabled: m.enabled === undefined ? true : Boolean(m.enabled),
    };
    if (m.command !== undefined) {
      if (typeof m.command !== 'string' || !m.command) throw new Error(`models[${i}].command must be a string`);
      out.command = m.command;
    }
    if (m.baseUrl !== undefined) {
      if (typeof m.baseUrl !== 'string') throw new Error(`models[${i}].baseUrl must be a string`);
      out.baseUrl = m.baseUrl;
    }
    if (m.model !== undefined) {
      if (typeof m.model !== 'string') throw new Error(`models[${i}].model must be a string`);
      out.model = m.model;
    }
    if (m.apiKeyEnv !== undefined) {
      if (typeof m.apiKeyEnv !== 'string') throw new Error(`models[${i}].apiKeyEnv must be a string`);
      out.apiKeyEnv = m.apiKeyEnv;
    }
    if (out.type === 'claude-code' && !out.command) out.command = 'claude';
    if (out.type === 'dsh' && !out.command) out.command = 'dsh';
    if (out.type === 'openai') {
      if (!out.baseUrl) throw new Error(`models[${i}] (openai) needs baseUrl`);
      if (!out.model) throw new Error(`models[${i}] (openai) needs model`);
    }
    return out;
  });
  if (helper !== undefined) {
    const chosen = models.find((m) => m.name === helper);
    if (!chosen) throw new Error(`helper "${helper}" is not a model name`);
    if (chosen.type === 'dsh') {
      throw new Error(`helper "${helper}" cannot be a dsh model (it does not reliably ask for approval)`);
    }
  }
  const out: Config = { turnLimit: limit as number, models };
  if (helper !== undefined) out.helper = helper;
  return out;
}

export interface LoadedConfig {
  config: Config;
  path: string;
  created: boolean;
}

export function loadConfig(configPath = defaultConfigPath()): LoadedConfig {
  let created = false;
  if (!existsSync(configPath)) {
    mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
    writeFileSync(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n', { mode: 0o600 });
    created = true;
  }
  const text = readFileSync(configPath, 'utf8');
  const raw = JSON.parse(text) as unknown;
  return { config: validateConfig(raw), path: configPath, created };
}

export function modelEnv(model: ModelConfig, name: string): string | undefined {
  if (model.type !== 'openai' || !model.apiKeyEnv) return undefined;
  return process.env[model.apiKeyEnv];
}

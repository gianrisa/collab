import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultConfigPath, validateConfig } from './config.js';
import type { Config, ModelConfig, ModelKind } from './types.js';

export interface AgentCandidate {
  name: string;
  type: ModelKind;
  command: string;
  label: string;
  defaultEnabled: boolean;
  note?: string;
  baseUrl?: string;
  model?: string;
}

/** Supported connector kinds we can detect and write into a config. */
export const SUPPORTED_AGENTS: AgentCandidate[] = [
  {
    name: 'claude',
    type: 'claude-code',
    command: 'claude',
    label: 'Claude Code',
    defaultEnabled: true,
  },
  {
    name: 'deepseek',
    type: 'claude-code',
    command: 'claude-deepseek',
    label: 'DeepSeek via Claude Code (claude-deepseek)',
    defaultEnabled: true,
  },
  {
    name: 'dsh',
    type: 'dsh',
    command: 'dsh',
    label: 'dsh (DeepSeek SDK)',
    defaultEnabled: false,
    note: 'runs commands without approval prompts',
  },
  {
    name: 'qwen',
    type: 'openai',
    command: 'ollama',
    label: 'Qwen via Ollama (OpenAI-compatible)',
    defaultEnabled: false,
    note: 'needs Ollama running with a pulled model (default: qwen)',
    baseUrl: 'http://localhost:11434/v1',
    model: 'qwen',
  },
];

/** Agent CLIs users commonly have, but collab has no connector for yet. */
export const PLANNED_AGENTS: { command: string; label: string }[] = [
  { command: 'codex', label: 'Codex CLI' },
  { command: 'gemini', label: 'Gemini CLI' },
  { command: 'opencode', label: 'OpenCode' },
  { command: 'aider', label: 'Aider' },
];

export interface DetectedAgent extends AgentCandidate {
  found: boolean;
  resolvedPath: string | null;
}

export interface DetectedPlanned {
  command: string;
  label: string;
  resolvedPath: string | null;
}

function isExecutableFile(file: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve a command against PATH (or as a path) without spawning a shell. */
export function findExecutable(
  command: string,
  pathEnv: string | undefined = process.env.PATH,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!command) return null;
  if (path.isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    return isExecutableFile(command, platform) ? command : null;
  }
  const dirs = (pathEnv ?? '').split(path.delimiter).filter(Boolean);
  const extensions =
    platform === 'win32'
      ? ['', ...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)]
      : [''];
  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, command + ext);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

export function detectAgents(
  pathEnv: string | undefined = process.env.PATH,
  platform: NodeJS.Platform = process.platform,
): DetectedAgent[] {
  return SUPPORTED_AGENTS.map((agent) => {
    const resolvedPath = findExecutable(agent.command, pathEnv, platform);
    return { ...agent, found: resolvedPath !== null, resolvedPath };
  });
}

export function detectPlanned(
  pathEnv: string | undefined = process.env.PATH,
  platform: NodeJS.Platform = process.platform,
): DetectedPlanned[] {
  return PLANNED_AGENTS.map((agent) => ({
    ...agent,
    resolvedPath: findExecutable(agent.command, pathEnv, platform),
  }));
}

export function buildInitConfig(
  pathEnv: string | undefined = process.env.PATH,
  platform: NodeJS.Platform = process.platform,
): { config: Config; detected: DetectedAgent[]; planned: DetectedPlanned[] } | null {
  const detected = detectAgents(pathEnv, platform);
  const found = detected.filter((agent) => agent.found);
  if (found.length === 0) return null;
  const models: ModelConfig[] = found.map((agent) => {
    if (agent.type === 'openai') {
      return {
        name: agent.name,
        type: 'openai',
        enabled: agent.defaultEnabled,
        baseUrl: agent.baseUrl,
        model: agent.model,
      };
    }
    return {
      name: agent.name,
      type: agent.type,
      command: agent.command,
      enabled: agent.defaultEnabled,
    };
  });
  const config = validateConfig({ turnLimit: 6, models });
  return { config, detected, planned: detectPlanned(pathEnv, platform) };
}

export interface InitOptions {
  configPath?: string;
  pathEnv?: string;
  platform?: NodeJS.Platform;
  force?: boolean;
}

export interface InitResult {
  path: string;
  wrote: boolean;
  alreadyExists?: boolean;
  config?: Config;
  detected: DetectedAgent[];
  planned: DetectedPlanned[];
  enabledNames: string[];
  disabledNames: string[];
  /** Where the replaced config was saved with --force. */
  backupPath?: string;
  /** Set when init refused to write; the existing config was left untouched. */
  error?: string;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Copy the old config bytes to a new private file, never replacing an existing backup. */
function saveConfigBackup(configPath: string, contents: Buffer): string {
  for (let i = 0; i < 1000; i++) {
    const candidate = i === 0 ? `${configPath}.bak` : `${configPath}.bak.${i}`;
    try {
      writeFileSync(candidate, contents, { mode: 0o600, flag: 'wx' });
      try {
        chmodSync(candidate, 0o600);
      } catch {
        /* best effort */
      }
      return candidate;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw err;
    }
  }
  throw new Error('too many existing backup files');
}

export function initConfigStore(options: InitOptions = {}): InitResult {
  const configPath = options.configPath ?? defaultConfigPath();
  const built = buildInitConfig(options.pathEnv, options.platform);
  const detected = built?.detected ?? detectAgents(options.pathEnv, options.platform);
  const planned = built?.planned ?? detectPlanned(options.pathEnv, options.platform);
  if (!built) {
    return {
      path: configPath,
      wrote: false,
      detected,
      planned,
      enabledNames: [],
      disabledNames: [],
    };
  }
  const enabledNames = built.config.models
    .filter((model) => model.enabled !== false)
    .map((model) => model.name);
  const disabledNames = built.config.models
    .filter((model) => model.enabled === false)
    .map((model) => model.name);
  const targetExists = existsSync(configPath);
  if (targetExists && !options.force) {
    return {
      path: configPath,
      wrote: false,
      alreadyExists: true,
      detected,
      planned,
      enabledNames,
      disabledNames,
    };
  }
  let backupPath: string | undefined;
  if (targetExists && options.force) {
    let previous: Buffer;
    try {
      previous = readFileSync(configPath);
    } catch (err) {
      return {
        path: configPath,
        wrote: false,
        error: `Could not read the existing config for backup (${errorText(err)}); it was not changed.`,
        detected,
        planned,
        enabledNames,
        disabledNames,
      };
    }
    try {
      backupPath = saveConfigBackup(configPath, previous);
    } catch (err) {
      return {
        path: configPath,
        wrote: false,
        error: `Could not back up the existing config (${errorText(err)}); it was not changed.`,
        detected,
        planned,
        enabledNames,
        disabledNames,
      };
    }
  }
  const configDir = path.dirname(configPath);
  const dirExisted = existsSync(configDir);
  if (!dirExisted) mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const ownConfigDir =
    path.resolve(configDir) === path.resolve(path.join(os.homedir(), '.config', 'collab'));
  if (!dirExisted || ownConfigDir) {
    try {
      chmodSync(configDir, 0o700);
    } catch {
      /* best effort */
    }
  }
  writeFileSync(configPath, JSON.stringify(built.config, null, 2) + '\n', { mode: 0o600 });
  try {
    chmodSync(configPath, 0o600);
  } catch {
    /* best effort */
  }
  return {
    path: configPath,
    wrote: true,
    config: built.config,
    detected,
    planned,
    enabledNames,
    disabledNames,
    ...(backupPath ? { backupPath } : {}),
  };
}

export function formatInitResult(result: InitResult): string[] {
  const lines: string[] = ['Looked for supported agents in PATH:'];
  for (const agent of result.detected) {
    const found = agent.found ? `✓ ${agent.command}` : `· ${agent.command} (not found)`;
    const note = agent.note ? ` — ${agent.note}` : '';
    lines.push(`  ${found} — ${agent.label}${note}`);
  }
  const plannedFound = result.planned.filter((agent) => agent.resolvedPath);
  for (const agent of plannedFound) {
    lines.push(`  ! ${agent.command} — ${agent.label} (installed, connector not supported yet)`);
  }
  if (result.error) {
    lines.push(`✗ ${result.error}`);
    return lines;
  }
  if (result.alreadyExists) {
    lines.push(`Config already exists at ${result.path}; use \`collab init --force\` to replace it.`);
    return lines;
  }
  if (!result.wrote || !result.config) {
    lines.push('No supported agent CLI found in PATH.');
    lines.push(
      'Install Claude Code (`claude`) or the DeepSeek wrapper (`claude-deepseek`), or write the config by hand.',
    );
    return lines;
  }
  lines.push(`Wrote config to ${result.path}`);
  if (result.backupPath) lines.push(`Saved the previous config to ${result.backupPath}`);
  lines.push(`  enabled: ${result.enabledNames.length > 0 ? result.enabledNames.join(', ') : '(none)'}`);
  if (result.disabledNames.length > 0) {
    const hasDsh = result.config.models.some((model) => model.type === 'dsh' && model.enabled === false);
    const extra = hasDsh ? ' (dsh has no approval prompts; use /on dsh inside collab)' : '';
    lines.push(`  disabled: ${result.disabledNames.join(', ')}${extra}`);
  }
  if (result.enabledNames.length === 0) {
    lines.push('  Warning: no model is enabled; edit the config or use /on <name> inside collab.');
  }
  lines.push('Run `collab` in your project folder; run `collab doctor` to check the setup anytime.');
  return lines;
}

export interface DoctorOptions {
  env?: NodeJS.ProcessEnv;
  pathEnv?: string;
  platform?: NodeJS.Platform;
  configPath?: string;
  nodeVersion?: string;
}

export interface DoctorReport {
  ok: boolean;
  lines: string[];
}

export function runDoctor(options: DoctorOptions = {}): DoctorReport {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const pathEnv = options.pathEnv ?? env.PATH;
  const configPath = options.configPath ?? defaultConfigPath();
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const lines: string[] = ['collab doctor'];
  const issues: string[] = [];

  const major = Number(nodeVersion.split('.')[0]);
  if (Number.isFinite(major) && major >= 22) {
    lines.push(`✓ Node.js ${nodeVersion}`);
  } else {
    lines.push(`✗ Node.js ${nodeVersion} (need 22+)`);
    issues.push('Node.js 22+ required');
  }

  let config: Config | null = null;
  if (!existsSync(configPath)) {
    lines.push(`! Config not found: ${configPath}`);
    lines.push('  Run `collab init` to detect agents and write one, or start `collab` to create defaults.');
    issues.push('config missing');
  } else {
    try {
      config = validateConfig(JSON.parse(readFileSync(configPath, 'utf8')));
      lines.push(`✓ Config: ${configPath}`);
    } catch (err) {
      lines.push(
        `✗ Config error in ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
      issues.push('config invalid');
    }
  }

  if (config) {
    lines.push('Models:');
    let ready = 0;
    for (const model of config.models) {
      const enabled = model.enabled !== false;
      const label = `${model.name} (${model.type}, ${enabled ? 'on' : 'off'})`;
      if (model.type === 'claude-code' || model.type === 'dsh') {
        const command = model.command || (model.type === 'claude-code' ? 'claude' : 'dsh');
        const resolved = findExecutable(command, pathEnv, platform);
        if (resolved) {
          lines.push(`  ✓ ${label}: ${resolved}`);
          if (enabled) ready += 1;
        } else {
          lines.push(`  ! ${label}: command not found in PATH: ${command}`);
          if (enabled) issues.push(`missing executable for enabled model ${model.name}: ${command}`);
        }
        if (model.type === 'dsh' && enabled) {
          lines.push('    ! dsh runs commands without approval prompts');
        }
      } else {
        const keyOk = !model.apiKeyEnv || Boolean(env[model.apiKeyEnv]);
        const keyNote = model.apiKeyEnv
          ? env[model.apiKeyEnv]
            ? `API key ${model.apiKeyEnv} is set`
            : `API key ${model.apiKeyEnv} is not set`
          : 'no API key required';
        lines.push(
          `  ${keyOk ? '✓' : '!'} ${label}: ${model.baseUrl} model=${model.model} (${keyNote})`,
        );
        if (!keyOk && enabled) {
          issues.push(`missing API key ${model.apiKeyEnv} for enabled model ${model.name}`);
        }
        if (enabled && keyOk) ready += 1;
      }
    }
    if (ready === 0) {
      lines.push('! No enabled model is ready. Run `collab init` or fix the issues above.');
      issues.push('no enabled model is ready');
    } else {
      lines.push(`✓ Ready: ${ready} enabled model${ready === 1 ? '' : 's'} available.`);
    }
  }

  lines.push('Installed agents in PATH:');
  for (const agent of detectAgents(pathEnv, platform)) {
    lines.push(
      `  ${agent.found ? '✓' : '·'} ${agent.command} — ${agent.label}${agent.found ? '' : ' (not found)'}`,
    );
  }
  for (const agent of detectPlanned(pathEnv, platform)) {
    if (agent.resolvedPath) {
      lines.push(`  ! ${agent.command} — ${agent.label} (installed, connector not supported yet)`);
    }
  }

  const ok = issues.length === 0;
  lines.push(
    ok
      ? 'Doctor: OK'
      : `Doctor: ${issues.length} issue${issues.length === 1 ? '' : 's'} to fix — ${issues.join('; ')}`,
  );
  return { ok, lines };
}

export function formatDoctorReport(report: DoctorReport): string {
  return report.lines.join('\n');
}

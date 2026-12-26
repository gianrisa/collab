#!/usr/bin/env node
import React from 'react';
import { render } from 'ink';
import path from 'node:path';
import process from 'node:process';
import { loadConfig } from './config.js';
import { DiscussionEngine } from './discussion.js';
import { formatDoctorReport, formatInitResult, initConfigStore, runDoctor } from './setup.js';
import { App } from './ui/App.js';

const VERSION = '0.1.0';

function usage(): string {
  return `collab ${VERSION} — one terminal chat room for the owner and every model

Usage: collab [--help] [--version]
       collab init [--force] [--config <path>]
       collab doctor [--config <path>]

Runs in the current folder; that folder becomes every agent's working folder.
Config: ~/.config/collab/config.json (created with defaults on first run).
State:  ~/.local/state/collab/<session>.jsonl

Keys:
  Enter           send; during a discussion it queues the message
  @name / @all    address specific models or everyone
  y / n + Enter   approve or deny a pending tool request (y or n, then Enter)
  Esc             first cancel a pending request; again interrupts the discussion
  ↑ / ↓, PgUp / PgDn  scroll the chat (or a long approval)
  Ctrl+O          show or hide tool call and approval details
  Ctrl+C twice    quit and stop agents collab started

Commands: /help /models /status /on <name> /off <name> /limit <n> /continue /auto on|edits|off /tell /stop helper /new /quit`;
}

function parseSetupArgs(
  args: string[],
  allowedFlags: string[],
): { flags: Set<string>; configPath?: string; error?: string } {
  const flags = new Set<string>();
  let configPath: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--config') {
      const value = args[i + 1];
      if (!value || value.startsWith('--')) return { flags, error: '--config needs a path' };
      configPath = value;
      i++;
      continue;
    }
    if (!allowedFlags.includes(arg)) return { flags, error: `unknown option: ${arg}` };
    flags.add(arg);
  }
  return { flags, configPath };
}

function runInitCli(args: string[]): number {
  const parsed = parseSetupArgs(args, ['--force']);
  if (parsed.error) {
    console.error(`collab init: ${parsed.error}`);
    console.error('Usage: collab init [--force] [--config <path>]');
    return 2;
  }
  const result = initConfigStore({
    force: parsed.flags.has('--force'),
    ...(parsed.configPath ? { configPath: parsed.configPath } : {}),
  });
  console.log(formatInitResult(result).join('\n'));
  return result.alreadyExists || result.wrote ? 0 : 1;
}

function runDoctorCli(args: string[]): number {
  const parsed = parseSetupArgs(args, []);
  if (parsed.error) {
    console.error(`collab doctor: ${parsed.error}`);
    console.error('Usage: collab doctor [--config <path>]');
    return 2;
  }
  const report = runDoctor(parsed.configPath ? { configPath: parsed.configPath } : {});
  console.log(formatDoctorReport(report));
  return report.ok ? 0 : 1;
}

function restoreTerminal(): void {
  try {
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
      process.stdin.setRawMode(false);
    }
  } catch {
    /* ignore */
  }
  try {
    if (process.stdout.isTTY) process.stdout.write('\x1b[?25h\x1b[?1049l');
  } catch {
    /* ignore */
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('-h') || argv.includes('--help')) {
    console.log(usage());
    return;
  }
  if (argv.includes('-V') || argv.includes('--version')) {
    console.log(VERSION);
    return;
  }
  if (argv[0] === 'doctor') {
    const code = runDoctorCli(argv.slice(1));
    if (code) process.exit(code);
    return;
  }
  const major = Number(process.versions.node.split('.')[0]);
  if (Number.isFinite(major) && major < 22) {
    console.error(`collab requires Node 22 or newer (running ${process.version}).`);
    process.exit(1);
  }
  if (argv[0] === 'init') {
    const code = runInitCli(argv.slice(1));
    if (code) process.exit(code);
    return;
  }

  let loaded;
  try {
    loaded = loadConfig();
  } catch (err) {
    console.error(`collab: config error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  if (loaded.created) {
    console.error(`collab: created default config at ${loaded.path}`);
  }

  let restored = false;
  const restoreOnce = () => {
    if (restored) return;
    restored = true;
    restoreTerminal();
  };
  process.on('exit', restoreOnce);
  process.on('uncaughtException', (err) => {
    restoreOnce();
    console.error(err);
    process.exit(1);
  });
  process.on('unhandledRejection', (err) => {
    restoreOnce();
    console.error(err);
    process.exit(1);
  });

  let quitting = false;
  let engine: DiscussionEngine;
  const quit = () => {
    if (quitting) return;
    quitting = true;
    void engine
      .shutdown()
      .catch(() => undefined)
      .finally(() => {
        restoreOnce();
        process.exit(0);
      });
  };
  process.on('SIGTERM', quit);
  process.on('SIGHUP', quit);
  process.on('SIGINT', quit);

  engine = new DiscussionEngine({
    config: loaded.config,
    cwd: process.cwd(),
    onQuit: quit,
  });

  if (process.stdout.isTTY) {
    process.stdout.write('\x1b[?1049h\x1b[?25l');
  }
  const app = render(<App engine={engine} />, { exitOnCtrlC: false, patchConsole: false });
  app.waitUntilExit().then(
    () => {
      restoreOnce();
      process.exit(0);
    },
    () => {
      restoreOnce();
      process.exit(1);
    },
  );
}

main().catch((err) => {
  restoreTerminal();
  console.error(err);
  process.exit(1);
});

// Keep path imported for future config path display / avoid tree-shake surprises.
void path;

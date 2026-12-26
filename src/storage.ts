import { appendFileSync, chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatEntry } from './types.js';

export function defaultStateDir(): string {
  return process.env.COLLAB_STATE_DIR || path.join(os.homedir(), '.local', 'state', 'collab');
}

export class Storage {
  readonly dir: string;
  readonly file: string;

  constructor(sessionId: string, dir = defaultStateDir()) {
    this.dir = dir;
    this.file = path.join(dir, `${sessionId}.jsonl`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* best effort */
    }
    if (!existsSync(this.file)) {
      writeFileSync(this.file, '', { mode: 0o600 });
    }
    try {
      chmodSync(this.file, 0o600);
    } catch {
      /* best effort */
    }
  }

  append(entry: ChatEntry): void {
    try {
      appendFileSync(this.file, JSON.stringify(entry) + '\n', { mode: 0o600 });
    } catch {
      /* storage failures must not take down the room */
    }
  }
}

export class MemoryStorage {
  readonly entries: ChatEntry[] = [];
  append(entry: ChatEntry): void {
    this.entries.push(entry);
  }
}

export type EntryStore = Pick<Storage, 'append'>;

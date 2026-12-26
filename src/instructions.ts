import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** Longest part of AGENTS.md given to the models, in characters. */
export const INSTRUCTIONS_LIMIT = 16_000;

export interface ProjectInstructions {
  path: string;
  text: string;
  /** Characters left out because the file is longer than the limit. */
  hidden: number;
}

/** Folders to search, nearest first: up to the git root, or only `cwd` outside a repository. */
function searchFolders(cwd: string): string[] {
  const start = path.resolve(cwd);
  const folders: string[] = [];
  for (let dir = start; ; dir = path.dirname(dir)) {
    folders.push(dir);
    if (existsSync(path.join(dir, '.git'))) return folders;
    if (path.dirname(dir) === dir) return [start];
  }
}

/** Read the nearest AGENTS.md. Returns null if there is none; throws if it cannot be read. */
export function loadProjectInstructions(cwd: string): ProjectInstructions | null {
  for (const dir of searchFolders(cwd)) {
    const file = path.join(dir, 'AGENTS.md');
    if (!existsSync(file)) continue;
    let text: string;
    try {
      text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
    } catch (err) {
      throw new Error(`Could not read ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!text) return null;
    const kept = text.slice(0, INSTRUCTIONS_LIMIT);
    return { path: file, text: kept, hidden: text.length - kept.length };
  }
  return null;
}

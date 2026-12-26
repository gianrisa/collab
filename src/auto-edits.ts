import { lstatSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Policy for `/auto edits`: which file edits may be approved without asking.
 * Anything that cannot be proven safe returns false, so the owner is asked.
 * Limit: the path is checked before the agent writes, so a process that swaps
 * in a symlink between the two is not caught.
 */

/** Tool name → the input field that tool really writes to. */
const EDIT_TOOLS: ReadonlyMap<string, string> = new Map([
  ['Edit', 'file_path'],
  ['MultiEdit', 'file_path'],
  ['Write', 'file_path'],
  ['NotebookEdit', 'notebook_path'],
]);

/** Names whose contents git, agents, editors or shells may execute. */
const PROTECTED_NAMES: ReadonlySet<string> = new Set([
  '.git',
  '.github',
  '.claude',
  '.mcp.json',
  '.husky',
  '.vscode',
  '.idea',
  '.envrc',
]);

/** The file a known edit tool will change; undefined for every other tool. */
export function editTargetPath(
  toolName: string,
  input: Record<string, unknown>,
): string | undefined {
  const field = EDIT_TOOLS.get(toolName);
  const value = field ? input[field] : undefined;
  return typeof value === 'string' ? value : undefined;
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Resolve every symlink in the part of the path that exists, then append the
 * part that does not. Throws on a dangling symlink or a file used as a folder.
 */
function resolveTarget(target: string): string {
  const missing: string[] = [];
  let current = target;
  for (;;) {
    let exists = true;
    try {
      lstatSync(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      exists = false;
    }
    if (exists) return path.join(realpathSync(current), ...missing);
    missing.unshift(path.basename(current));
    current = path.dirname(current);
  }
}

export function isSafeProjectEdit(cwd: string, target: string): boolean {
  // Relative paths are ambiguous: the agent's shell may have changed folder.
  if (!path.isAbsolute(target) || target !== target.trim() || target.includes('\0')) return false;
  try {
    const root = realpathSync(cwd);
    const resolved = resolveTarget(path.resolve(target));
    if (!isInside(root, resolved)) return false;
    const names = path.relative(root, resolved).split(path.sep);
    if (names.some((name) => PROTECTED_NAMES.has(name.toLowerCase()))) return false;
    try {
      const stat = lstatSync(resolved);
      // A hard link may share its contents with a file outside the project.
      return stat.isFile() && stat.nlink === 1;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT';
    }
  } catch {
    return false;
  }
}

/** Why `/auto edits` must not run in this folder, or null when it may. */
export function autoEditsBlockedReason(cwd: string, home: string = os.homedir()): string | null {
  try {
    const root = realpathSync(cwd);
    const realHome = realpathSync(home);
    if (root === realHome || isInside(root, realHome)) {
      return 'this folder contains your home folder, where edits can change your shell and login files';
    }
    return null;
  } catch {
    return 'this folder could not be checked';
  }
}

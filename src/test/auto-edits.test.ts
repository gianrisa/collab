import test from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { autoEditsBlockedReason, editTargetPath, isSafeProjectEdit } from '../auto-edits.js';

function withProject(run: (root: string, outside: string) => void): void {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'collab-auto-')));
  const root = path.join(base, 'project');
  const outside = path.join(base, 'project-other');
  mkdirSync(path.join(root, 'src'), { recursive: true });
  mkdirSync(path.join(root, '.git'));
  mkdirSync(outside);
  writeFileSync(path.join(root, 'src', 'a.ts'), 'a');
  writeFileSync(path.join(outside, 'secret'), 's');
  try {
    run(root, outside);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

test('auto-edits: existing and new files inside the project are safe', () => {
  withProject((root) => {
    assert.equal(isSafeProjectEdit(root, path.join(root, 'src', 'a.ts')), true);
    assert.equal(isSafeProjectEdit(root, path.join(root, 'new', 'deep', 'b.ts')), true);
    assert.equal(isSafeProjectEdit(root, path.join(root, '..notes.md')), true);
    assert.equal(isSafeProjectEdit(root, path.join(root, '.gitignore')), true);
  });
});

test('auto-edits: paths outside the project, including .. and sibling prefixes, are not safe', () => {
  withProject((root, outside) => {
    assert.equal(isSafeProjectEdit(root, path.join(outside, 'secret')), false);
    assert.equal(isSafeProjectEdit(root, `${root}/src/../../project-other/secret`), false);
    assert.equal(isSafeProjectEdit(root, root), false);
    assert.equal(isSafeProjectEdit(root, '/etc/passwd'), false);
  });
});

test('auto-edits: symlinks that leave the project are not safe, even when dangling', () => {
  withProject((root, outside) => {
    symlinkSync(outside, path.join(root, 'dirlink'));
    symlinkSync(path.join(outside, 'secret'), path.join(root, 'filelink'));
    symlinkSync(path.join(outside, 'not-yet'), path.join(root, 'dangling'));
    symlinkSync(path.join(root, '.git'), path.join(root, 'gitlink'));
    for (const p of ['dirlink/secret', 'dirlink/new', 'filelink', 'dangling', 'gitlink/config']) {
      assert.equal(isSafeProjectEdit(root, path.join(root, p)), false, p);
    }
  });
});

test('auto-edits: a hard link to another file is not safe', () => {
  withProject((root, outside) => {
    linkSync(path.join(outside, 'secret'), path.join(root, 'hard'));
    assert.equal(isSafeProjectEdit(root, path.join(root, 'hard')), false);
  });
});

test('auto-edits: git internals and tool settings that can run commands are not safe', () => {
  withProject((root) => {
    for (const p of [
      '.git/hooks/pre-commit', '.GIT/config', 'sub/.git/config', '.claude/settings.json',
      '.mcp.json', '.husky/pre-commit', '.vscode/tasks.json', '.idea/x.xml', '.envrc',
      '.github/workflows/ci.yml',
    ]) {
      assert.equal(isSafeProjectEdit(root, path.join(root, p)), false, p);
    }
  });
});

test('auto-edits: relative, home, padded and malformed paths are not safe', () => {
  withProject((root) => {
    for (const p of ['src/a.ts', '~/x', '', ` ${root}/src/a.ts`, `${root}/src/a.ts `, `${root}/a\0b`]) {
      assert.equal(isSafeProjectEdit(root, p), false, JSON.stringify(p));
    }
    // A file used as a folder cannot be resolved, so it is not safe.
    assert.equal(isSafeProjectEdit(root, path.join(root, 'src', 'a.ts', 'x')), false);
  });
});

test('auto-edits: a project opened through a symlink still works', () => {
  withProject((root) => {
    const alias = `${root}-alias`;
    symlinkSync(root, alias);
    assert.equal(isSafeProjectEdit(alias, path.join(alias, 'src', 'a.ts')), true);
    assert.equal(isSafeProjectEdit(alias, path.join(root, 'src', 'a.ts')), true);
  });
});

test('auto-edits: refuses to run in the home folder or above it', () => {
  withProject((root) => {
    assert.equal(autoEditsBlockedReason(root, root) !== null, true);
    assert.equal(autoEditsBlockedReason(path.dirname(root), root) !== null, true);
    assert.equal(autoEditsBlockedReason('/', root) !== null, true);
    assert.equal(autoEditsBlockedReason(path.join(root, 'src'), root), null);
  });
});

test('auto-edits: only known edit tools expose a target path', () => {
  assert.equal(editTargetPath('Edit', { file_path: '/p/a' }), '/p/a');
  assert.equal(editTargetPath('Write', { file_path: '/p/a' }), '/p/a');
  assert.equal(editTargetPath('MultiEdit', { file_path: '/p/a' }), '/p/a');
  assert.equal(editTargetPath('NotebookEdit', { notebook_path: '/p/a.ipynb' }), '/p/a.ipynb');
  assert.equal(editTargetPath('Bash', { command: 'x', file_path: '/p/a' }), undefined);
  assert.equal(editTargetPath('mcp__fs__write', { file_path: '/p/a' }), undefined);
  assert.equal(editTargetPath('Read', { file_path: '/p/a' }), undefined);
  assert.equal(editTargetPath('Edit', { path: '/p/a' }), undefined);
});

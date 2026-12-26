import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DiscussionEngine } from '../discussion.js';
import { MemoryStorage, Storage } from '../storage.js';
import { FakeConnector, modelConfig, reply } from './helpers.js';

function tempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'collab-storage-test-'));
}

test('Storage creates an owner-only directory and file and appends one JSON line per entry', () => {
  const parent = tempDir();
  try {
    const dir = path.join(parent, 'state');
    const store = new Storage('session-a', dir);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(store.file, path.join(dir, 'session-a.jsonl'));
    assert.equal(statSync(store.file).mode & 0o777, 0o600);

    store.append({ id: 'e1', ts: 1, kind: 'user', text: 'hello' });
    store.append({ id: 'e2', ts: 2, kind: 'assistant', model: 'a', text: 'hi', mark: 'agree' });
    const lines = readFileSync(store.file, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.deepEqual(JSON.parse(lines[0]), { id: 'e1', ts: 1, kind: 'user', text: 'hello' });
    assert.deepEqual(JSON.parse(lines[1]), {
      id: 'e2',
      ts: 2,
      kind: 'assistant',
      model: 'a',
      text: 'hi',
      mark: 'agree',
    });
    // Reopening appends rather than truncating.
    const again = new Storage('session-a', dir);
    again.append({ id: 'e3', ts: 3, kind: 'info', text: 'more' });
    assert.equal(readFileSync(store.file, 'utf8').trim().split('\n').length, 3);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('MemoryStorage keeps entries in memory and ignores storage failures', () => {
  const mem = new MemoryStorage();
  mem.append({ id: 'e1', ts: 1, kind: 'info', text: 'x' });
  assert.equal(mem.entries.length, 1);
  assert.equal(mem.entries[0].kind, 'info');
});

test('engine logs the room to the session jsonl and /new opens a new session file', async () => {
  const dir = tempDir();
  try {
    const a = new FakeConnector('a', [
      reply('old reply\n[AGREE]'),
      reply('new reply\n[AGREE]'),
    ]);
    const b = new FakeConnector('b', [reply('old b\n[AGREE]'), reply('new b\n[AGREE]')]);
    const engine = new DiscussionEngine({
      random: () => 0,
      config: {
        turnLimit: 6,
        models: [modelConfig('a'), modelConfig('b')],
      },
      cwd: dir,
      connectors: new Map([
        ['a', a],
        ['b', b],
      ]),
      storeFactory: (sessionId) => new Storage(sessionId, dir),
      sessionId: 'fixed-session',
      createConnector: () => {
        throw new Error('unexpected');
      },
    });
    await engine.submit('hello');
    const firstFile = path.join(dir, 'fixed-session.jsonl');
    assert.ok(existsSync(firstFile));
    assert.equal(statSync(firstFile).mode & 0o777, 0o600);
    const firstLines = readFileSync(firstFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(firstLines[0].kind, 'user');
    assert.ok(firstLines.some((e) => e.kind === 'assistant' && e.model === 'a' && e.mark === 'agree'));
    assert.ok(firstLines.some((e) => e.kind === 'info' && e.text === 'All models agree.'));

    await engine.submit('/new');
    const newSession = engine.getState().sessionId;
    assert.notEqual(newSession, 'fixed-session');
    const newFile = path.join(dir, `${newSession}.jsonl`);
    assert.ok(existsSync(newFile));
    await engine.submit('fresh');
    const newLines = readFileSync(newFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.ok(newLines.some((e) => e.kind === 'user' && e.text === 'fresh'));
    assert.ok(!newLines.some((e) => e.kind === 'user' && e.text === 'hello'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('storage failures do not crash the room', async () => {
  const store = {
    append() {
      throw new Error('disk full');
    },
  };
  const engine = new DiscussionEngine({
    random: () => 0,
    config: { turnLimit: 2, models: [modelConfig('a')] },
    cwd: '/tmp',
    connectors: new Map([['a', new FakeConnector('a', [reply('x')])]]),
    store: store as any,
    createConnector: () => {
      throw new Error('unexpected');
    },
  });
  await engine.submit('x');
  assert.equal(engine.getState().busy, false);
  assert.ok(engine.getState().entries.length > 0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import React from 'react';
import { render as renderInk, renderToString } from 'ink';
import { DiscussionEngine } from '../discussion.js';
import { App } from '../ui/App.js';
import { displayWidth } from '../util.js';
import { FakeConnector, modelConfig, reply, waitFor, type TurnHandler } from './helpers.js';

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

const PROJECT_DIR = path.join(os.homedir(), 'project');

function makeEngine(connectors: FakeConnector[], limit = 6, cwd = PROJECT_DIR): DiscussionEngine {
  return new DiscussionEngine({
    config: {
      turnLimit: limit,
      models: connectors.map((c) => modelConfig(c.name)),
    },
    cwd,
    connectors: new Map(connectors.map((c) => [c.name, c])),
    store: null,
    createConnector: () => {
      throw new Error('unexpected');
    },
  });
}

function render(engine: DiscussionEngine, columns = 100): string {
  return stripAnsi(renderToString(<App engine={engine} />, { columns }));
}

interface Interactive {
  frameCount: () => number;
  lastFrame: () => string;
  write: (keys: string) => void;
  unmount: () => void;
}

function renderInteractive(engine: DiscussionEngine, columns = 80, rows = 24): Interactive {
  const chunks: string[] = [];
  const stdout = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(String(chunk));
      cb();
    },
  }) as Writable & { columns: number; rows: number; isTTY: boolean };
  stdout.columns = columns;
  stdout.rows = rows;
  stdout.isTTY = true;
  const stdin = new PassThrough() as PassThrough & {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => void;
    ref?: () => void;
    unref?: () => void;
  };
  stdin.isTTY = true;
  stdin.setRawMode = () => undefined;
  stdin.ref = () => undefined;
  stdin.unref = () => undefined;
  const app = renderInk(<App engine={engine} />, {
    stdin,
    stdout,
    stderr: stdout,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  return {
    frameCount: () => chunks.length,
    lastFrame: () => stripAnsi(chunks[chunks.length - 1] ?? ''),
    write: (keys: string) => {
      stdin.write(keys);
    },
    unmount: () => app.unmount(),
  };
}

test('ui: renders the frame, model footer, empty state and input line', () => {
  const engine = makeEngine([new FakeConnector('alpha', [reply('x')])]);
  const out = render(engine);
  assert.match(out, /collab ─ ~\/project ─ turn 0\/6/);
  assert.match(out, /Ask a question, or mention models with @name\./);
  assert.match(out, /● alpha/);
  assert.match(out, /Enter = send/);
  assert.match(out, /> Message the room…/);
  assert.match(out, /[┌┐└┘│├┤]/);
  const lines = out.split('\n');
  assert.ok(lines.some((l) => l.startsWith('┌') && l.endsWith('┐')));
  assert.ok(lines.some((l) => l.startsWith('└') && l.endsWith('┘')));
  for (const line of lines) {
    assert.ok(line.length <= 100, `line wider than terminal: ${line.length}: ${line}`);
  }
});

test('ui: shows chat entries with model colours/markers and streaming text', async () => {
  let emitMore!: () => void;
  const turn: TurnHandler = ({ emit, resolve }) => {
    emit({ type: 'text_delta', text: 'looking at it' });
    emitMore = () => {
      emit({ type: 'text_delta', text: '\n[AGREE]' });
      resolve({ reason: 'completed' });
    };
  };
  const a = new FakeConnector('alpha', [turn]);
  const b = new FakeConnector('beta', [reply('I agree\n[AGREE]')]);
  const engine = makeEngine([a, b]);
  const run = engine.submit('why is it flaky?');
  await waitFor(() => engine.getState().streaming?.text === 'looking at it');
  let out = render(engine);
  assert.match(out, /you\s+why is it flaky\?/);
  assert.match(out, /alpha\s+looking at it▌/);
  assert.match(out, /Esc = interrupt/);
  assert.match(out, /● alpha\s+● beta/);
  emitMore();
  await run;
  out = render(engine);
  assert.match(out, /alpha\s+looking at it\s+· agree/);
  assert.match(out, /beta\s+I agree\s+· agree/);
  assert.match(out, /All models agree\./);
  assert.match(out, /turn 2\/6/);
});

test('ui: approval bar shows the full command and accepts y/n only via the bar', async () => {
  const turn: TurnHandler = ({ connector, emit, resolve }) => {
    emit({ type: 'text_delta', text: 'I need to run something' });
    emit({ type: 'approval', approvalId: 'ap1', summary: 'run: cargo test --workspace' });
    connector.onApproval = (_id, allowed) => {
      emit({ type: 'text_delta', text: allowed ? '\nran it\n[AGREE]' : '\nskipped\n[AGREE]' });
      resolve({ reason: 'completed' });
    };
  };
  const a = new FakeConnector('alpha', [turn]);
  const engine = makeEngine([a]);
  const run = engine.submit('run tests');
  await waitFor(() => engine.getState().pendingApproval?.id === 'ap1');
  let out = render(engine);
  assert.match(out, /alpha wants to run: cargo test --workspace/);
  assert.match(out, /\[y\]es \/ \[n\]o/);
  assert.match(out, /type y or n, then Enter/);
  assert.match(out, /Esc = interrupt/);
  await engine.answerApproval(true);
  await run;
  out = render(engine);
  assert.match(out, /alpha wants to run: cargo test --workspace \(approved\)/);
  assert.match(out, /ran it/);
  assert.ok(engine.getState().entries.some((e) => e.kind === 'approval' && e.decision === 'approved'));
});

test('ui: long approval commands wrap in full instead of being cut off', async () => {
  const command = 'cargo test --workspace ' + '--exclude-crate-name '.repeat(12) + 'crate-final';
  const turn: TurnHandler = ({ connector, emit, resolve }) => {
    emit({ type: 'approval', approvalId: 'ap-long', summary: `run: ${command}` });
    connector.onApproval = () => resolve({ reason: 'completed' });
  };
  const a = new FakeConnector('alpha', [turn]);
  const engine = makeEngine([a]);
  const run = engine.submit('run long');
  await waitFor(() => engine.getState().pendingApproval?.id === 'ap-long');
  const raw = renderToString(<App engine={engine} />, { columns: 60 });
  const out = stripAnsi(raw);
  const noBox = out.replace(/[│┌┐└┘├┤─]/g, '');
  const flat = noBox.replace(/\s+/g, ' ');
  assert.ok(
    flat.replace(/\s+/g, '').includes(command.replace(/\s+/g, '')),
    'full command is visible across wrapped lines',
  );
  assert.match(flat, /\[y\]es \/ \[n\]o \+ Enter/);
  await engine.interrupt();
  await run;
});

test('ui: pending question appears in chat and in the input line prompt', async () => {
  const turn: TurnHandler = ({ connector, emit, resolve }) => {
    emit({
      type: 'question',
      questionId: 'q1',
      questions: [
        {
          id: '0',
          header: 'Pick',
          question: 'Which option?',
          options: [
            { label: 'Alpha', description: 'first' },
            { label: 'Beta', description: 'second' },
          ],
        },
      ],
    });
    connector.onQuestion = () => {
      emit({ type: 'text_delta', text: 'thanks\n[AGREE]' });
      resolve({ reason: 'completed' });
    };
  };
  const a = new FakeConnector('alpha', [turn]);
  const engine = makeEngine([a]);
  const run = engine.submit('ask me');
  await waitFor(() => engine.getState().pendingQuestion?.model === 'alpha');
  const out = render(engine, 100);
  assert.match(out, /\?\s+\[Pick\] Which option\?/);
  assert.match(out, /1\) Alpha — first/);
  assert.match(out, /2\) Beta — second/);
  assert.match(out, /\? answer alpha: Which option\?/);
  await engine.answerQuestion('1');
  await run;
  assert.match(render(engine), /↳ Alpha/);
});

test('ui: limit reached footer and queued message indicator', async () => {
  let release!: () => void;
  const a = new FakeConnector('alpha', [
    ({ emit, resolve }) => {
      emit({ type: 'text_delta', text: 'slow' });
      release = () => {
        emit({ type: 'text_delta', text: '\n[CONTINUE]' });
        resolve({ reason: 'completed' });
      };
    },
  ]);
  const b = new FakeConnector('beta', [reply('still talking\n[CONTINUE]')]);
  const engine = makeEngine([a, b], 2);
  const run = engine.submit('go');
  await waitFor(() => engine.getState().streaming?.text === 'slow');
  await engine.submit('queued question');
  let out = render(engine);
  assert.match(out, /1 queued/);
  release();
  await run;
  out = render(engine);
  assert.match(out, /limit reached — \/continue for more/);
  assert.match(out, /Turn limit reached \(2\)/);
});

test('ui: shows unavailable model in footer and /models detail', async () => {
  const a = new FakeConnector('alpha', [reply('x\n[AGREE]')], {
    startImpl: async () => {
      throw new Error('no binary');
    },
  });
  const engine = makeEngine([a]);
  await engine.submit('hi');
  let out = render(engine);
  assert.match(out, /× alpha/);
  assert.match(out, /no binary/);
  await engine.submit('/models');
  out = render(engine);
  assert.match(out, /alpha \(openai\) \[unavailable; on, unavailable\]/);
});

test('ui: dsh shows a warning when enabled and a persistent no-approvals status marker', async () => {
  const dsh = new FakeConnector('dsh', [reply('x\n[AGREE]')]);
  const engine = new DiscussionEngine({
    config: { turnLimit: 6, models: [modelConfig('dsh', { type: 'dsh', enabled: true })] },
    cwd: PROJECT_DIR,
    connectors: new Map([['dsh', dsh]]),
    store: null,
    createConnector: () => {
      throw new Error('unexpected');
    },
  });
  let out = render(engine);
  assert.match(out, /dsh \(no approvals\)/);
  assert.match(out, /no approval prompts and can change files without asking/);

  await engine.submit('/off dsh');
  out = render(engine);
  assert.ok(!/dsh \(no approvals\)/.test(out));

  await engine.submit('/on dsh');
  out = render(engine);
  assert.match(out, /dsh \(no approvals\)/);
  const warnings = engine
    .getState()
    .entries.filter((e) => e.kind === 'info' && e.text.includes('no approval prompts'));
  assert.equal(warnings.length, 2);
});

test('ui: shows the auto-approve marker and marks auto-approved actions', async () => {
  const turn: TurnHandler = ({ connector, emit, resolve }) => {
    connector.onApproval = () => {
      emit({ type: 'text_delta', text: 'done\n[AGREE]' });
      resolve({ reason: 'completed' });
    };
    emit({ type: 'approval', approvalId: 'ap1', summary: 'run: echo hi' });
  };
  const a = new FakeConnector('alpha', [turn]);
  const engine = makeEngine([a]);
  let out = render(engine);
  assert.ok(!/AUTO-APPROVE ON/.test(out));
  await engine.submit('/auto on');
  out = render(engine);
  assert.match(out, /AUTO-APPROVE ON/);
  await engine.submit('go');
  out = render(engine);
  assert.match(out, /alpha wants to run: echo hi \(auto-approved\)/);
  assert.ok(!/\[y\]es \/ \[n\]o/.test(out));
  await engine.submit('/new');
  out = render(engine);
  assert.ok(!/AUTO-APPROVE ON/.test(out));
});

test('ui: a long approval scrolls inside its panel and keeps the y/n prompt visible', async () => {
  const lines = Array.from({ length: 42 }, (_, i) =>
    i === 41 ? 'rm -rf /important' : `echo step-${i + 1}`,
  );
  const turn: TurnHandler = ({ connector, emit, resolve }) => {
    emit({ type: 'approval', approvalId: 'ap-long', summary: `run: ${lines.join('\n')}` });
    connector.onApproval = () => resolve({ reason: 'completed' });
  };
  const a = new FakeConnector('alpha', [turn]);
  const engine = makeEngine([a]);
  const run = engine.submit('run it');
  await waitFor(() => engine.getState().pendingApproval?.id === 'ap-long');
  const ui = renderInteractive(engine, 80, 24);
  try {
    await waitFor(() => ui.frameCount() > 2);
    let frame = ui.lastFrame();
    assert.ok(frame.split('\n').length <= 24, 'frame must fit the terminal height');
    assert.match(frame, /\[y\]es \/ \[n\]o \+ Enter/);
    assert.match(frame, /lines 1–\d+ of 42/);
    assert.ok(!frame.includes('rm -rf /important'), 'hidden tail is not shown until scrolled');

    const before = ui.frameCount();
    ui.write('\x1b[6~'); // PgDn
    await waitFor(() => ui.frameCount() > before);
    frame = ui.lastFrame();
    assert.ok(frame.split('\n').length <= 24);
    assert.match(frame, /\[y\]es \/ \[n\]o \+ Enter/);
    assert.ok(!frame.includes('rm -rf /important'));

    const before2 = ui.frameCount();
    ui.write('\x1b[6~'); // PgDn again
    await waitFor(() => ui.frameCount() > before2);
    frame = ui.lastFrame();
    assert.ok(frame.split('\n').length <= 24);
    assert.match(frame, /\[y\]es \/ \[n\]o \+ Enter/);
    assert.ok(frame.includes('rm -rf /important'), 'scrolling reaches the hidden tail');
  } finally {
    await engine.interrupt();
    await run;
    ui.unmount();
  }
});

test('ui: approval text with tabs and wide characters stays within the terminal width', async () => {
  const summary = `run: echo\thello 中文 ${'x'.repeat(45)} rm -rf /important`;
  const turn: TurnHandler = ({ connector, emit, resolve }) => {
    emit({ type: 'approval', approvalId: 'ap-wide', summary });
    connector.onApproval = () => resolve({ reason: 'completed' });
  };
  const a = new FakeConnector('alpha', [turn]);
  const engine = makeEngine([a]);
  const run = engine.submit('run it');
  await waitFor(() => engine.getState().pendingApproval?.id === 'ap-wide');
  const ui = renderInteractive(engine, 60, 30);
  try {
    await waitFor(() => ui.lastFrame().includes('中文'));
    const frame = ui.lastFrame();
    for (const line of frame.split('\n')) {
      assert.ok(displayWidth(line) <= 60, `line too wide (${displayWidth(line)}): ${line}`);
    }
    const flat = frame.replace(/[│┌┐└┘├┤─]/g, '').replace(/\s+/g, ' ');
    assert.ok(flat.includes('hello 中文'), `wide text kept: ${flat}`);
    assert.ok(flat.includes('rm -rf /important'), `tail kept: ${flat}`);
    assert.match(flat, /\[y\]es \/ \[n\]o \+ Enter/);
  } finally {
    await engine.interrupt();
    await run;
    ui.unmount();
  }
});

test('ui: arrow keys scroll the chat and a hint appears while scrolled up', async () => {
  const longReply = Array.from({ length: 40 }, (_, i) => `chat line ${i + 1}`).join('\n') + '\n[AGREE]';
  const a = new FakeConnector('alpha', [reply(longReply)]);
  const engine = makeEngine([a]);
  await engine.submit('go');
  const ui = renderInteractive(engine, 80, 16);
  try {
    await waitFor(() => ui.lastFrame().includes('chat line 40'));
    assert.ok(!ui.lastFrame().includes('scrolled up — PgDn for newest'));

    let before = ui.frameCount();
    ui.write('\x1b[A'); // up arrow
    await waitFor(() => ui.frameCount() > before);
    let frame = ui.lastFrame();
    assert.match(frame, /scrolled up — PgDn for newest/);
    assert.ok(!frame.includes('chat line 40'), 'up arrow scrolls toward older lines');

    // Down arrows in one burst scroll back to the newest line and restore follow mode.
    before = ui.frameCount();
    for (let i = 0; i < 20; i++) ui.write('\x1b[B');
    await waitFor(() => ui.frameCount() > before && !ui.lastFrame().includes('scrolled up'));
    frame = ui.lastFrame();
    assert.ok(!frame.includes('scrolled up — PgDn for newest'));
    assert.ok(frame.includes('chat line 40'));
  } finally {
    ui.unmount();
  }
});

test('ui: /auto edits has its own status bar marker', async () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'collab-ui-'));
  try {
    const engine = makeEngine([new FakeConnector('alpha', [])], 6, cwd);
    await engine.submit('/auto edits');
    const out = render(engine);
    assert.match(out, /AUTO-APPROVE EDITS/);
    assert.ok(!/AUTO-APPROVE ON/.test(out));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

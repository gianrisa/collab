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
import { displayWidth, summarizeApproval, summarizeTool } from '../util.js';
import { FakeConnector, modelConfig, reply, waitFor, type TurnHandler } from './helpers.js';

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

const PROJECT_DIR = path.join(os.homedir(), 'project');

function makeEngine(
  connectors: FakeConnector[],
  limit = 6,
  cwd = PROJECT_DIR,
  requestDisplayDelayMs?: number,
  helperConnector?: FakeConnector,
): DiscussionEngine {
  return new DiscussionEngine({
    random: () => 0,
    config: {
      turnLimit: limit,
      models: connectors.map((c) => modelConfig(c.name)),
    },
    cwd,
    connectors: new Map(connectors.map((c) => [c.name, c])),
    store: null,
    requestDisplayDelayMs,
    createHelperConnector: helperConnector ? () => helperConnector : undefined,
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
  await waitFor(() => engine.getState().pendingApproval?.summary === 'run: cargo test --workspace');
  let out = render(engine);
  assert.match(out, /alpha wants to run: cargo test --workspace/);
  assert.match(out, /\[y\]es \/ \[n\]o/);
  assert.match(out, /type y or n, then Enter/);
  assert.match(out, /other text continues/);
  assert.match(out, /Esc = interrupt/);
  await engine.answerApproval(true);
  await run;
  out = render(engine);
  assert.match(out, /alpha: 1 command/);
  assert.ok(!/alpha wants to run: cargo test --workspace \(approved\)/.test(out));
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
  await waitFor(() => engine.getState().pendingApproval?.summary === `run: ${command}`);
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
    reply('done\n[CONTINUE]'),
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
  assert.match(out, /Turn limit raised to 3/);
  assert.match(out, /Turn limit reached \(3\)/);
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
    random: () => 0,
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
  assert.match(out, /alpha: 1 command/);
  assert.ok(!/alpha wants to run: echo hi \(auto-approved\)/.test(out));
  assert.ok(!/\[y\]es \/ \[n\]o/.test(out));
  await engine.submit('/new');
  out = render(engine);
  assert.ok(!/AUTO-APPROVE ON/.test(out));
});

test('ui: tool details are hidden by default, grouped per model, and Ctrl+O shows or hides them', async () => {
  const editSummary = 'edit /project/a.ts\n-const answer = 1\n+const answer = 2';
  const turn: TurnHandler = ({ connector, emit, resolve }) => {
    let approved = 0;
    connector.onApproval = () => {
      approved += 1;
      if (approved === 2) {
        emit({ type: 'text_delta', text: 'done\n[AGREE]' });
        resolve({ reason: 'completed' });
      }
    };
    emit({ type: 'tool', summary: 'run: echo hi', toolUseId: 'call-run' });
    emit({
      type: 'approval',
      approvalId: 'ap1',
      summary: 'run: echo hi',
      toolUseId: 'call-run',
    });
    emit({
      type: 'approval',
      approvalId: 'ap2',
      summary: editSummary,
      toolUseId: 'call-edit',
    });
    emit({ type: 'tool', summary: 'edit /project/a.ts', toolUseId: 'call-edit' });
  };
  const a = new FakeConnector('alpha', [turn]);
  const engine = makeEngine([a]);
  await engine.submit('/auto on');
  const run = engine.submit('go');
  await waitFor(() => engine.getState().entries.some((e) => e.kind === 'approval' && e.decision === 'approved') &&
    engine.getState().entries.filter((e) => e.kind === 'approval' && e.decision === 'approved').length === 2);
  await run;
  const ui = renderInteractive(engine, 90, 30);
  try {
    await waitFor(() => ui.lastFrame().includes('done'));
    let frame = ui.lastFrame();
    assert.match(frame, /alpha: 1 command, 1 edit/);
    assert.match(frame, /Ctrl\+O: details/);
    assert.ok(!frame.includes('+const answer = 2'), 'edit preview is hidden by default');
    assert.ok(!frame.includes('alpha wants to'), 'approved requests are folded by default');

    const before = ui.frameCount();
    ui.write('\x0f'); // Ctrl+O
    await waitFor(() => ui.frameCount() > before && ui.lastFrame().includes('+const answer = 2'));
    frame = ui.lastFrame();
    assert.match(frame, /Ctrl\+O: compact/);
    assert.match(frame, /alpha wants to run: echo hi \(auto-approved\)/);
    assert.match(frame, /alpha wants to edit \/project\/a\.ts/);
    assert.match(frame, /⚙ edit \/project\/a\.ts/);

    const before2 = ui.frameCount();
    ui.write('\x0f'); // Ctrl+O again
    await waitFor(() => ui.frameCount() > before2 && !ui.lastFrame().includes('+const answer = 2'));
    frame = ui.lastFrame();
    assert.match(frame, /alpha: 1 command, 1 edit/);
    assert.match(frame, /Ctrl\+O: details/);
  } finally {
    ui.unmount();
  }
});

test('ui: denials and tool errors stay visible when details are hidden', async () => {
  const turn: TurnHandler = ({ connector, emit, resolve }) => {
    emit({ type: 'tool', summary: 'run: rm -rf /tmp/x', toolUseId: 'call-deny' });
    emit({
      type: 'approval',
      approvalId: 'ap-deny',
      summary: 'run: rm -rf /tmp/x',
      toolUseId: 'call-deny',
    });
    connector.onApproval = () => {
      emit({ type: 'tool_error', text: 'permission denied' });
      emit({ type: 'text_delta', text: 'stopped\n[AGREE]' });
      resolve({ reason: 'completed' });
    };
  };
  const a = new FakeConnector('alpha', [turn]);
  const engine = makeEngine([a]);
  const run = engine.submit('go');
  await waitFor(() => engine.getState().pendingApproval?.summary === 'run: rm -rf /tmp/x');
  const pendingOut = render(engine);
  assert.ok(!/alpha: 1 command/.test(pendingOut), 'a pending action is not counted as run');
  await engine.answerApproval(false);
  await run;
  const out = render(engine);
  assert.match(out, /alpha wants to run: rm -rf \/tmp\/x \(denied\)/);
  assert.match(out, /! alpha: permission denied/);
  assert.ok(!/alpha: 1 command/.test(out), 'a denied action is not folded as if it ran');
});

test('ui: folded counts pair a multi-line command with its approval by tool-use id', async () => {
  const input = { command: 'echo one\necho two' };
  const turn: TurnHandler = ({ connector, emit, resolve }) => {
    connector.onApproval = () => {
      emit({ type: 'text_delta', text: 'done\n[AGREE]' });
      resolve({ reason: 'completed' });
    };
    emit({ type: 'tool', summary: summarizeTool('Bash', input), toolUseId: 'call-multi' });
    emit({
      type: 'approval',
      approvalId: 'ap-multi',
      summary: summarizeApproval('Bash', input),
      toolUseId: 'call-multi',
    });
  };
  const a = new FakeConnector('alpha', [turn]);
  const engine = makeEngine([a]);
  await engine.submit('/auto on');
  await engine.submit('go');
  const out = render(engine);
  assert.match(out, /alpha: 1 command/);
  assert.ok(!/2 commands/.test(out));
});

test('ui: a command longer than the tool summary limit counts once', async () => {
  const input = { command: `echo ${'x'.repeat(400)}` };
  const turn: TurnHandler = ({ connector, emit, resolve }) => {
    connector.onApproval = () => {
      emit({ type: 'text_delta', text: 'done\n[AGREE]' });
      resolve({ reason: 'completed' });
    };
    emit({ type: 'tool', summary: summarizeTool('Bash', input), toolUseId: 'call-long' });
    emit({
      type: 'approval',
      approvalId: 'ap-long-cmd',
      summary: summarizeApproval('Bash', input),
      toolUseId: 'call-long',
    });
  };
  const a = new FakeConnector('alpha', [turn]);
  const engine = makeEngine([a]);
  await engine.submit('/auto on');
  await engine.submit('go');
  const out = render(engine);
  assert.match(out, /alpha: 1 command/);
  assert.ok(!/2 commands/.test(out));
});

test('ui: two commands requested together count as two, not four', async () => {
  const first = { command: 'echo a' };
  const second = { command: 'echo b' };
  const turn: TurnHandler = ({ connector, emit, resolve }) => {
    let approved = 0;
    connector.onApproval = () => {
      approved += 1;
      if (approved === 2) {
        emit({ type: 'text_delta', text: 'done\n[AGREE]' });
        resolve({ reason: 'completed' });
      }
    };
    emit({ type: 'tool', summary: summarizeTool('Bash', first), toolUseId: 'call-a' });
    emit({ type: 'tool', summary: summarizeTool('Bash', second), toolUseId: 'call-b' });
    emit({
      type: 'approval',
      approvalId: 'ap-a',
      summary: summarizeApproval('Bash', first),
      toolUseId: 'call-a',
    });
    emit({
      type: 'approval',
      approvalId: 'ap-b',
      summary: summarizeApproval('Bash', second),
      toolUseId: 'call-b',
    });
  };
  const a = new FakeConnector('alpha', [turn]);
  const engine = makeEngine([a]);
  await engine.submit('/auto on');
  await engine.submit('go');
  const out = render(engine);
  assert.match(out, /alpha: 2 commands/);
  assert.ok(!/4 commands/.test(out));
});

test('ui: three commands in a row fold into one line', async () => {
  const turn: TurnHandler = ({ connector, emit, resolve }) => {
    let approved = 0;
    connector.onApproval = () => {
      approved += 1;
      if (approved === 3) {
        emit({ type: 'text_delta', text: 'done\n[AGREE]' });
        resolve({ reason: 'completed' });
      }
    };
    for (let n = 1; n <= 3; n++) {
      const input = { command: `echo step${n}` };
      emit({ type: 'tool', summary: summarizeTool('Bash', input), toolUseId: `call-${n}` });
      emit({
        type: 'approval',
        approvalId: `ap-${n}`,
        summary: summarizeApproval('Bash', input),
        toolUseId: `call-${n}`,
      });
    }
  };
  const a = new FakeConnector('alpha', [turn]);
  const engine = makeEngine([a]);
  await engine.submit('/auto on');
  await engine.submit('go');
  const out = render(engine);
  assert.match(out, /alpha: 3 commands/);
  assert.ok(!out.includes('alpha: 1 command'), 'rows must not split at hidden tool calls');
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
  await waitFor(() => engine.getState().pendingApproval?.summary === `run: ${lines.join('\n')}`);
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
  await waitFor(() => engine.getState().pendingApproval?.summary === summary);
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

test('ui: a y typed for a replaced approval stays in the input and is not used', async () => {
  const turn: TurnHandler = ({ connector, emit, resolve }) => {
    emit({ type: 'approval', approvalId: 'first', summary: 'run: echo first' });
    connector.onApproval = (id, allowed) => {
      if (id === 'first') {
        emit({ type: 'approval', approvalId: 'second', summary: 'run: echo second' });
      } else if (id === 'second') {
        emit({
          type: 'text_delta',
          text: allowed ? '\nsecond approved\n[AGREE]' : '\nsecond denied\n[AGREE]',
        });
        resolve({ reason: 'completed' });
      }
    };
  };
  const a = new FakeConnector('alpha', [turn]);
  const engine = makeEngine([a], 6, PROJECT_DIR, 0);
  const run = engine.submit('go');
  await waitFor(() => engine.getState().pendingApproval?.summary === 'run: echo first');
  const firstId = engine.getState().pendingApproval!.id;
  const ui = renderInteractive(engine, 100, 30);
  try {
    await waitFor(() => ui.lastFrame().includes('wants to run: echo first'));
    ui.write('y');
    await waitFor(() => ui.lastFrame().includes('> y'), 'typed y is shown');

    await engine.answerApproval(false, firstId);
    await waitFor(() => ui.lastFrame().includes('wants to run: echo second'));
    ui.write('\r');
    await waitFor(() => ui.lastFrame().includes('not used'));
    const frame = ui.lastFrame();
    assert.match(frame, /A different request is on screen now/);
    assert.ok(frame.includes('> y'), 'the y stays in the input');
    assert.deepEqual(a.approvals, [{ id: 'first', allowed: false }]);
    assert.equal(engine.getState().pendingApproval?.summary, 'run: echo second');

    // Clearing the input and typing again links to the request now on screen.
    ui.write('\x15'); // Ctrl+U
    await waitFor(() => !ui.lastFrame().includes('> y'));
    ui.write('y');
    await waitFor(() => ui.lastFrame().includes('> y'));
    ui.write('\r');
    await run;
    assert.deepEqual(a.approvals, [
      { id: 'first', allowed: false },
      { id: 'second', allowed: true },
    ]);
    assert.match(ui.lastFrame(), /second approved/);
  } finally {
    ui.unmount();
  }
});

test('ui: a y typed before an approval appears is not used even when Enter follows quickly', async () => {
  let release!: () => void;
  const turn: TurnHandler = ({ connector, emit, resolve }) => {
    emit({ type: 'text_delta', text: 'working' });
    release = () => emit({ type: 'tool', summary: 'run: ls' });
    connector.onApproval = (_id, allowed) => {
      emit({ type: 'text_delta', text: allowed ? '\napproved\n[AGREE]' : '\ndenied\n[AGREE]' });
      resolve({ reason: 'completed' });
    };
  };
  const a = new FakeConnector('alpha', [turn]);
  const engine = makeEngine([a], 6, PROJECT_DIR, 0);
  const run = engine.submit('go');
  await waitFor(() => engine.getState().streaming?.text === 'working');
  const ui = renderInteractive(engine, 100, 30);
  try {
    await waitFor(() => ui.lastFrame().includes('working'));
    ui.write('y');
    await waitFor(() => ui.lastFrame().includes('> y'), 'typed y is shown');
    // The approval arrives after typing started; Enter is sent before waiting for a redraw.
    engine.handleRequestEvent('main', 'alpha', a, {
      type: 'approval',
      approvalId: 'ap1',
      summary: 'run: echo fast',
    });
    ui.write('\r');
    await waitFor(() =>
      engine
        .getState()
        .entries.some((e) => e.kind === 'info' && e.text.includes('appeared after you started typing')),
    );
    let frame = ui.lastFrame();
    assert.match(frame, /appeared after you started typing/);
    assert.ok(frame.includes('> y'), 'the y stays in the input');
    assert.equal(a.approvals.length, 0);
    assert.equal(engine.getState().pendingApproval?.summary, 'run: echo fast');

    ui.write('\x15'); // Ctrl+U
    await waitFor(() => !ui.lastFrame().includes('> y'));
    ui.write('y');
    await waitFor(() => ui.lastFrame().includes('> y'));
    ui.write('\r');
    await run;
    assert.deepEqual(a.approvals, [{ id: 'ap1', allowed: true }]);
    frame = ui.lastFrame();
    assert.match(frame, /approved/);
  } finally {
    ui.unmount();
  }
});

test('ui: an answer typed for a replaced question stays in the input and is not used', async () => {
  const turn: TurnHandler = ({ connector, emit, resolve }) => {
    emit({
      type: 'question',
      questionId: 'q1',
      questions: [{ id: '0', question: 'First?', options: [{ label: 'A' }, { label: 'B' }] }],
    });
    connector.onQuestion = (id) => {
      if (id === 'q1') {
        emit({
          type: 'question',
          questionId: 'q2',
          questions: [{ id: '0', question: 'Second?', options: [{ label: 'C' }, { label: 'D' }] }],
        });
      } else if (id === 'q2') {
        emit({ type: 'text_delta', text: '\nall answered\n[AGREE]' });
        resolve({ reason: 'completed' });
      }
    };
  };
  const a = new FakeConnector('alpha', [turn]);
  const engine = makeEngine([a], 6, PROJECT_DIR, 0);
  const run = engine.submit('go');
  await waitFor(() => engine.getState().pendingQuestion?.questions[0]?.question === 'First?');
  const ui = renderInteractive(engine, 100, 30);
  try {
    await waitFor(() => ui.lastFrame().includes('First?'));
    ui.write('1');
    await waitFor(() => ui.lastFrame().includes('? 1'), 'typed answer is shown');

    await engine.answerQuestion('1');
    await waitFor(() => ui.lastFrame().includes('Second?'));
    ui.write('\r');
    await waitFor(() => ui.lastFrame().includes('not used'));
    const frame = ui.lastFrame();
    assert.match(frame, /A different request is on screen now/);
    assert.ok(frame.includes('? 1'), 'the answer stays in the input');
    assert.equal(a.questions.length, 1);
    assert.equal(engine.getState().pendingQuestion?.questions[0]?.question, 'Second?');

    ui.write('\x15'); // Ctrl+U
    await waitFor(() => !ui.lastFrame().includes('? 1'));
    ui.write('2');
    await waitFor(() => ui.lastFrame().includes('? 2'));
    ui.write('\r');
    await run;
    assert.equal(a.questions.length, 2);
    assert.equal(a.questions[1].answers[0].selected[0], 'D');
    assert.match(ui.lastFrame(), /all answered/);
  } finally {
    ui.unmount();
  }
});

test('ui: helper requests are labelled with their source and cancelled ones stay marked', async () => {
  const a = new FakeConnector('alpha', []);
  const helper = new FakeConnector('helper', []);
  const engine = makeEngine([a]);
  engine.handleRequestEvent('helper', 'helper', helper, {
    type: 'approval',
    approvalId: 'h1',
    summary: 'run: helper command',
  });
  let out = render(engine);
  assert.match(out, /helper wants to run: helper command/);
  await engine.interrupt();
  out = render(engine);
  assert.match(out, /helper wants to run: helper command \(denied\)/);

  engine.handleRequestEvent('helper', 'helper', helper, {
    type: 'question',
    questionId: 'hq',
    questions: [{ id: '0', question: 'Helper question?' }],
  });
  out = render(engine);
  assert.match(out, /Helper question\?/);
  engine.cancelRequestsForSource('helper');
  out = render(engine);
  assert.match(out, /Helper question\? \(cancelled\)/);
});

test('ui: a y typed before an approval has been on screen long enough is not used', async () => {
  const turn: TurnHandler = ({ connector, emit, resolve }) => {
    emit({ type: 'approval', approvalId: 'first', summary: 'run: echo first' });
    connector.onApproval = (id, allowed) => {
      if (id === 'first') {
        emit({ type: 'approval', approvalId: 'second', summary: 'run: echo slow' });
      } else {
        emit({ type: 'text_delta', text: allowed ? '\napproved\n[AGREE]' : '\ndenied\n[AGREE]' });
        resolve({ reason: 'completed' });
      }
    };
  };
  const a = new FakeConnector('alpha', [turn]);
  const engine = makeEngine([a], 6, PROJECT_DIR, 5000);
  const run = engine.submit('go');
  await waitFor(() => engine.getState().pendingApproval?.summary === 'run: echo first');
  const firstId = engine.getState().pendingApproval!.id;
  const ui = renderInteractive(engine, 100, 30);
  try {
    await waitFor(() => ui.lastFrame().includes('wants to run: echo first'));
    await engine.answerApproval(false, firstId);
    await waitFor(() => ui.lastFrame().includes('wants to run: echo slow'));
    // The second approval just appeared; typing right away must not count for it.
    ui.write('y');
    await waitFor(() => ui.lastFrame().includes('> y'), 'typed y is shown');
    ui.write('\r');
    await waitFor(() => ui.lastFrame().includes('not used'));
    const frame = ui.lastFrame();
    assert.match(frame, /appeared after you started typing/);
    assert.ok(frame.includes('> y'), 'the y stays in the input');
    assert.deepEqual(a.approvals, [{ id: 'first', allowed: false }]);
    assert.equal(engine.getState().pendingApproval?.summary, 'run: echo slow');
  } finally {
    await engine.interrupt();
    await run;
    ui.unmount();
  }
});

test('ui: a request accepts y again after it has been on screen for the configured delay', async () => {
  const turn: TurnHandler = ({ connector, emit, resolve }) => {
    emit({ type: 'approval', approvalId: 'ap1', summary: 'run: echo delayed' });
    connector.onApproval = (_id, allowed) => {
      emit({ type: 'text_delta', text: allowed ? '\napproved\n[AGREE]' : '\ndenied\n[AGREE]' });
      resolve({ reason: 'completed' });
    };
  };
  const a = new FakeConnector('alpha', [turn]);
  const engine = makeEngine([a], 6, PROJECT_DIR, 40);
  const run = engine.submit('go');
  await waitFor(() => engine.getState().pendingApproval?.summary === 'run: echo delayed');
  const ui = renderInteractive(engine, 100, 30);
  try {
    await waitFor(() => ui.lastFrame().includes('wants to run: echo delayed'));
    await new Promise((r) => setTimeout(r, 60));
    ui.write('y');
    await waitFor(() => ui.lastFrame().includes('> y'), 'typed y is shown');
    ui.write('\r');
    await run;
    assert.deepEqual(a.approvals, [{ id: 'ap1', allowed: true }]);
    assert.match(ui.lastFrame(), /approved/);
  } finally {
    ui.unmount();
  }
});

test('ui: a fast answer cannot spill into the next question of the same request', async () => {
  const turn: TurnHandler = ({ connector, emit, resolve }) => {
    emit({
      type: 'question',
      questionId: 'multi',
      questions: [
        { id: '0', question: 'First?', options: [{ label: 'A' }, { label: 'B' }] },
        { id: '1', question: 'Delete everything?', options: [{ label: 'Yes' }, { label: 'No' }] },
      ],
    });
    connector.onQuestion = () => {
      emit({ type: 'text_delta', text: '\nboth done\n[AGREE]' });
      resolve({ reason: 'completed' });
    };
  };
  const a = new FakeConnector('alpha', [turn]);
  const engine = makeEngine([a], 6, PROJECT_DIR, 40);
  const run = engine.submit('go');
  await waitFor(() => engine.getState().pendingQuestion?.index === 0);
  const ui = renderInteractive(engine, 100, 30);
  try {
    const tick = () => new Promise((r) => setImmediate(r));
    await waitFor(() => ui.lastFrame().includes('? answer alpha: First?'));
    await new Promise((r) => setTimeout(r, 60));
    ui.write('1');
    await tick();
    ui.write('\r');
    await waitFor(() => ui.lastFrame().includes('? answer alpha: Delete everything?'));
    // Type immediately: question 2 has not been on screen for the delay yet.
    ui.write('1');
    await tick();
    ui.write('\r');
    await tick();
    await waitFor(() => ui.lastFrame().includes('not used'));
    let frame = ui.lastFrame();
    assert.match(frame, /not used/);
    assert.ok(frame.includes('? 1'), 'the second answer stays in the input');
    assert.equal(a.questions.length, 0);
    assert.equal(engine.getState().pendingQuestion?.index, 1);

    await new Promise((r) => setTimeout(r, 60));
    ui.write('\x15'); // Ctrl+U
    await waitFor(() => !ui.lastFrame().includes('? 1'));
    ui.write('2');
    await tick();
    await waitFor(() => ui.lastFrame().includes('? 2'));
    ui.write('\r');
    await tick();
    await run;
    assert.equal(a.questions.length, 1);
    assert.equal(a.questions[0].answers[1].selected[0], 'No');
    frame = ui.lastFrame();
    assert.match(frame, /both done/);
  } finally {
    ui.unmount();
  }
});

test('ui: Enter on a line of only spaces clears it and its request binding', async () => {
  const turn: TurnHandler = ({ connector, emit, resolve }) => {
    emit({ type: 'approval', approvalId: 'ap1', summary: 'run: echo spaces' });
    connector.onApproval = (_id, allowed) => {
      emit({ type: 'text_delta', text: allowed ? '\napproved\n[AGREE]' : '\ndenied\n[AGREE]' });
      resolve({ reason: 'completed' });
    };
  };
  const a = new FakeConnector('alpha', [turn]);
  const engine = makeEngine([a], 6, PROJECT_DIR, 0);
  const run = engine.submit('go');
  await waitFor(() => engine.getState().pendingApproval?.summary === 'run: echo spaces');
  const ui = renderInteractive(engine, 100, 30);
  try {
    await waitFor(() => ui.lastFrame().includes('wants to run: echo spaces'));
    ui.write('   ');
    await waitFor(() => ui.lastFrame().includes('>    '), 'spaces are shown');
    ui.write('\r');
    await waitFor(() => ui.lastFrame().includes('type y or n, then Enter'));
    ui.write('y');
    await waitFor(() => ui.lastFrame().includes('> y'));
    ui.write('\r');
    await run;
    assert.deepEqual(a.approvals, [{ id: 'ap1', allowed: true }]);
  } finally {
    ui.unmount();
  }
});

test('ui: helper replies, streaming, source labels and footer appear separately from the main models', async () => {
  let releaseMain!: () => void;
  let releaseHelper!: () => void;
  const a = new FakeConnector('alpha', [
    ({ emit, resolve }) => {
      emit({ type: 'text_delta', text: 'MAIN' });
      releaseMain = () => {
        emit({ type: 'text_delta', text: ' done\n[AGREE]' });
        resolve({ reason: 'completed' });
      };
    },
  ]);
  const helper = new FakeConnector('helper', [
    ({ emit, resolve }) => {
      emit({ type: 'text_delta', text: 'HELPER' });
      releaseHelper = () => {
        emit({ type: 'text_delta', text: ' done' });
        resolve({ reason: 'completed' });
      };
    },
  ]);
  const engine = makeEngine([a], 6, PROJECT_DIR, 0, helper);
  const run = engine.submit('start');
  await waitFor(() => !!releaseMain, 'main turn did not start');
  await engine.submit('how far?');
  await waitFor(() => !!releaseHelper && engine.getState().helper.streaming === 'HELPER');

  let out = render(engine);
  assert.match(out, /you → helper\s+how far\?/);
  assert.match(out, /alpha\s+MAIN▌/);
  assert.match(out, /helper\s+HELPER▌/);
  assert.match(out, /helper working/);
  assert.match(out, /Message the helper \(main discussion keeps running\)…/);

  releaseHelper();
  await waitFor(() => engine.getState().helper.status === 'idle');
  out = render(engine);
  assert.match(out, /helper\s+HELPER done/);
  releaseMain();
  await run;
  out = render(engine);
  assert.match(out, /alpha\s+MAIN done\s+· agree/);
});

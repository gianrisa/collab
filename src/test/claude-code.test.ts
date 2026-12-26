import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeCodeConnector } from '../connectors/claude-code.js';
import type { AgentEvent, ModelConfig, TurnRequest } from '../types.js';
import { sleep, waitFor } from './helpers.js';

const FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../test/fixtures/fake-claude.mjs',
);

function req(prompt: string): TurnRequest {
  return { prompt, intro: 'ROOM RULES', history: [] };
}

function config(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return { name: 'claude', type: 'claude-code', command: FIXTURE, ...overrides };
}

interface LogEntry {
  event: string;
  pid?: number;
  args?: string[];
  resumed?: boolean;
  resumeId?: string;
  msg?: any;
  turn?: number;
  text?: string;
}

function readLog(file: string): LogEntry[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

async function withScenario<T>(
  scenario: string,
  fn: (ctx: {
    logPath: string;
    readLog: () => LogEntry[];
    events: AgentEvent[];
  }) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'collab-claude-test-'));
  const logPath = path.join(dir, 'log.jsonl');
  const oldScenario = process.env.FAKE_CLAUDE_SCENARIO;
  const oldLog = process.env.FAKE_CLAUDE_LOG;
  process.env.FAKE_CLAUDE_SCENARIO = scenario;
  process.env.FAKE_CLAUDE_LOG = logPath;
  const events: AgentEvent[] = [];
  try {
    return await fn({ logPath, readLog: () => readLog(logPath), events });
  } finally {
    if (oldScenario === undefined) delete process.env.FAKE_CLAUDE_SCENARIO;
    else process.env.FAKE_CLAUDE_SCENARIO = oldScenario;
    if (oldLog === undefined) delete process.env.FAKE_CLAUDE_LOG;
    else process.env.FAKE_CLAUDE_LOG = oldLog;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('claude-code: long-lived process handles two turns with recorded stream-json events', async () => {
  await withScenario('basic', async ({ readLog, events }) => {
    const connector = new ClaudeCodeConnector(config(), '/tmp');
    await connector.start();
    const first = await connector.sendTurn(req('first question'), (ev) => events.push(ev));
    assert.equal(first.reason, 'completed');
    const second = await connector.sendTurn(req('second question'), (ev) => events.push(ev));
    assert.equal(second.reason, 'completed');
    await connector.stop();

    const text = events
      .filter((e) => e.type === 'text_delta')
      .map((e) => (e as any).text)
      .join('');
    // Stream deltas streamed once; the full assistant message did not duplicate them.
    assert.equal(text, 'first answer\n[AGREE]second answer\n[AGREE]');

    const log = readLog();
    const spawns = log.filter((l) => l.event === 'spawn');
    assert.equal(spawns.length, 1, 'two turns must reuse one process');
    assert.deepEqual(spawns[0].args, [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--permission-mode',
      'manual',
      '--permission-prompt-tool',
      'stdio',
      '--replay-user-messages',
    ]);
    const turns = log.filter((l) => l.event === 'turn');
    assert.equal(turns.length, 2);
    assert.equal(turns[0].text, 'first question');
    assert.equal(turns[1].text, 'second question');
    const userLines = log.filter(
      (l) => l.event === 'stdin' && l.msg?.type === 'user',
    );
    assert.equal(userLines.length, 2);
    assert.deepEqual(userLines[0].msg.message.content, [{ type: 'text', text: 'first question' }]);
    assert.equal(userLines[1].msg.session_id, 'sess-123');
  });
});

test('claude-code: falls back to full assistant text when partial streaming is absent', async () => {
  await withScenario('assistant-only', async ({ events }) => {
    const connector = new ClaudeCodeConnector(config(), '/tmp');
    await connector.start();
    const outcome = await connector.sendTurn(req('hello'), (ev) => events.push(ev));
    assert.equal(outcome.reason, 'completed');
    await connector.stop();
    assert.equal(
      events
        .filter((e) => e.type === 'text_delta')
        .map((e) => (e as any).text)
        .join(''),
      'assistant only\n[AGREE]',
    );
  });
});

test('claude-code: falls back to the result text when no assistant text arrived', async () => {
  await withScenario('result-only', async ({ events }) => {
    const connector = new ClaudeCodeConnector(config(), '/tmp');
    await connector.start();
    const outcome = await connector.sendTurn(req('hello'), (ev) => events.push(ev));
    assert.equal(outcome.reason, 'completed');
    await connector.stop();
    assert.equal(
      events
        .filter((e) => e.type === 'text_delta')
        .map((e) => (e as any).text)
        .join(''),
      'result only\n[AGREE]',
    );
  });
});

test('claude-code: can_use_tool approval allow sends updatedInput and continues the turn', async () => {
  await withScenario('approval', async ({ events, readLog }) => {
    const connector = new ClaudeCodeConnector(config(), '/tmp');
    await connector.start();
    const pending = connector.sendTurn(req('run tests'), (ev) => events.push(ev));
    await waitFor(() =>
      events.some((e) => e.type === 'approval' && (e as any).approvalId === 'req-1'),
    );
    const tool = events.find((e) => e.type === 'tool') as any;
    assert.equal(tool.summary, 'run: cargo test');
    assert.equal(tool.toolUseId, 'call_1');
    const approval = events.find((e) => e.type === 'approval') as any;
    assert.equal(approval.summary, 'run: cargo test');
    assert.equal(approval.toolUseId, 'call_1');
    assert.equal(approval.editPath, undefined);
    await connector.answerApproval('req-1', true);
    const outcome = await pending;
    assert.equal(outcome.reason, 'completed');
    await connector.stop();

    const responses = readLog().filter(
      (l) => l.event === 'stdin' && l.msg?.type === 'control_response',
    );
    assert.equal(responses.length, 1);
    assert.deepEqual(responses[0].msg.response, {
      subtype: 'success',
      request_id: 'req-1',
      response: {
        behavior: 'allow',
        updatedInput: { command: 'cargo test', description: 'run tests' },
      },
    });
    assert.equal(
      events
        .filter((e) => e.type === 'text_delta')
        .map((e) => (e as any).text)
        .join(''),
      'ran tests\n[AGREE]',
    );
    assert.ok(!events.some((e) => e.type === 'tool_error'));
  });
});

test('claude-code: an Edit approval carries the path of the file it changes', async () => {
  await withScenario('edit-approval', async ({ events }) => {
    const connector = new ClaudeCodeConnector(config(), '/tmp');
    await connector.start();
    const pending = connector.sendTurn(req('edit'), (ev) => events.push(ev));
    await waitFor(() => events.some((e) => e.type === 'approval'));
    const approval = events.find((e) => e.type === 'approval') as any;
    assert.equal(approval.editPath, '/project/a.ts');
    await connector.answerApproval('req-edit', true);
    assert.equal((await pending).reason, 'completed');
    await connector.stop();
  });
});

test('claude-code: can_use_tool denial sends deny, surfaces the tool error line, and completes', async () => {
  await withScenario('approval', async ({ events, readLog }) => {
    const connector = new ClaudeCodeConnector(config(), '/tmp');
    await connector.start();
    const pending = connector.sendTurn(req('run tests'), (ev) => events.push(ev));
    await waitFor(() => events.some((e) => e.type === 'approval'));
    await connector.answerApproval('req-1', false);
    const outcome = await pending;
    assert.equal(outcome.reason, 'completed');
    await connector.stop();

    const response = readLog().find(
      (l) => l.event === 'stdin' && l.msg?.type === 'control_response',
    )!;
    assert.equal(response.msg.response.response.behavior, 'deny');
    assert.match(response.msg.response.response.message, /denied/i);
    const toolError = events.find((e) => e.type === 'tool_error') as any;
    assert.ok(toolError);
    assert.match(toolError.text, /doesn't want to take this action/);
    assert.equal(
      events
        .filter((e) => e.type === 'text_delta')
        .map((e) => (e as any).text)
        .join(''),
      'did not run\n[AGREE]',
    );
  });
});

test('claude-code: AskUserQuestion arrives as a question and is answered in updatedInput.answers', async () => {
  await withScenario('question', async ({ events, readLog }) => {
    const connector = new ClaudeCodeConnector(config(), '/tmp');
    await connector.start();
    const pending = connector.sendTurn(req('ask me'), (ev) => events.push(ev));
    await waitFor(() => events.some((e) => e.type === 'question'));
    const questionEvent = events.find((e) => e.type === 'question') as any;
    assert.equal(questionEvent.questionId, 'req-q');
    assert.equal(questionEvent.questions.length, 1);
    assert.equal(questionEvent.questions[0].header, 'Pick');
    assert.equal(questionEvent.questions[0].question, 'Which option do you pick?');
    assert.deepEqual(questionEvent.questions[0].options, [
      { label: 'Alpha', description: 'Choose Alpha.' },
      { label: 'Beta', description: 'Choose Beta.' },
    ]);
    const tool = events.find((e) => e.type === 'tool') as any;
    assert.equal(tool.summary, 'ask: Which option do you pick?');
    await connector.answerQuestion('req-q', [{ id: '0', selected: ['Alpha'] }]);
    const outcome = await pending;
    assert.equal(outcome.reason, 'completed');
    await connector.stop();

    const response = readLog().find(
      (l) => l.event === 'stdin' && l.msg?.type === 'control_response',
    )!;
    assert.equal(response.msg.response.response.behavior, 'allow');
    const updated = response.msg.response.response.updatedInput;
    assert.deepEqual(updated.answers, { 'Which option do you pick?': 'Alpha' });
    assert.equal(updated.questions[0].question, 'Which option do you pick?');
    assert.equal(
      events
        .filter((e) => e.type === 'text_delta')
        .map((e) => (e as any).text)
        .join(''),
      'picked one\n[AGREE]',
    );
  });
});

test('claude-code: interrupt sends the interrupt control request and ends the turn as interrupted', async () => {
  await withScenario('interrupt', async ({ events, readLog }) => {
    const connector = new ClaudeCodeConnector(config(), '/tmp');
    await connector.start();
    const pending = connector.sendTurn(req('long answer'), (ev) => events.push(ev));
    await waitFor(() =>
      events.some((e) => e.type === 'text_delta' && (e as any).text === 'partial'),
    );
    await connector.interrupt();
    const outcome = await pending;
    assert.equal(outcome.reason, 'interrupted');
    await connector.stop();

    const interrupt = readLog().find(
      (l) =>
        l.event === 'stdin' &&
        l.msg?.type === 'control_request' &&
        l.msg?.request?.subtype === 'interrupt',
    );
    assert.ok(interrupt, 'interrupt control_request was sent');
    assert.equal(interrupt!.msg.request.subtype, 'interrupt');
    assert.equal(
      events
        .filter((e) => e.type === 'text_delta')
        .map((e) => (e as any).text)
        .join(''),
      'partial',
    );
  });
});

test('claude-code: cancelQuestion denies the request and lets the turn finish', async () => {
  await withScenario('question', async ({ events, readLog }) => {
    const connector = new ClaudeCodeConnector(config(), '/tmp');
    await connector.start();
    const pending = connector.sendTurn(req('ask me'), (ev) => events.push(ev));
    await waitFor(() => events.some((e) => e.type === 'question'));
    await connector.cancelQuestion('req-q');
    const outcome = await pending;
    assert.equal(outcome.reason, 'completed');
    await connector.stop();
    const response = readLog().find(
      (l) => l.event === 'stdin' && l.msg?.type === 'control_response',
    )!;
    assert.equal(response.msg.response.response.behavior, 'deny');
    assert.match(response.msg.response.response.message, /cancelled/i);
    assert.equal(
      events
        .filter((e) => e.type === 'text_delta')
        .map((e) => (e as any).text)
        .join(''),
      'question cancelled\n[AGREE]',
    );
  });
});

test('claude-code: process death surfaces stderr tail and the next turn restarts with --resume', async () => {
  await withScenario('death-once', async ({ events, readLog }) => {
    const connector = new ClaudeCodeConnector(config(), '/tmp');
    await connector.start();
    const first = await connector.sendTurn(req('first'), (ev) => events.push(ev));
    assert.equal(first.reason, 'error');
    assert.match(first.error || '', /process exited \(code 1\)/);
    assert.match(first.error || '', /fatal boom/);
    assert.match(first.error || '', /line2/);
    assert.equal(first.unavailable, false);
    assert.equal(
      events
        .filter((e) => e.type === 'text_delta')
        .map((e) => (e as any).text)
        .join(''),
      'before crash',
    );

    const second = await connector.sendTurn(req('second'), (ev) => events.push(ev));
    assert.equal(second.reason, 'completed');
    await connector.stop();
    assert.equal(
      events
        .filter((e) => e.type === 'text_delta')
        .map((e) => (e as any).text)
        .join(''),
      'before crashresumed ok\n[AGREE]',
    );
    const spawns = readLog().filter((l) => l.event === 'spawn');
    assert.equal(spawns.length, 2);
    assert.ok(!spawns[0].args!.includes('--resume'));
    const idx = spawns[1].args!.indexOf('--resume');
    assert.ok(idx >= 0, 'restart passes --resume');
    assert.equal(spawns[1].args![idx + 1], 'sess-123');
  });
});

test('claude-code: failed restart marks the model unavailable until a later retry', async () => {
  await withScenario('death-restart-fail', async ({ events, readLog }) => {
    const connector = new ClaudeCodeConnector(config(), '/tmp');
    await connector.start();
    const first = await connector.sendTurn(req('first'), (ev) => events.push(ev));
    assert.equal(first.reason, 'error');
    assert.equal(first.unavailable, false);
    const second = await connector.sendTurn(req('second'), (ev) => events.push(ev));
    assert.equal(second.reason, 'error');
    assert.equal(second.unavailable, true);
    assert.match(second.error || '', /process exited \(code 2\)/);
    assert.match(second.error || '', /restart failed/);
    await connector.stop();
    const spawns = readLog().filter((l) => l.event === 'spawn');
    assert.equal(spawns.length, 2);
    assert.ok(spawns[1].args!.includes('--resume'));
  });
});

test('claude-code: missing executable fails start and sendTurn reports unavailable', async () => {
  const connector = new ClaudeCodeConnector(
    config({ command: '/definitely/not/a/real/claude-binary' }),
    '/tmp',
  );
  await assert.rejects(() => connector.start(), /failed to start/);
  const events: AgentEvent[] = [];
  const outcome = await connector.sendTurn(req('hi'), (ev) => events.push(ev));
  assert.equal(outcome.reason, 'error');
  assert.equal(outcome.unavailable, true);
  assert.match(outcome.error || '', /failed to start/);
  await connector.stop();
  await sleep(0);
});

test('claude-code: an agent that exits right after start does not crash and reports an error', async () => {
  await withScenario('exit-immediately', async ({ events }) => {
    for (let i = 0; i < 3; i++) {
      const connector = new ClaudeCodeConnector(config(), '/tmp');
      await connector.start();
      const outcome = await connector.sendTurn(req('hello'), (ev) => events.push(ev));
      assert.equal(outcome.reason, 'error');
      assert.match(outcome.error || '', /exited|stdin|failed to start/);
      await connector.stop();
      await sleep(10);
    }
  });
});

test('claude-code: a background turn between requests does not shift the next reply', async () => {
  await withScenario('background', async ({ events, readLog }) => {
    const connector = new ClaudeCodeConnector(config(), '/tmp');
    await connector.start();
    const first = await connector.sendTurn(req('first'), (ev) => events.push(ev));
    assert.equal(first.reason, 'completed');
    // The fake starts an unsolicited background turn shortly after turn 1.
    await sleep(40);
    const second = await connector.sendTurn(req('second'), (ev) => events.push(ev));
    assert.equal(second.reason, 'completed');
    await connector.stop();

    const text = events
      .filter((e) => e.type === 'text_delta')
      .map((e) => (e as any).text)
      .join('');
    assert.equal(text, 'first answer\n[AGREE]second answer\n[AGREE]');
    assert.ok(!text.includes('background update'), 'background output must not leak into a turn');
    // The second prompt was only written after the background turn's result.
    const turns = readLog().filter((l) => l.event === 'turn');
    assert.equal(turns.length, 2);
    assert.equal(turns[1].text, 'second');
  });
});

test('claude-code: a prompt written just before a background turn announces itself still gets its own reply', async () => {
  await withScenario('background-race', async ({ events, readLog }) => {
    const connector = new ClaudeCodeConnector(config(), '/tmp');
    await connector.start();
    const first = await connector.sendTurn(req('first'), (ev) => events.push(ev));
    assert.equal(first.reason, 'completed');
    // No background activity has been seen yet; sendTurn writes the prompt
    // immediately and the fake emits the background turn before replaying it.
    const second = await connector.sendTurn(req('second'), (ev) => events.push(ev));
    assert.equal(second.reason, 'completed');
    await waitFor(() =>
      readLog().some(
        (l) =>
          l.event === 'stdin' &&
          l.msg?.type === 'control_response' &&
          l.msg?.response?.request_id === 'req-bg',
      ),
    );
    await connector.stop();

    const text = events
      .filter((e) => e.type === 'text_delta')
      .map((e) => (e as any).text)
      .join('');
    assert.equal(text, 'first answer\n[AGREE]second answer\n[AGREE]');
    assert.ok(!text.includes('background update'));

    const log = readLog();
    const sent = log.filter((l) => l.event === 'stdin' && l.msg?.type === 'user');
    assert.equal(sent.length, 2);
    assert.equal(typeof sent[0].msg.uuid, 'string');
    assert.notEqual(sent[0].msg.uuid, sent[1].msg.uuid);
    const denial = log.find(
      (l) =>
        l.event === 'stdin' &&
        l.msg?.type === 'control_response' &&
        l.msg?.response?.request_id === 'req-bg',
    );
    assert.ok(denial, 'background approval before the replay must be answered');
    assert.equal(denial!.msg.response.response.behavior, 'deny');
  });
});

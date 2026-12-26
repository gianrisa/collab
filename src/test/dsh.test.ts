import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DshConnector } from '../connectors/dsh.js';
import type { AgentEvent, ModelConfig, TurnRequest } from '../types.js';
import { waitFor } from './helpers.js';

const FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../test/fixtures/fake-dsh.mjs',
);

function req(prompt: string): TurnRequest {
  return { prompt, intro: 'ROOM RULES', history: [] };
}

function config(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return { name: 'dsh', type: 'dsh', command: FIXTURE, ...overrides };
}

interface LogEntry {
  event: string;
  pid?: number;
  args?: string[];
  params?: any;
  queryCount?: number;
  msg?: any;
  result?: any;
  requestId?: string;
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
  fn: (ctx: { logPath: string; readLog: () => LogEntry[]; events: AgentEvent[] }) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'collab-dsh-test-'));
  const logPath = path.join(dir, 'log.jsonl');
  const oldScenario = process.env.FAKE_DSH_SCENARIO;
  const oldLog = process.env.FAKE_DSH_LOG;
  process.env.FAKE_DSH_SCENARIO = scenario;
  process.env.FAKE_DSH_LOG = logPath;
  const events: AgentEvent[] = [];
  try {
    return await fn({ logPath, readLog: () => readLog(logPath), events });
  } finally {
    if (oldScenario === undefined) delete process.env.FAKE_DSH_SCENARIO;
    else process.env.FAKE_DSH_SCENARIO = oldScenario;
    if (oldLog === undefined) delete process.env.FAKE_DSH_LOG;
    else process.env.FAKE_DSH_LOG = oldLog;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('dsh: initialize, two turns, assistant text and tool summaries', async () => {
  await withScenario('basic', async ({ events, readLog }) => {
    const connector = new DshConnector(config(), '/tmp');
    await connector.start();
    const first = await connector.sendTurn(req('first question'), (ev) => events.push(ev));
    assert.equal(first.reason, 'completed');
    const second = await connector.sendTurn(req('second question'), (ev) => events.push(ev));
    assert.equal(second.reason, 'completed');
    await connector.stop();

    const eventsSummary = events.map((e) => {
      if (e.type === 'text_delta') return `text:${e.text}`;
      if (e.type === 'tool') return `tool:${e.summary}`;
      if (e.type === 'tool_error') return `error:${e.text}`;
      return e.type;
    });
    assert.deepEqual(eventsSummary, [
      'text:checking',
      'tool:run: echo hi',
      'text:first reply\n[AGREE]',
      'text:checking',
      'tool:run: echo hi',
      'tool:run: false',
      'error:command failed',
      'text:second reply\n[AGREE]',
    ]);

    const log = readLog();
    const spawns = log.filter((l) => l.event === 'spawn');
    assert.equal(spawns.length, 1, 'two turns reuse one dsh process');
    assert.deepEqual(spawns[0].args, ['--profile', 'sdk']);
    const init = log.find((l) => l.event === 'initialize')!;
    assert.deepEqual(init.params, {
      cwd: '/tmp',
      provider: 'deepseek-shared',
      model: 'DeepSeek-4.1-Flash-1017-BRRR',
      approvalRequests: true,
      capabilities: { userQuestions: true },
    });
    const queries = log.filter((l) => l.event === 'query');
    assert.equal(queries.length, 2);
    assert.equal(queries[0].params.sessionId, queries[1].params.sessionId);
    assert.match(queries[0].params.sessionId, /^session-/);
    assert.deepEqual(queries[0].params.contentBlocks, [{ type: 'text', text: 'first question' }]);
    assert.deepEqual(queries[1].params.contentBlocks, [{ type: 'text', text: 'second question' }]);
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    assert.equal(queries[0].params.timeZone, tz);
  });
});

test('dsh: approval/request is shown with the tool command and answered with allowed-once/rejected', async () => {
  await withScenario('approval', async ({ events, readLog }) => {
    const connector = new DshConnector(config(), '/tmp');
    await connector.start();

    const firstEvents: AgentEvent[] = [];
    const first = connector.sendTurn(req('run touch'), (ev) => firstEvents.push(ev));
    await waitFor(() => firstEvents.some((e) => e.type === 'approval'));
    const tool = firstEvents.find((e) => e.type === 'tool') as any;
    assert.equal(tool.summary, 'run: touch approval-probe.txt');
    assert.equal(tool.toolUseId, 'call-ap');
    const approval = firstEvents.find((e) => e.type === 'approval') as any;
    assert.equal(approval.approvalId, 'dsh-1');
    assert.equal(approval.summary, 'run: touch approval-probe.txt (requires write access)');
    assert.equal(approval.toolUseId, 'call-ap');
    await connector.answerApproval('dsh-1', true);
    assert.equal((await first).reason, 'completed');
    assert.equal(
      firstEvents
        .filter((e) => e.type === 'text_delta')
        .map((e) => (e as any).text)
        .join(''),
      'approved\n[AGREE]',
    );
    assert.ok(!firstEvents.some((e) => e.type === 'tool_error'));

    const secondEvents: AgentEvent[] = [];
    const second = connector.sendTurn(req('run touch again'), (ev) => secondEvents.push(ev));
    await waitFor(() => secondEvents.some((e) => e.type === 'approval'));
    const approval2 = secondEvents.find((e) => e.type === 'approval') as any;
    assert.equal(approval2.approvalId, 'dsh-2');
    await connector.answerApproval('dsh-2', false);
    assert.equal((await second).reason, 'completed');
    await connector.stop();
    assert.equal(
      secondEvents
        .filter((e) => e.type === 'text_delta')
        .map((e) => (e as any).text)
        .join(''),
      'denied\n[AGREE]',
    );
    const toolError = secondEvents.find((e) => e.type === 'tool_error') as any;
    assert.equal(toolError.text, 'rejected by owner');

    const responses = readLog().filter((l) => l.event === 'approvalResponse');
    assert.deepEqual(
      responses.map((r) => r.result),
      [{ outcome: 'allowed-once' }, { outcome: 'rejected' }],
    );
    void events;
  });
});

test('dsh: user-question/ask is forwarded and answers are sent as {answers:[{id,selected,custom?}]}', async () => {
  await withScenario('question', async ({ readLog }) => {
    const connector = new DshConnector(config(), '/tmp');
    await connector.start();

    const firstEvents: AgentEvent[] = [];
    const first = connector.sendTurn(req('ask'), (ev) => firstEvents.push(ev));
    await waitFor(() => firstEvents.some((e) => e.type === 'question'));
    const question = firstEvents.find((e) => e.type === 'question') as any;
    assert.equal(question.questionId, 'q-1');
    assert.deepEqual(question.questions, [
      {
        id: 'q1',
        header: 'Pick',
        question: 'Which?',
        detail: undefined,
        options: [{ label: 'Alpha', description: undefined }, { label: 'Beta', description: undefined }],
        multiSelect: false,
      },
    ]);
    await connector.answerQuestion('q-1', [{ id: 'q1', selected: ['Beta'] }]);
    assert.equal((await first).reason, 'completed');

    const secondEvents: AgentEvent[] = [];
    const second = connector.sendTurn(req('ask again'), (ev) => secondEvents.push(ev));
    await waitFor(() => secondEvents.some((e) => e.type === 'question'));
    const q2 = secondEvents.find((e) => e.type === 'question') as any;
    assert.equal(q2.questionId, 'q-2');
    await connector.answerQuestion('q-2', [{ id: 'q1', selected: [], custom: 'free text' }]);
    assert.equal((await second).reason, 'completed');
    await connector.stop();

    const responses = readLog().filter((l) => l.event === 'questionResponse');
    assert.deepEqual(
      responses.map((r) => r.result),
      [
        { answers: [{ id: 'q1', selected: ['Beta'] }] },
        { answers: [{ id: 'q1', selected: [], custom: 'free text' }] },
      ],
    );
  });
});

test('dsh: user-question.cancelled notification clears the pending question', async () => {
  await withScenario('question-cancel', async ({ events }) => {
    const connector = new DshConnector(config(), '/tmp');
    await connector.start();
    const outcome = await connector.sendTurn(req('ask'), (ev) => events.push(ev));
    assert.equal(outcome.reason, 'completed');
    await connector.stop();
    const types = events.map((e) => e.type);
    assert.ok(types.includes('question'));
    assert.ok(types.includes('question_cancelled'));
    const cancelled = events.find((e) => e.type === 'question_cancelled') as any;
    assert.equal(cancelled.questionId, 'q-cancel');
    assert.equal(
      events
        .filter((e) => e.type === 'text_delta')
        .map((e) => (e as any).text)
        .join(''),
      'moved on\n[AGREE]',
    );
  });
});

test('dsh: cancelQuestion responds cancelled and lets the turn finish', async () => {
  await withScenario('question', async ({ events, readLog }) => {
    const connector = new DshConnector(config(), '/tmp');
    await connector.start();
    const pending = connector.sendTurn(req('ask'), (ev) => events.push(ev));
    await waitFor(() => events.some((e) => e.type === 'question'));
    await connector.cancelQuestion('q-1');
    assert.equal((await pending).reason, 'completed');
    await connector.stop();
    const responses = readLog().filter((l) => l.event === 'questionResponse');
    assert.deepEqual(
      responses.map((r) => r.result),
      [{ cancelled: true }],
    );
    assert.equal(
      events
        .filter((e) => e.type === 'text_delta')
        .map((e) => (e as any).text)
        .join(''),
      'question cancelled\n[AGREE]',
    );
  });
});

test('dsh: interrupt stops the process; the next turn restarts it and resumes the session', async () => {
  await withScenario('interrupt', async ({ events, readLog }) => {
    const connector = new DshConnector(config(), '/tmp');
    await connector.start();
    const firstEvents: AgentEvent[] = [];
    const first = connector.sendTurn(req('long'), (ev) => firstEvents.push(ev));
    await waitFor(() =>
      firstEvents.some((e) => e.type === 'text_delta' && (e as any).text === 'partial'),
    );
    await connector.interrupt();
    const firstOutcome = await first;
    assert.equal(firstOutcome.reason, 'interrupted');

    const secondEvents: AgentEvent[] = [];
    const secondOutcome = await connector.sendTurn(req('again'), (ev) => secondEvents.push(ev));
    assert.equal(secondOutcome.reason, 'completed');
    await connector.stop();
    assert.equal(
      secondEvents
        .filter((e) => e.type === 'text_delta')
        .map((e) => (e as any).text)
        .join(''),
      'resumed after interrupt\n[AGREE]',
    );
    const log = readLog();
    const spawns = log.filter((l) => l.event === 'spawn');
    assert.equal(spawns.length, 2);
    const queries = log.filter((l) => l.event === 'query');
    const resume = log.find((l) => l.event === 'session/resume')!;
    assert.equal(resume.params.sessionId, queries[0].params.sessionId);
    assert.equal(queries.length, 2);
    void events;
  });
});

test('dsh: process death surfaces stderr tail and the next turn restarts with session/resume', async () => {
  await withScenario('death-once', async ({ events, readLog }) => {
    const connector = new DshConnector(config(), '/tmp');
    await connector.start();
    const first = await connector.sendTurn(req('first'), (ev) => events.push(ev));
    assert.equal(first.reason, 'error');
    assert.match(first.error || '', /runtime exited \(code 1\)/);
    assert.match(first.error || '', /dsh fatal/);
    assert.match(first.error || '', /second line/);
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
    const log = readLog();
    assert.equal(log.filter((l) => l.event === 'spawn').length, 2);
    const queries = log.filter((l) => l.event === 'query');
    const resume = log.find((l) => l.event === 'session/resume')!;
    assert.equal(resume.params.sessionId, queries[0].params.sessionId);
  });
});

test('dsh: failed session/resume marks the model unavailable with the error', async () => {
  await withScenario('resume-fail', async ({ events, readLog }) => {
    const connector = new DshConnector(config(), '/tmp');
    await connector.start();
    const first = await connector.sendTurn(req('first'), (ev) => events.push(ev));
    assert.equal(first.reason, 'error');
    assert.equal(first.unavailable, false);
    const second = await connector.sendTurn(req('second'), (ev) => events.push(ev));
    assert.equal(second.reason, 'error');
    assert.equal(second.unavailable, true);
    assert.match(second.error || '', /resume failed/);
    await connector.stop();
    const log = readLog();
    assert.equal(log.filter((l) => l.event === 'spawn').length, 2);
    assert.ok(log.some((l) => l.event === 'session/resume'));
  });
});

test('dsh: missing executable fails start and sendTurn reports unavailable', async () => {
  const connector = new DshConnector(config({ command: '/no/such/dsh-binary' }), '/tmp');
  await assert.rejects(() => connector.start(), /failed to start/);
  const outcome = await connector.sendTurn(req('hi'), () => {});
  assert.equal(outcome.reason, 'error');
  assert.equal(outcome.unavailable, true);
  assert.match(outcome.error || '', /failed to start/);
  await connector.stop();
});

test('dsh: a runtime that exits right after start does not crash the room', async () => {
  await withScenario('exit-immediately', async () => {
    for (let i = 0; i < 3; i++) {
      const connector = new DshConnector(config(), '/tmp');
      await assert.rejects(() => connector.start());
      const outcome = await connector.sendTurn(req('hi'), () => {});
      assert.equal(outcome.reason, 'error');
      await connector.stop();
      await new Promise((r) => setTimeout(r, 10));
    }
  });
});

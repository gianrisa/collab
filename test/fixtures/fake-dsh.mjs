#!/usr/bin/env node
// Fake `dsh --profile sdk` JSON-RPC process for connector tests.
import fs from 'node:fs';
import readline from 'node:readline';

const scenario = process.env.FAKE_DSH_SCENARIO || 'basic';
const logPath = process.env.FAKE_DSH_LOG || '';
const args = process.argv.slice(2);
let resumed = false;
let queryCount = 0;
let currentSessionId = '';
let serverReqId = 1000;
const serverPending = new Map();

function log(event, data = {}) {
  if (!logPath) return;
  fs.appendFileSync(
    logPath,
    JSON.stringify({ event, pid: process.pid, args, ...data }) + '\n',
  );
}
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}
function notify(method, params) {
  send({ jsonrpc: '2.0', method, params });
}
function serverRequest(method, params, callback) {
  const id = ++serverReqId;
  serverPending.set(id, callback);
  send({ jsonrpc: '2.0', id, method, params });
}
function sessionEvent(event) {
  notify('session.event', { sessionId: currentSessionId, event });
}

log('spawn');

if (scenario === 'exit-immediately') {
  process.stderr.write('not logged in\n');
  process.exit(1);
}

function handleQuery(params) {
  if (scenario === 'basic') {
    sessionEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'checking' }] } },
    });
    sessionEvent({
      type: 'tool/call',
      data: {
        turn: queryCount,
        step: 1,
        callId: 'call-1',
        name: 'Bash',
        arguments: JSON.stringify({ command: 'echo hi' }),
      },
    });
    sessionEvent({
      type: 'tool/result',
      data: { message: { content: [{ type: 'text', text: 'hi' }], isError: false } },
    });
    if (queryCount === 1) {
      sessionEvent({
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: 'first reply\n[AGREE]' }] } },
      });
    } else {
      sessionEvent({
        type: 'tool/call',
        data: {
          turn: queryCount,
          step: 1,
          callId: 'call-2',
          name: 'Bash',
          arguments: JSON.stringify({ command: 'false' }),
        },
      });
      sessionEvent({
        type: 'tool/result',
        data: {
          message: { content: [{ type: 'text', text: 'exit 1' }], isError: true },
          error: { name: 'ToolError', code: 'EXIT', reason: 'command failed' },
        },
      });
      sessionEvent({
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: 'second reply\n[AGREE]' }] } },
      });
    }
    sessionEvent({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
    return;
  }

  if (scenario === 'approval') {
    sessionEvent({
      type: 'tool/call',
      data: {
        turn: queryCount,
        step: 1,
        callId: 'call-ap',
        name: 'Bash',
        arguments: JSON.stringify({ command: 'touch approval-probe.txt' }),
      },
    });
    serverRequest(
      'approval/request',
      {
        sessionId: currentSessionId,
        toolName: 'Bash',
        callId: 'call-ap',
        reason: 'requires write access',
      },
      (resp) => {
        log('approvalResponse', { result: resp.result });
        const allowed = resp.result?.outcome === 'allowed-once';
        sessionEvent({
          type: 'tool/result',
          data: {
            message: {
              content: [{ type: 'text', text: allowed ? 'wrote file' : 'rejected by owner' }],
              isError: !allowed,
            },
            ...(allowed
              ? {}
              : { error: { name: 'Denied', code: 'DENIED', reason: 'rejected by owner' } }),
          },
        });
        sessionEvent({
          type: 'assistant/message',
          data: {
            message: {
              content: [{ type: 'text', text: allowed ? 'approved\n[AGREE]' : 'denied\n[AGREE]' }],
            },
          },
        });
        sessionEvent({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
      },
    );
    return;
  }

  if (scenario === 'question') {
    const requestId = `q-${queryCount}`;
    serverRequest(
      'user-question/ask',
      {
        requestId,
        sessionId: currentSessionId,
        questions: [
          {
            id: 'q1',
            question: 'Which?',
            header: 'Pick',
            multiSelect: false,
            options: [{ label: 'Alpha' }, { label: 'Beta' }],
          },
        ],
      },
      (resp) => {
        log('questionResponse', { requestId, result: resp.result });
        if (resp.result?.cancelled) {
          sessionEvent({
            type: 'assistant/message',
            data: { message: { content: [{ type: 'text', text: 'question cancelled\n[AGREE]' }] } },
          });
          sessionEvent({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
          return;
        }
        sessionEvent({
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: 'got answer\n[AGREE]' }] } },
        });
        sessionEvent({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
      },
    );
    return;
  }

  if (scenario === 'question-cancel') {
    serverRequest(
      'user-question/ask',
      {
        requestId: 'q-cancel',
        sessionId: currentSessionId,
        questions: [{ id: 'q1', question: 'Still there?' }],
      },
      () => {},
    );
    notify('user-question.cancelled', { requestId: 'q-cancel', sessionId: currentSessionId });
    sessionEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'moved on\n[AGREE]' }] } },
    });
    sessionEvent({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
    return;
  }

  if (scenario === 'interrupt') {
    if (!resumed) {
      sessionEvent({
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: 'partial' }] } },
      });
      // never finish; Esc kills the process
      return;
    }
    sessionEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'resumed after interrupt\n[AGREE]' }] } },
    });
    sessionEvent({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
    return;
  }

  if (scenario === 'death-once' || scenario === 'resume-fail') {
    if (!resumed) {
      sessionEvent({
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: 'before crash' }] } },
      });
      process.stderr.write('dsh fatal\nsecond line\n');
      setTimeout(() => process.exit(1), 20);
      return;
    }
    if (scenario === 'resume-fail') {
      return;
    }
    sessionEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'resumed ok\n[AGREE]' }] } },
    });
    sessionEvent({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
    return;
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  log('stdin', { msg });
  if (msg.id !== undefined && msg.method === undefined) {
    const cb = serverPending.get(msg.id);
    if (cb) {
      serverPending.delete(msg.id);
      cb(msg);
    }
    return;
  }
  switch (msg.method) {
    case 'initialize': {
      log('initialize', { params: msg.params });
      send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
      return;
    }
    case 'session/resume': {
      log('session/resume', { params: msg.params });
      if (scenario === 'resume-fail') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32000, message: 'resume failed' },
        });
        return;
      }
      resumed = true;
      send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
      return;
    }
    case 'session/query': {
      queryCount += 1;
      currentSessionId = msg.params?.sessionId || '';
      log('query', { params: msg.params, queryCount });
      send({ jsonrpc: '2.0', id: msg.id, result: { kind: 'ok' } });
      handleQuery(msg.params || {});
      return;
    }
    case 'shutdown': {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      process.exit(0);
      return;
    }
    default: {
      if (msg.id !== undefined) {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        });
      }
    }
  }
});

#!/usr/bin/env node
// Fake Claude Code stream-json process for connector tests. Emits recorded-style
// protocol lines and captures what the connector sends back.
import fs from 'node:fs';
import readline from 'node:readline';

const scenario = process.env.FAKE_CLAUDE_SCENARIO || 'basic';
const logPath = process.env.FAKE_CLAUDE_LOG || '';
const args = process.argv.slice(2);
const resumed = args.includes('--resume');
const resumeId = resumed ? args[args.indexOf('--resume') + 1] : undefined;
const sessionId = process.env.FAKE_CLAUDE_SESSION || 'sess-123';
let turn = 0;
const pending = new Map();
let backgroundDone = true;
let onBackgroundDone = null;

function log(event, data = {}) {
  if (!logPath) return;
  fs.appendFileSync(
    logPath,
    JSON.stringify({ event, pid: process.pid, args, resumed, resumeId, ...data }) + '\n',
  );
}
function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}
function emitInit() {
  emit({ type: 'system', subtype: 'init', session_id: sessionId, cwd: process.cwd(), model: 'fake-model' });
}
function replayUser(msg) {
  emit({
    type: 'user',
    uuid: msg.uuid,
    session_id: sessionId,
    parent_tool_use_id: null,
    message: msg.message,
  });
}
function assistant(text) {
  emit({
    type: 'assistant',
    session_id: sessionId,
    message: { id: 'msg-1', role: 'assistant', content: [{ type: 'text', text }] },
  });
}
function emitDeltas(text) {
  const chunks = text.match(/[\s\S]{1,4}/g) || [text];
  for (const chunk of chunks) {
    emit({
      type: 'stream_event',
      session_id: sessionId,
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: chunk },
      },
    });
  }
}
function resultSuccess(text) {
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: text,
    session_id: sessionId,
  });
}
function finishSuccess(text, streamed = true) {
  if (streamed) emitDeltas(text);
  assistant(text);
  resultSuccess(text);
}

function handleUser(msg) {
  turn += 1;
  log('turn', { turn, text: msg.message?.content?.[0]?.text });

  if (scenario === 'background-race' && turn === 2) {
    // The prompt is written before the background turn announces itself: the
    // leftover background turn emits text, an approval request and a result
    // BEFORE Claude replays our user message.
    emitDeltas('background update');
    assistant('background update');
    emit({
      type: 'control_request',
      request_id: 'req-bg',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        display_name: 'Bash',
        input: { command: 'echo bg' },
        tool_use_id: 'call_bg',
      },
    });
    resultSuccess('background update');
    replayUser(msg);
    finishSuccess('second answer\n[AGREE]');
    return;
  }

  replayUser(msg);

  if (scenario === 'background-race') {
    emitInit();
    finishSuccess('first answer\n[AGREE]');
    return;
  }

  if (scenario === 'basic') {
    emitInit();
    const text = turn === 1 ? 'first answer\n[AGREE]' : 'second answer\n[AGREE]';
    finishSuccess(text);
    return;
  }

  if (scenario === 'assistant-only') {
    emitInit();
    const text = 'assistant only\n[AGREE]';
    assistant(text);
    resultSuccess(text);
    return;
  }

  if (scenario === 'result-only') {
    emitInit();
    resultSuccess('result only\n[AGREE]');
    return;
  }

  if (scenario === 'background') {
    emitInit();
    if (turn === 1) {
      finishSuccess('first answer\n[AGREE]');
      // A background task finishes shortly after the turn: the CLI starts an
      // unsolicited turn (deltas, assistant message, then a late result).
      backgroundDone = false;
      setTimeout(() => {
        emitDeltas('background update');
        assistant('background update');
        setTimeout(() => {
          resultSuccess('background update');
          backgroundDone = true;
          const cb = onBackgroundDone;
          onBackgroundDone = null;
          if (cb) cb();
        }, 60);
      }, 15);
      return;
    }
    const answer = () => finishSuccess('second answer\n[AGREE]');
    if (!backgroundDone) onBackgroundDone = answer;
    else answer();
    return;
  }

  if (scenario === 'approval') {
    emitInit();
    emit({
      type: 'assistant',
      session_id: sessionId,
      message: {
        id: 'msg-tool',
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'call_1',
            name: 'Bash',
            input: { command: 'cargo test', description: 'run tests' },
          },
        ],
      },
    });
    emit({
      type: 'control_request',
      request_id: 'req-1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        display_name: 'Bash',
        input: { command: 'cargo test', description: 'run tests' },
        description: 'run tests',
        permission_suggestions: [],
        blocked_path: null,
        tool_use_id: 'call_1',
      },
    });
    pending.set('req-1', (resp) => {
      const allowed = resp.response?.response?.behavior === 'allow';
      emit({
        type: 'user',
        session_id: sessionId,
        message: {
          role: 'user',
          content: [
            {
              tool_use_id: 'call_1',
              type: 'tool_result',
              content: allowed ? 'tests passed' : "The user doesn't want to take this action right now.",
              is_error: !allowed,
            },
          ],
        },
      });
      finishSuccess(allowed ? 'ran tests\n[AGREE]' : 'did not run\n[AGREE]');
    });
    return;
  }

  if (scenario === 'edit-approval') {
    emitInit();
    emit({
      type: 'control_request',
      request_id: 'req-edit',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Edit',
        display_name: 'Edit',
        input: { file_path: '/project/a.ts', old_string: 'a', new_string: 'b' },
        tool_use_id: 'call_edit',
      },
    });
    pending.set('req-edit', () => finishSuccess('edited\n[AGREE]'));
    return;
  }

  if (scenario === 'question') {
    emitInit();
    const questions = [
      {
        question: 'Which option do you pick?',
        header: 'Pick',
        multiSelect: false,
        options: [
          { label: 'Alpha', description: 'Choose Alpha.' },
          { label: 'Beta', description: 'Choose Beta.' },
        ],
      },
    ];
    emit({
      type: 'assistant',
      session_id: sessionId,
      message: {
        id: 'msg-q',
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'call_q',
            name: 'AskUserQuestion',
            input: { questions },
          },
        ],
      },
    });
    emit({
      type: 'control_request',
      request_id: 'req-q',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        display_name: 'AskUserQuestion',
        input: { questions },
        tool_use_id: 'call_q',
        requires_user_interaction: true,
      },
    });
    pending.set('req-q', (resp) => {
      if (resp.response?.response?.behavior === 'deny') {
        emit({
          type: 'user',
          session_id: sessionId,
          message: {
            role: 'user',
            content: [
              {
                tool_use_id: 'call_q',
                type: 'tool_result',
                content: 'The owner cancelled the question.',
                is_error: true,
              },
            ],
          },
        });
        finishSuccess('question cancelled\n[AGREE]');
        return;
      }
      const answers = resp.response?.response?.updatedInput?.answers || {};
      emit({
        type: 'user',
        session_id: sessionId,
        message: {
          role: 'user',
          content: [
            {
              tool_use_id: 'call_q',
              type: 'tool_result',
              content: 'Your questions have been answered: ' + JSON.stringify(answers),
              is_error: false,
            },
          ],
        },
      });
      finishSuccess('picked one\n[AGREE]');
    });
    return;
  }

  if (scenario === 'interrupt') {
    emitInit();
    emit({
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } },
    });
    return;
  }

  if (scenario === 'death-once' || scenario === 'death-restart-fail') {
    if (!resumed) {
      emitInit();
      emit({
        type: 'stream_event',
        session_id: sessionId,
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'before crash' } },
      });
      process.stderr.write('fatal boom\nline2\n');
      setTimeout(() => process.exit(1), 20);
      return;
    }
    if (scenario === 'death-restart-fail') {
      process.stderr.write('restart failed\n');
      setTimeout(() => process.exit(2), 10);
      return;
    }
    emitInit();
    finishSuccess('resumed ok\n[AGREE]');
    return;
  }
}

log('spawn');

if (scenario === 'exit-immediately') {
  process.stderr.write('not logged in\n');
  process.exit(1);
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
  if (msg.type === 'control_response') {
    const rid = msg.response?.request_id;
    const cb = pending.get(rid);
    if (cb) {
      pending.delete(rid);
      cb(msg);
    }
    return;
  }
  if (msg.type === 'control_request' && msg.request?.subtype === 'interrupt') {
    emit({
      type: 'control_response',
      response: { subtype: 'success', request_id: msg.request_id, response: { still_queued: [] } },
    });
    emit({
      type: 'assistant',
      session_id: sessionId,
      aborted: true,
      message: { id: 'msg-int', role: 'assistant', content: [{ type: 'text', text: 'partial' }] },
    });
    emit({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      result: 'interrupted',
      session_id: sessionId,
    });
    return;
  }
  if (msg.type === 'user') handleUser(msg);
});

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import readline from 'node:readline';
import type {
  AgentEvent,
  Connector,
  ModelConfig,
  Question,
  QuestionAnswer,
  TurnEmit,
  TurnOutcome,
  TurnRequest,
} from '../types.js';
import { editTargetPath } from '../auto-edits.js';
import { errorMessage, oneLine, summarizeApproval, summarizeTool } from '../util.js';

interface PendingApproval {
  toolName: string;
  input: Record<string, unknown>;
}

interface PendingQuestion {
  input: Record<string, unknown>;
  questions: Question[];
}

interface CurrentTurn {
  emit: TurnEmit;
  resolve: (outcome: TurnOutcome) => void;
  interrupted: boolean;
  textEmitted: boolean;
  /** UUID sent with our user message; Claude replays it before answering this turn. */
  uuid: string;
  /** True once the CLI has echoed our message back (--replay-user-messages). */
  acknowledged: boolean;
}

const CLAUDE_ARGS = [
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
];

export class ClaudeCodeConnector implements Connector {
  readonly name: string;
  private readonly model: ModelConfig;
  private readonly cwd: string;
  private child: ChildProcessWithoutNullStreams | null = null;
  private generation = 0;
  private sessionId: string | null = null;
  private stderrTail: string[] = [];
  private stopping = false;
  private currentTurn: CurrentTurn | null = null;
  private restartingTurn = false;
  private streamedSinceAssistant = false;
  private seenToolIds = new Set<string>();
  private pendingApprovals = new Map<string, PendingApproval>();
  private pendingQuestions = new Map<string, PendingQuestion>();
  private controlCounter = 0;
  private starting: Promise<void> | null = null;
  /** True while the CLI is running a turn it started on its own (e.g. a background task finished). */
  private unsolicitedActive = false;
  private unsolicitedWaiters: (() => void)[] = [];
  private preTurnInterrupted = false;
  /** UUIDs we sent with user messages, to recognize their replay echoes. */
  private knownUuids = new Set<string>();

  constructor(model: ModelConfig, cwd: string) {
    this.model = model;
    this.name = model.name;
    this.cwd = cwd;
  }

  private command(): string {
    return this.model.command || 'claude';
  }

  private isAlive(): boolean {
    return !!this.child && this.child.exitCode === null && !this.child.killed && !this.child.stdin.destroyed;
  }

  async start(): Promise<void> {
    if (this.isAlive()) return;
    // start() always begins a fresh session; a restart after a crash uses
    // --resume through sendTurn() instead.
    this.sessionId = null;
    await this.spawnProcess(false);
  }

  private spawnProcess(resume: boolean): Promise<void> {
    if (this.starting) return this.starting;
    this.starting = new Promise<void>((resolve, reject) => {
      const args = [...CLAUDE_ARGS];
      if (resume && this.sessionId) args.push('--resume', this.sessionId);
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(this.command(), args, {
          cwd: this.cwd,
          env: process.env,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        reject(new Error(`failed to start ${this.command()}: ${errorMessage(err)}`));
        return;
      }
      const gen = ++this.generation;
      this.stderrTail = [];
      this.stopping = false;
      let spawned = false;
      const onSpawn = () => {
        spawned = true;
        this.child = child;
        resolve();
      };
      const onEarlyError = (err: Error) => {
        if (!spawned) {
          if (this.child === child) this.child = null;
          reject(new Error(`failed to start ${this.command()}: ${err.message}`));
        }
      };
      child.once('spawn', onSpawn);
      child.once('error', onEarlyError);
      child.on('error', (err) => {
        if (spawned) this.stderrTail.push(`process error: ${err.message}`);
      });
      // An agent that exits at once (for example, not logged in) makes writes
      // to stdin fail with EPIPE; without these handlers the room crashes.
      child.stdin.on('error', (err) => {
        if (gen === this.generation) this.stderrTail.push(`stdin error: ${err.message}`);
      });
      child.stdout.on('error', () => undefined);
      child.stderr.on('error', () => undefined);

      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on('line', (line) => {
        if (gen !== this.generation) return;
        if (!line.trim()) return;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        this.onMessage(msg);
      });
      const errRl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
      errRl.on('line', (line) => {
        if (gen !== this.generation) return;
        if (line.trim()) this.stderrTail.push(line);
        if (this.stderrTail.length > 30) this.stderrTail.shift();
      });
      child.on('exit', (code, signal) => {
        if (gen !== this.generation) return;
        const wasStopping = this.stopping;
        const wasRestart = this.restartingTurn;
        this.child = null;
        this.restartingTurn = false;
        this.finishUnsolicited();
        if (wasStopping) return;
        const tail = this.stderrTail.slice(-6).join('\n');
        const why = signal ? `signal ${signal}` : `code ${code}`;
        const message = `${this.name} process exited (${why})${tail ? `\n${tail}` : ''}`;
        if (this.currentTurn) {
          const turn = this.currentTurn;
          this.currentTurn = null;
          turn.resolve({
            reason: 'error',
            error: message,
            unavailable: wasRestart,
          });
        }
      });
    }).finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private write(obj: unknown): boolean {
    if (!this.isAlive()) return false;
    try {
      this.child!.stdin.write(JSON.stringify(obj) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  private markUnsolicited(): void {
    if (this.currentTurn) return;
    this.unsolicitedActive = true;
  }

  /** Clear any unsolicited turn state and wake sendTurn() waiters. */
  private finishUnsolicited(): void {
    if (!this.unsolicitedActive) return;
    this.unsolicitedActive = false;
    const waiters = this.unsolicitedWaiters;
    this.unsolicitedWaiters = [];
    for (const resolve of waiters) resolve();
  }

  private waitForUnsolicited(): Promise<void> {
    if (!this.unsolicitedActive) return Promise.resolve();
    return new Promise<void>((resolve) => this.unsolicitedWaiters.push(resolve));
  }

  private emitText(text: string): void {
    if (!text || !this.currentTurn) return;
    this.currentTurn.textEmitted = true;
    this.currentTurn.emit({ type: 'text_delta', text });
  }

  private finishTurn(outcome: TurnOutcome): void {
    const turn = this.currentTurn;
    if (!turn) return;
    this.currentTurn = null;
    this.restartingTurn = false;
    this.pendingApprovals.clear();
    this.pendingQuestions.clear();
    turn.resolve(outcome);
  }

  private onMessage(msg: any): void {
    switch (msg?.type) {
      case 'system': {
        if (msg.subtype === 'init' && typeof msg.session_id === 'string') {
          this.sessionId = msg.session_id;
        } else if (msg.subtype === 'status' && msg.status === 'requesting') {
          this.markUnsolicited();
        }
        return;
      }
      case 'stream_event': {
        if (!this.currentTurn) {
          this.markUnsolicited();
          return;
        }
        if (!this.currentTurn.acknowledged) return;
        const ev = msg.event;
        if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
          this.streamedSinceAssistant = true;
          this.emitText(ev.delta.text);
        }
        return;
      }
      case 'assistant': {
        if (typeof msg.session_id === 'string') this.sessionId = msg.session_id;
        if (!this.currentTurn) {
          this.markUnsolicited();
          this.streamedSinceAssistant = false;
          return;
        }
        if (!this.currentTurn.acknowledged) return;
        const content = msg.message?.content;
        if (Array.isArray(content) && this.currentTurn) {
          for (const block of content) {
            if (!block || typeof block !== 'object') continue;
            if (block.type === 'text' && typeof block.text === 'string' && block.text) {
              if (!this.streamedSinceAssistant) this.emitText(block.text);
            } else if (block.type === 'tool_use') {
              const id = typeof block.id === 'string' ? block.id : '';
              if (id && this.seenToolIds.has(id)) continue;
              if (id) this.seenToolIds.add(id);
              this.currentTurn.emit({
                type: 'tool',
                summary: summarizeTool(String(block.name ?? 'tool'), block.input),
                toolUseId: id || undefined,
              });
            }
          }
        }
        this.streamedSinceAssistant = false;
        return;
      }
      case 'user': {
        if (typeof msg.session_id === 'string') this.sessionId = msg.session_id;
        // --replay-user-messages echoes our own message back, carrying the
        // uuid we sent, just before Claude answers it.
        if (typeof msg.uuid === 'string' && this.knownUuids.has(msg.uuid)) {
          if (this.currentTurn && this.currentTurn.uuid === msg.uuid) {
            this.currentTurn.acknowledged = true;
          }
          return;
        }
        if (!this.currentTurn) {
          this.markUnsolicited();
          return;
        }
        if (!this.currentTurn.acknowledged) return;
        const content = msg.message?.content;
        if (Array.isArray(content) && this.currentTurn) {
          for (const block of content) {
            if (block?.type === 'tool_result' && block.is_error) {
              this.currentTurn.emit({
                type: 'tool_error',
                text: oneLine(extractToolResultText(block.content) || 'tool failed'),
              });
            }
          }
        }
        return;
      }
      case 'control_request': {
        this.onControlRequest(msg);
        return;
      }
      case 'control_response': {
        // Responses to our interrupt request; no action needed.
        return;
      }
      case 'result': {
        if (typeof msg.session_id === 'string') this.sessionId = msg.session_id;
        const turn = this.currentTurn;
        if (!turn) {
          // A turn the CLI started on its own (e.g. a finished background
          // task) ended while idle; drop it instead of pairing it with the
          // owner's next message.
          this.finishUnsolicited();
          return;
        }
        if (!turn.acknowledged) {
          // A background turn's result that arrived after our prompt was
          // written but before Claude replayed our message: ignore it.
          return;
        }
        const wasRestart = this.restartingTurn;
        if (turn.interrupted) {
          this.finishTurn({ reason: 'interrupted' });
          return;
        }
        if (msg.is_error || (typeof msg.subtype === 'string' && msg.subtype !== 'success')) {
          const detail =
            (typeof msg.result === 'string' && msg.result.trim()) ||
            (Array.isArray(msg.errors) && msg.errors.join('; ')) ||
            msg.subtype ||
            'turn failed';
          this.finishTurn({ reason: 'error', error: oneLine(String(detail), 500), unavailable: wasRestart });
          return;
        }
        if (!turn.textEmitted && typeof msg.result === 'string' && msg.result.trim()) {
          this.emitText(msg.result);
        }
        this.finishTurn({ reason: 'completed' });
        return;
      }
      default:
        return;
    }
  }

  private onControlRequest(msg: any): void {
    const requestId = String(msg.request_id ?? '');
    const req = msg.request ?? {};
    if (!this.currentTurn || !this.currentTurn.acknowledged) {
      // Approvals/questions from a turn the CLI started on its own (or from a
      // background turn that finished just as our message went out) cannot be
      // shown in the room; deny them so that turn can finish instead of
      // blocking the next request.
      if (requestId) {
        this.write({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: requestId,
            response: {
              behavior: 'deny',
              message: 'collab: no active turn; background requests are denied.',
            },
          },
        });
      }
      return;
    }
    if (req.subtype !== 'can_use_tool') {
      if (requestId) {
        this.write({
          type: 'control_response',
          response: { subtype: 'error', request_id: requestId, error: `unsupported control request: ${req.subtype}` },
        });
      }
      return;
    }
    const toolName = String(req.tool_name ?? req.display_name ?? 'tool');
    const input = (req.input && typeof req.input === 'object' ? req.input : {}) as Record<string, unknown>;
    if (toolName === 'AskUserQuestion' && Array.isArray(input.questions)) {
      const questions: Question[] = input.questions.map((raw: any, i: number) => ({
        id: raw?.id !== undefined ? String(raw.id) : String(i),
        header: typeof raw?.header === 'string' ? raw.header : undefined,
        question: typeof raw?.question === 'string' ? raw.question : 'Question',
        detail: typeof raw?.detail === 'string' ? raw.detail : undefined,
        options: Array.isArray(raw?.options)
          ? raw.options.map((o: any) => ({
              label: String(o?.label ?? ''),
              description: typeof o?.description === 'string' ? o.description : undefined,
            }))
          : undefined,
        multiSelect: Boolean(raw?.multiSelect),
      }));
      this.pendingQuestions.set(requestId, { input, questions });
      this.currentTurn?.emit({ type: 'question', questionId: requestId, questions });
      return;
    }
    this.pendingApprovals.set(requestId, { toolName, input });
    this.currentTurn?.emit({
      type: 'approval',
      approvalId: requestId,
      summary: summarizeApproval(toolName, input),
      toolUseId:
        typeof req.tool_use_id === 'string' && req.tool_use_id ? req.tool_use_id : undefined,
      // tool_name only: display_name is a label, not proof of which tool runs.
      editPath: editTargetPath(String(req.tool_name ?? ''), input),
    });
  }

  async sendTurn(request: TurnRequest, emit: TurnEmit): Promise<TurnOutcome> {
    if (this.currentTurn) {
      return { reason: 'error', error: `${this.name} is already running a turn` };
    }
    this.preTurnInterrupted = false;
    if (this.unsolicitedActive) {
      // Let a background turn finish before sending the owner's message;
      // otherwise its result would resolve this turn and everything would
      // shift one reply behind.
      const waitGeneration = this.generation;
      await this.waitForUnsolicited();
      if (this.preTurnInterrupted) {
        this.preTurnInterrupted = false;
        return { reason: 'interrupted' };
      }
      if (this.generation !== waitGeneration) return { reason: 'interrupted' };
    }
    let restart = false;
    if (!this.isAlive()) {
      restart = true;
      try {
        await this.spawnProcess(true);
      } catch (err) {
        return { reason: 'error', error: errorMessage(err), unavailable: true };
      }
    }
    this.restartingTurn = restart;
    this.streamedSinceAssistant = false;
    this.seenToolIds.clear();
    const uuid = randomUUID();
    this.knownUuids.add(uuid);
    if (this.knownUuids.size > 100) {
      const oldest = this.knownUuids.values().next().value;
      if (oldest !== undefined) this.knownUuids.delete(oldest);
    }
    const outcome = await new Promise<TurnOutcome>((resolve) => {
      this.currentTurn = {
        emit,
        resolve,
        interrupted: false,
        textEmitted: false,
        uuid,
        acknowledged: false,
      };
      const ok = this.write({
        type: 'user',
        uuid,
        message: { role: 'user', content: [{ type: 'text', text: request.prompt }] },
        parent_tool_use_id: null,
        session_id: this.sessionId ?? '',
      });
      if (!ok) {
        this.currentTurn = null;
        resolve({ reason: 'error', error: `${this.name} stdin is not writable`, unavailable: restart });
      }
    });
    return outcome;
  }

  async interrupt(): Promise<void> {
    const turn = this.currentTurn;
    if (!turn) {
      // The turn is still waiting for a background turn before its prompt is
      // sent; wake it so the engine can stop.
      this.preTurnInterrupted = true;
      this.finishUnsolicited();
      return;
    }
    if (turn) turn.interrupted = true;
    // Refuse tools/questions waiting for the owner so nothing slips through after Esc.
    for (const id of [...this.pendingApprovals.keys()]) {
      this.write({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: id,
          response: { behavior: 'deny', message: 'Interrupted by the owner in collab.' },
        },
      });
    }
    this.pendingApprovals.clear();
    for (const id of [...this.pendingQuestions.keys()]) {
      this.write({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: id,
          response: { behavior: 'deny', message: 'Interrupted by the owner in collab.' },
        },
      });
    }
    this.pendingQuestions.clear();
    if (this.isAlive()) {
      this.write({
        type: 'control_request',
        request_id: `interrupt-${++this.controlCounter}`,
        request: { subtype: 'interrupt' },
      });
    }
  }

  async answerApproval(approvalId: string, allowed: boolean): Promise<void> {
    const pending = this.pendingApprovals.get(approvalId);
    if (!pending) return;
    this.pendingApprovals.delete(approvalId);
    const response = allowed
      ? {
          behavior: 'allow',
          updatedInput: pending.input,
        }
      : {
          behavior: 'deny',
          message: 'The owner denied this tool call in collab.',
        };
    this.write({
      type: 'control_response',
      response: { subtype: 'success', request_id: approvalId, response },
    });
  }

  async answerQuestion(questionId: string, answers: QuestionAnswer[]): Promise<void> {
    const pending = this.pendingQuestions.get(questionId);
    if (!pending) return;
    this.pendingQuestions.delete(questionId);
    const rawQuestions = Array.isArray(pending.input.questions) ? (pending.input.questions as any[]) : [];
    const answerMap: Record<string, string> = {};
    rawQuestions.forEach((q: any, i: number) => {
      const answer =
        answers.find((a) => a.id !== undefined && a.id === String(q?.id ?? i)) ?? answers[i] ?? answers[0];
      let value = '';
      if (answer) {
        if (answer.selected.length > 0) value = answer.selected.join(', ');
        else value = answer.custom ?? '';
      }
      const key = typeof q?.question === 'string' ? q.question : `Question ${i + 1}`;
      answerMap[key] = value;
    });
    this.write({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: questionId,
        response: {
          behavior: 'allow',
          updatedInput: { ...pending.input, answers: answerMap },
        },
      },
    });
  }

  async cancelQuestion(questionId: string): Promise<void> {
    const pending = this.pendingQuestions.get(questionId);
    if (!pending) return;
    this.pendingQuestions.delete(questionId);
    this.write({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: questionId,
        response: {
          behavior: 'deny',
          message: 'The owner cancelled the question in collab.',
        },
      },
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const child = this.child;
    this.child = null;
    this.generation++;
    this.finishUnsolicited();
    this.preTurnInterrupted = false;
    this.knownUuids.clear();
    if (this.currentTurn) {
      const turn = this.currentTurn;
      this.currentTurn = null;
      turn.resolve({ reason: 'interrupted' });
    }
    this.pendingApprovals.clear();
    this.pendingQuestions.clear();
    if (child && child.exitCode === null) {
      try {
        child.stdin.end();
      } catch {
        /* ignore */
      }
      try {
        child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            if (child.exitCode === null) child.kill('SIGKILL');
          } catch {
            /* ignore */
          }
          resolve();
        }, 600);
        timer.unref?.();
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }
}

function extractToolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b: any) => (b && typeof b === 'object' && typeof b.text === 'string' ? b.text : ''))
      .filter(Boolean)
      .join(' ');
  }
  return '';
}

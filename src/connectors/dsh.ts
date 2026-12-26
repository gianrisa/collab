import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import readline from 'node:readline';
import type {
  Connector,
  ModelConfig,
  Question,
  QuestionAnswer,
  TurnEmit,
  TurnOutcome,
  TurnRequest,
} from '../types.js';
import { errorMessage, oneLine, summarizeApproval, summarizeTool } from '../util.js';

const DEFAULT_PROVIDER = 'deepseek-shared';
const DEFAULT_MODEL = 'DeepSeek-4.1-Flash-1017-BRRR';

interface PendingRpc {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
}

interface CurrentTurn {
  emit: TurnEmit;
  resolve: (outcome: TurnOutcome) => void;
  interrupted: boolean;
  textEmitted: boolean;
}

interface PendingApproval {
  rpcId: number | string;
}

interface PendingQuestion {
  rpcId: number | string;
  requestId: string;
  questions: Question[];
}

export class DshConnector implements Connector {
  readonly name: string;
  private readonly model: ModelConfig;
  private readonly cwd: string;
  private child: ChildProcessWithoutNullStreams | null = null;
  private generation = 0;
  private rpcId = 0;
  private pending = new Map<number, PendingRpc>();
  private sessionId: string | null = null;
  private stderrTail: string[] = [];
  private currentTurn: CurrentTurn | null = null;
  private restartingTurn = false;
  private interrupting = false;
  private stopping = false;
  private pendingApprovals = new Map<string, PendingApproval>();
  private pendingQuestions = new Map<string, PendingQuestion>();
  private callSummaries = new Map<string, string>();
  private callApprovalSummaries = new Map<string, string>();
  private lastCallSummary: string | null = null;
  private lastApprovalSummary: string | null = null;
  private starting: Promise<void> | null = null;
  private exchangeApprovalCounter = 0;

  constructor(model: ModelConfig, cwd: string) {
    this.model = model;
    this.name = model.name;
    this.cwd = cwd;
  }

  private command(): string {
    return this.model.command || 'dsh';
  }

  private provider(): string {
    return process.env.COLLAB_DSH_PROVIDER || process.env.DSH_TUI_PROVIDER || DEFAULT_PROVIDER;
  }

  private modelName(): string {
    return this.model.model || process.env.COLLAB_DSH_MODEL || process.env.DSH_TUI_MODEL || DEFAULT_MODEL;
  }

  private isAlive(): boolean {
    return !!this.child && this.child.exitCode === null && !this.child.killed && !this.child.stdin.destroyed;
  }

  async start(): Promise<void> {
    if (this.isAlive()) return;
    await this.spawnAndInitialize(false);
  }

  private spawnProcess(): Promise<void> {
    if (this.starting) return this.starting;
    this.starting = new Promise<void>((resolve, reject) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(this.command(), ['--profile', 'sdk'], {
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
      this.interrupting = false;
      this.restartingTurn = false;
      let spawned = false;
      child.once('spawn', () => {
        spawned = true;
        this.child = child;
        resolve();
      });
      child.once('error', (err) => {
        if (!spawned) {
          if (this.child === child) this.child = null;
          reject(new Error(`failed to start ${this.command()}: ${err.message}`));
        }
      });
      child.on('error', (err) => {
        if (spawned) this.stderrTail.push(`process error: ${err.message}`);
      });
      // A runtime that exits at once makes writes to stdin fail with EPIPE;
      // without these handlers the room crashes.
      child.stdin.on('error', (err) => {
        if (gen === this.generation) this.stderrTail.push(`stdin error: ${err.message}`);
      });
      child.stdout.on('error', () => undefined);
      child.stderr.on('error', () => undefined);

      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on('line', (line) => {
        if (gen !== this.generation || !line.trim()) return;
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
        if (this.stderrTail.length > 40) this.stderrTail.shift();
      });
      child.on('exit', (code, signal) => {
        if (gen !== this.generation) return;
        const wasStopping = this.stopping;
        const wasInterrupting = this.interrupting;
        const wasRestart = this.restartingTurn;
        this.child = null;
        this.interrupting = false;
        this.restartingTurn = false;
        for (const [id, p] of this.pending) {
          this.pending.delete(id);
          if (p.timer) clearTimeout(p.timer);
          p.reject(new Error('dsh runtime exited'));
        }
        if (wasStopping) return;
        const turn = this.currentTurn;
        if (turn) {
          this.currentTurn = null;
          if (wasInterrupting) {
            turn.resolve({ reason: 'interrupted' });
          } else {
            const tail = this.stderrTail.slice(-6).join('\n');
            const why = signal ? `signal ${signal}` : `code ${code}`;
            turn.resolve({
              reason: 'error',
              error: `${this.name} runtime exited (${why})${tail ? `\n${tail}` : ''}`,
              unavailable: wasRestart,
            });
          }
        }
      });
    }).finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async spawnAndInitialize(resume: boolean): Promise<void> {
    if (!this.isAlive()) {
      await this.spawnProcess();
    }
    this.initializeRpc();
    try {
      await this.request(
        'initialize',
        {
          cwd: this.cwd,
          provider: this.provider(),
          model: this.modelName(),
          approvalRequests: true,
          capabilities: { userQuestions: true },
        },
        60000,
      );
      if (resume && this.sessionId) {
        await this.request('session/resume', { sessionId: this.sessionId }, 60000);
      } else if (!resume || !this.sessionId) {
        this.sessionId = `session-${randomUUID()}`;
      }
    } catch (err) {
      await this.killProcess();
      throw err;
    }
  }

  private initializeRpc(): void {
    this.pending.clear();
    this.pendingApprovals.clear();
    this.pendingQuestions.clear();
    this.callSummaries.clear();
    this.callApprovalSummaries.clear();
    this.lastCallSummary = null;
    this.lastApprovalSummary = null;
    this.rpcId = 0;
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

  private request(method: string, params: unknown, timeoutMs = 0): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = ++this.rpcId;
      const entry: PendingRpc = { resolve, reject };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (this.pending.has(id)) {
            this.pending.delete(id);
            reject(new Error(`${method} timed out after ${timeoutMs}ms`));
          }
        }, timeoutMs);
        entry.timer.unref?.();
      }
      this.pending.set(id, entry);
      const ok = this.write({
        jsonrpc: '2.0',
        id,
        method,
        ...(params === undefined ? {} : { params }),
      });
      if (!ok) {
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        reject(new Error('dsh runtime is not connected'));
      }
    });
  }

  private respond(id: number | string, result: unknown): void {
    this.write({ jsonrpc: '2.0', id, result });
  }

  private respondError(id: number | string, code: number, message: string): void {
    this.write({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private onMessage(msg: any): void {
    if (msg.id !== undefined && msg.method) {
      this.onServerRequest(msg);
      return;
    }
    if (msg.id !== undefined) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.error) pending.reject(new Error(msg.error.message || `RPC error ${msg.error.code}`));
      else pending.resolve(msg.result);
      return;
    }
    if (typeof msg.method === 'string') this.onNotification(msg.method, msg.params || {});
  }

  private onServerRequest(msg: any): void {
    if (msg.method === 'approval/request') {
      const p = msg.params || {};
      const toolName = String(p.toolName ?? 'tool');
      let summary =
        p.callId !== undefined ? this.callApprovalSummaries.get(String(p.callId)) : undefined;
      if (!summary) summary = this.lastApprovalSummary ?? undefined;
      if (!summary) {
        summary = p.reason ? `${toolName}: ${oneLine(String(p.reason), 200)}` : toolName;
      } else if (p.reason && !summary.includes(String(p.reason))) {
        summary = `${summary} (${oneLine(String(p.reason), 120)})`;
      }
      const approvalId = `dsh-${++this.exchangeApprovalCounter}`;
      this.pendingApprovals.set(approvalId, { rpcId: msg.id });
      this.currentTurn?.emit({
        type: 'approval',
        approvalId,
        summary,
        toolUseId: p.callId !== undefined ? String(p.callId) : undefined,
      });
      return;
    }
    if (msg.method === 'user-question/ask') {
      const p = msg.params || {};
      const requestId = String(p.requestId ?? `dsh-question-${++this.exchangeApprovalCounter}`);
      const rawQuestions = Array.isArray(p.questions) ? p.questions : [];
      const questions: Question[] = rawQuestions.map((raw: any, i: number) => ({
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
      this.pendingQuestions.set(requestId, { rpcId: msg.id, requestId, questions });
      this.currentTurn?.emit({ type: 'question', questionId: requestId, questions });
      return;
    }
    this.respondError(msg.id, -32601, `Method not found: ${msg.method}`);
  }

  private onNotification(method: string, params: any): void {
    switch (method) {
      case 'session.event':
        if (params.event) this.onSessionEvent(params.event);
        return;
      case 'session.query.completed': {
        const turn = this.currentTurn;
        if (turn && !turn.textEmitted && typeof params.finalResponse === 'string' && params.finalResponse.trim()) {
          turn.textEmitted = true;
          turn.emit({ type: 'text_delta', text: params.finalResponse.trim() });
        }
        return;
      }
      case 'user-question.cancelled': {
        const requestId = String(params.requestId ?? '');
        if (this.pendingQuestions.has(requestId)) {
          this.pendingQuestions.delete(requestId);
          this.currentTurn?.emit({ type: 'question_cancelled', questionId: requestId });
        }
        return;
      }
      default:
        return;
    }
  }

  private onSessionEvent(ev: any): void {
    const d = ev?.data || {};
    switch (ev?.type) {
      case 'assistant/message': {
        const blocks = d.message?.content;
        if (Array.isArray(blocks) && this.currentTurn) {
          for (const b of blocks) {
            if (b?.type === 'text' && typeof b.text === 'string' && b.text) {
              this.currentTurn.textEmitted = true;
              this.currentTurn.emit({ type: 'text_delta', text: b.text });
            }
          }
        }
        return;
      }
      case 'tool/call': {
        let parsed: unknown = undefined;
        try {
          parsed = d.arguments ? JSON.parse(String(d.arguments)) : undefined;
        } catch {
          parsed = { raw: String(d.arguments ?? '') };
        }
        const summary = summarizeTool(String(d.name ?? 'tool'), parsed);
        const approvalSummary = summarizeApproval(String(d.name ?? 'tool'), parsed);
        if (d.callId !== undefined) {
          this.callSummaries.set(String(d.callId), summary);
          this.callApprovalSummaries.set(String(d.callId), approvalSummary);
        }
        this.lastCallSummary = summary;
        this.lastApprovalSummary = approvalSummary;
        this.currentTurn?.emit({
          type: 'tool',
          summary,
          toolUseId: d.callId !== undefined ? String(d.callId) : undefined,
        });
        return;
      }
      case 'tool/result': {
        const msg = d.message || {};
        const failed = !!msg.isError || !!d.error;
        if (failed && this.currentTurn) {
          const text = flattenBlocks(msg.content).trim();
          const detail = d.error?.reason || d.error?.code || text || 'tool failed';
          this.currentTurn.emit({ type: 'tool_error', text: oneLine(String(detail)) });
        }
        return;
      }
      case 'turn/end': {
        const turn = this.currentTurn;
        if (!turn) return;
        this.currentTurn = null;
        const wasRestart = this.restartingTurn;
        this.restartingTurn = false;
        if (turn.interrupted) {
          turn.resolve({ reason: 'interrupted' });
          return;
        }
        const reason = d.reason || {};
        if (reason.kind === 'error') {
          const err = reason.error || {};
          const detail = `${err.message || 'turn failed'}${err.code ? ` [${err.code}]` : ''}`;
          turn.resolve({ reason: 'error', error: oneLine(detail, 500), unavailable: wasRestart });
        } else if (reason.kind === 'aborted') {
          turn.resolve({ reason: 'interrupted' });
        } else {
          turn.resolve({ reason: 'completed' });
        }
        return;
      }
      default:
        return;
    }
  }

  async sendTurn(request: TurnRequest, emit: TurnEmit): Promise<TurnOutcome> {
    if (this.currentTurn) return { reason: 'error', error: `${this.name} is already running a turn` };
    let restart = false;
    if (!this.isAlive()) {
      restart = true;
      try {
        await this.spawnAndInitialize(true);
      } catch (err) {
        return { reason: 'error', error: errorMessage(err), unavailable: true };
      }
    }
    if (!this.sessionId) {
      return { reason: 'error', error: `${this.name} has no session`, unavailable: true };
    }
    this.restartingTurn = restart;
    this.interrupting = false;
    const outcome = await new Promise<TurnOutcome>((resolve) => {
      this.currentTurn = { emit, resolve, interrupted: false, textEmitted: false };
      const params: Record<string, unknown> = {
        sessionId: this.sessionId,
        contentBlocks: [{ type: 'text', text: request.prompt }],
      };
      try {
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (tz && (tz === 'UTC' || tz.includes('/'))) params.timeZone = tz;
      } catch {
        /* ignore */
      }
      this.request('session/query', params).catch((err) => {
        const turn = this.currentTurn;
        if (!turn) return;
        this.currentTurn = null;
        const wasRestart = this.restartingTurn;
        this.restartingTurn = false;
        turn.resolve({ reason: 'error', error: errorMessage(err), unavailable: wasRestart });
      });
    });
    return outcome;
  }

  async interrupt(): Promise<void> {
    const turn = this.currentTurn;
    if (turn) turn.interrupted = true;
    this.interrupting = true;
    for (const [, pending] of this.pendingApprovals) {
      this.respond(pending.rpcId, { outcome: 'cancelled' });
    }
    this.pendingApprovals.clear();
    for (const [, pending] of this.pendingQuestions) {
      this.respond(pending.rpcId, { cancelled: true });
    }
    this.pendingQuestions.clear();
    // dsh has no interrupt method: stop the process; the next turn restarts it
    // and resumes the session.
    await this.killProcess();
  }

  private async killProcess(): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null) return;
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

  async answerApproval(approvalId: string, allowed: boolean): Promise<void> {
    const pending = this.pendingApprovals.get(approvalId);
    if (!pending) return;
    this.pendingApprovals.delete(approvalId);
    this.respond(pending.rpcId, { outcome: allowed ? 'allowed-once' : 'rejected' });
  }

  async answerQuestion(questionId: string, answers: QuestionAnswer[]): Promise<void> {
    const pending = this.pendingQuestions.get(questionId);
    if (!pending) return;
    this.pendingQuestions.delete(questionId);
    const out = pending.questions.map((q, i) => {
      const answer =
        answers.find((a) => a.id !== undefined && a.id === String(q.id ?? i)) ?? answers[i] ?? answers[0];
      const item: Record<string, unknown> = {
        id: String(q.id ?? i),
        selected: answer?.selected ?? [],
      };
      if (answer?.custom !== undefined && answer.custom !== '') item.custom = answer.custom;
      return item;
    });
    this.respond(pending.rpcId, { answers: out });
  }

  async cancelQuestion(questionId: string): Promise<void> {
    const pending = this.pendingQuestions.get(questionId);
    if (!pending) return;
    this.pendingQuestions.delete(questionId);
    this.respond(pending.rpcId, { cancelled: true });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.generation++;
    const turn = this.currentTurn;
    if (turn) {
      this.currentTurn = null;
      turn.resolve({ reason: 'interrupted' });
    }
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error('dsh connector stopped'));
    }
    this.pending.clear();
    this.pendingApprovals.clear();
    this.pendingQuestions.clear();
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null) {
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++this.rpcId, method: 'shutdown' }) + '\n');
      } catch {
        /* ignore */
      }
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

function flattenBlocks(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b: any) => (b && typeof b === 'object' && typeof b.text === 'string' ? b.text : ''))
      .filter(Boolean)
      .join(' ');
  }
  return '';
}

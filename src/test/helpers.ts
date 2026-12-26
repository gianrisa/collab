import type {
  Connector,
  ModelConfig,
  TurnEmit,
  TurnOutcome,
  TurnRequest,
  QuestionAnswer,
} from '../types.js';

export interface TurnCtx {
  connector: FakeConnector;
  req: TurnRequest;
  emit: TurnEmit;
  resolve: (outcome: TurnOutcome) => void;
  turnIndex: number;
}

export type TurnHandler = (ctx: TurnCtx) => void;

export interface FakeOptions {
  startImpl?: () => Promise<void>;
  interrupted?: boolean;
}

export class FakeConnector implements Connector {
  readonly name: string;
  readonly handler?: TurnHandler | TurnHandler[];
  readonly startImpl?: () => Promise<void>;
  calls: TurnRequest[] = [];
  startCalls = 0;
  stopCalls = 0;
  interrupted = 0;
  approvals: { id: string; allowed: boolean }[] = [];
  questions: { id: string; answers: QuestionAnswer[] }[] = [];
  cancelledQuestions: string[] = [];
  onApproval?: (id: string, allowed: boolean) => void;
  onQuestion?: (id: string, answers: QuestionAnswer[]) => void;
  onCancelQuestion?: (id: string) => void;
  onInterrupt?: () => void;
  current: {
    req: TurnRequest;
    emit: TurnEmit;
    resolve: (outcome: TurnOutcome) => void;
    turnIndex: number;
  } | null = null;

  constructor(name: string, handler?: TurnHandler | TurnHandler[], options: FakeOptions = {}) {
    this.name = name;
    this.handler = handler;
    this.startImpl = options.startImpl;
  }

  async start(): Promise<void> {
    this.startCalls += 1;
    if (this.startImpl) await this.startImpl();
  }

  sendTurn(req: TurnRequest, emit: TurnEmit): Promise<TurnOutcome> {
    const turnIndex = this.calls.length;
    this.calls.push(req);
    return new Promise<TurnOutcome>((resolve) => {
      const done = (outcome: TurnOutcome) => {
        if (this.current && this.current.turnIndex === turnIndex) this.current = null;
        resolve(outcome);
      };
      this.current = { req, emit, resolve: done, turnIndex };
      const h = Array.isArray(this.handler)
        ? this.handler[turnIndex]
        : this.handler
          ? this.handler
          : undefined;
      if (!h) {
        done({ reason: 'error', error: `${this.name}: no scripted turn for ${turnIndex}` });
        return;
      }
      try {
        h({ connector: this, req, emit, resolve: done, turnIndex });
      } catch (err) {
        done({ reason: 'error', error: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  async interrupt(): Promise<void> {
    this.interrupted += 1;
    if (this.onInterrupt) {
      this.onInterrupt();
      return;
    }
    if (this.current) {
      this.current.resolve({ reason: 'interrupted' });
    }
  }

  async answerApproval(approvalId: string, allowed: boolean): Promise<void> {
    this.approvals.push({ id: approvalId, allowed });
    this.onApproval?.(approvalId, allowed);
  }

  async answerQuestion(questionId: string, answers: QuestionAnswer[]): Promise<void> {
    this.questions.push({ id: questionId, answers });
    this.onQuestion?.(questionId, answers);
  }

  async cancelQuestion(questionId: string): Promise<void> {
    this.cancelledQuestions.push(questionId);
    this.onCancelQuestion?.(questionId);
  }

  async stop(): Promise<void> {
    this.stopCalls += 1;
    if (this.current) this.current.resolve({ reason: 'interrupted' });
  }
}

export function reply(text: string): TurnHandler {
  return ({ emit, resolve }) => {
    if (text) emit({ type: 'text_delta', text });
    resolve({ reason: 'completed' });
  };
}

export function replyChunks(chunks: string[]): TurnHandler {
  return ({ emit, resolve }) => {
    for (const c of chunks) emit({ type: 'text_delta', text: c });
    resolve({ reason: 'completed' });
  };
}

export function modelConfig(name: string, overrides: Partial<ModelConfig> = {}): ModelConfig {
  return { name, type: 'openai', baseUrl: 'http://x', model: 'm', ...overrides };
}

export async function waitFor(
  condition: () => boolean,
  message = 'condition not met in time',
  timeoutMs = 2000,
): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error(message);
    await new Promise((r) => setTimeout(r, 5));
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

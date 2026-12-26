import type {
  Connector,
  ModelConfig,
  QuestionAnswer,
  TurnEmit,
  TurnOutcome,
  TurnRequest,
} from '../types.js';
import { errorMessage, formatHistoryItem } from '../util.js';

class ContextFullError extends Error {}

class RetryableError extends Error {}

export class OpenAIConnector implements Connector {
  readonly name: string;
  private readonly model: ModelConfig;
  private controller: AbortController | null = null;
  private interrupted = false;
  private stopping = false;

  constructor(model: ModelConfig, _cwd: string) {
    this.model = model;
    this.name = model.name;
  }

  private baseUrl(): string {
    return (this.model.baseUrl || '').replace(/\/+$/, '');
  }

  private apiKey(): string | undefined {
    if (!this.model.apiKeyEnv) return undefined;
    return process.env[this.model.apiKeyEnv];
  }

  async start(): Promise<void> {
    if (!this.model.baseUrl) throw new Error(`${this.name}: baseUrl is not configured`);
    if (!this.model.model) throw new Error(`${this.name}: model is not configured`);
    if (this.model.apiKeyEnv && !process.env[this.model.apiKeyEnv]) {
      throw new Error(`${this.name}: environment variable ${this.model.apiKeyEnv} is not set`);
    }
  }

  async sendTurn(request: TurnRequest, emit: TurnEmit): Promise<TurnOutcome> {
    let history = request.history.slice();
    let transientRetryUsed = false;
    this.interrupted = false;
    this.stopping = false;
    while (true) {
      try {
        await this.streamOnce(request.intro, history, emit);
        return { reason: 'completed' };
      } catch (err) {
        if (this.interrupted || this.stopping) return { reason: 'interrupted' };
        if (err instanceof ContextFullError) {
          if (history.length > 1) {
            history = history.slice(1);
            continue;
          }
          return { reason: 'error', error: oneLineError(errorMessage(err)) };
        }
        if (err instanceof RetryableError && !transientRetryUsed) {
          transientRetryUsed = true;
          await new Promise((r) => setTimeout(r, 250));
          if (this.interrupted || this.stopping) return { reason: 'interrupted' };
          continue;
        }
        return { reason: 'error', error: oneLineError(errorMessage(err)) };
      }
    }
  }

  private async streamOnce(intro: string, history: TurnRequest['history'], emit: TurnEmit): Promise<void> {
    const controller = new AbortController();
    this.controller = controller;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    const key = this.apiKey();
    if (key) headers.authorization = `Bearer ${key}`;
    const messages = [
      { role: 'system', content: intro },
      ...history.map((h) => ({ role: 'user', content: formatHistoryItem(h) })),
    ];
    let response: Response;
    let emitted = false;
    const wrappedEmit: TurnEmit = (ev) => {
      if (ev.type === 'text_delta' && ev.text) emitted = true;
      emit(ev);
    };
    try {
      response = await fetch(`${this.baseUrl()}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: this.model.model,
          messages,
          stream: true,
        }),
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted) throw err;
      throw new RetryableError(`request failed: ${errorMessage(err)}`);
    }
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      const message = `HTTP ${response.status}${body ? `: ${body.slice(0, 500)}` : ''}`;
      if (isContextFull(response.status, body)) throw new ContextFullError(message);
      if (response.status === 408 || response.status === 429 || response.status >= 500) {
        throw new RetryableError(message);
      }
      throw new Error(message);
    }
    const contentType = response.headers.get('content-type') || '';
    if (!response.body || contentType.includes('application/json')) {
      const text = await response.text();
      const content = extractNonStreamContent(text);
      if (content) wrappedEmit({ type: 'text_delta', text: content });
      return;
    }
    try {
      await this.readSse(response.body, wrappedEmit);
    } catch (err) {
      if (controller.signal.aborted) throw err;
      if (!emitted) throw new RetryableError(`stream failed: ${errorMessage(err)}`);
      throw err;
    } finally {
      if (this.controller === controller) this.controller = null;
    }
  }

  private async readSse(body: ReadableStream<Uint8Array>, emit: TurnEmit): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let done = false;
    try {
      while (!done) {
        const { value, done: streamDone } = await reader.read();
        if (streamDone) break;
        buffer += decoder.decode(value, { stream: true });
        // Process complete lines; SSE events are separated by blank lines, and
        // each data line is JSON.
        let newlineIndex: number;
        while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
          buffer = buffer.slice(newlineIndex + 1);
          if (this.processSseLine(line, emit)) {
            done = true;
            break;
          }
        }
      }
      if (!done && buffer.trim()) {
        const rest = buffer.split('\n');
        for (const line of rest) {
          if (this.processSseLine(line.replace(/\r$/, ''), emit)) break;
        }
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
    }
  }

  private processSseLine(line: string, emit: TurnEmit): boolean {
    if (!line.startsWith('data:')) return false;
    const data = line.slice(5).trim();
    if (!data) return false;
    if (data === '[DONE]') return true;
    let parsed: any;
    try {
      parsed = JSON.parse(data);
    } catch {
      return false;
    }
    if (parsed.error) {
      const message = typeof parsed.error === 'string' ? parsed.error : parsed.error.message || 'API error';
      if (/context length|maximum context|too many tokens|context_window/i.test(message)) {
        throw new ContextFullError(message);
      }
      throw new Error(message);
    }
    const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : undefined;
    const content = choice?.delta?.content;
    if (typeof content === 'string' && content) emit({ type: 'text_delta', text: content });
    else if (typeof choice?.message?.content === 'string' && choice.message.content) {
      emit({ type: 'text_delta', text: choice.message.content });
    }
    return false;
  }

  async interrupt(): Promise<void> {
    this.interrupted = true;
    try {
      this.controller?.abort();
    } catch {
      /* ignore */
    }
  }

  async answerApproval(_approvalId: string, _allowed: boolean): Promise<void> {
    /* chat-only connector has no tools */
  }

  async answerQuestion(_questionId: string, _answers: QuestionAnswer[]): Promise<void> {
    /* chat-only connector asks no questions */
  }

  async cancelQuestion(_questionId: string): Promise<void> {
    /* chat-only connector asks no questions */
  }

  async stop(): Promise<void> {
    this.stopping = true;
    try {
      this.controller?.abort();
    } catch {
      /* ignore */
    }
    this.controller = null;
  }
}

function isContextFull(status: number, body: string): boolean {
  if (status !== 400 && status !== 413) return false;
  return /context[ _-]?(length|window)|maximum context|too many tokens|token limit|prompt is too long|reduce the length/i.test(
    body,
  );
}

function extractNonStreamContent(text: string): string {
  try {
    const parsed = JSON.parse(text);
    const content = parsed?.choices?.[0]?.message?.content;
    return typeof content === 'string' ? content : '';
  } catch {
    return '';
  }
}

function oneLineError(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 500);
}

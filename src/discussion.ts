import { randomBytes } from 'node:crypto';
import { createConnector } from './connectors/index.js';
import { autoEditsBlockedReason, isSafeProjectEdit } from './auto-edits.js';
import { MemoryStorage, Storage, type EntryStore } from './storage.js';
import { loadProjectInstructions, type ProjectInstructions } from './instructions.js';
import { buildHelperIntroduction, buildIntroduction } from './prompt.js';
import type {
  AgentEvent,
  AgreementMark,
  AnswerEntry,
  ApprovalEntry,
  AssistantEntry,
  AutoMode,
  ChatEntry,
  Config,
  Connector,
  ErrorEntry,
  HelperState,
  HistoryItem,
  InfoEntry,
  ModelConfig,
  ModelState,
  ModelStatus,
  PendingApproval,
  PendingQuestion,
  Question,
  QuestionAnswer,
  QuestionEntry,
  RequestSource,
  RoomState,
  ToolEntry,
  TurnEmit,
  TurnOutcome,
  TurnRequest,
  UserEntry,
} from './types.js';
import { errorMessage, formatDuration, formatHistoryItem, oneLine, parseAgreementTag } from './util.js';

interface InternalModel {
  config: ModelConfig;
  name: string;
  connector: Connector;
  enabled: boolean;
  available: boolean;
  status: ModelStatus;
  detail?: string;
  started: boolean;
  firstTurnDone: boolean;
  lastDelivered: number;
  lastError?: string;
}

interface DiscussionState {
  mode: 'discussion' | 'mention';
  participants: string[];
  pointer: number;
  planIndex: number;
  turns: number;
  turnLimit: number;
  stances: Map<string, AgreementMark>;
  lastSpokeSeq: Map<string, number>;
  lastContinueSeq: number;
  nextSpeakerOverride: string | null;
  /** True when the owner's joined message named the next speaker (allowed even if it spoke last). */
  nextSpeakerFromOwner: boolean;
  lastSpeaker: string | null;
  singleShotDoneFor: string | null;
  pausedAtLimit: boolean;
  skipNotified: Set<string>;
}

interface RequestBase {
  /** Room-unique id; the connector's own id stays in connectorId. */
  id: string;
  source: RequestSource;
  model: string;
  connector: Connector;
  entryId: string;
}

interface ApprovalItem extends RequestBase {
  kind: 'approval';
  connectorId: string;
  summary: string;
  editPath?: string;
}

interface QuestionItem extends RequestBase {
  kind: 'question';
  connectorId: string;
  entryIds: string[];
  questions: Question[];
  index: number;
  answers: QuestionAnswer[];
}

type RequestItem = ApprovalItem | QuestionItem;

interface HelperInboxItem {
  text: string;
}

interface HelperSession {
  model: ModelConfig;
  connector: Connector;
  started: boolean;
  firstTurnDone: boolean;
  lastDelivered: number;
  status: 'idle' | 'starting' | 'speaking' | 'unavailable';
  streaming: string | null;
  turnStartedAt: number | null;
  turnToken: number;
  interruptRequested: boolean;
  inbox: HelperInboxItem[];
  activeLoop: Promise<void> | null;
  startPromise: Promise<void> | null;
  lastError?: string;
}

type SelectStep = { type: 'speaker'; model: InternalModel } | { type: 'end'; keep?: boolean };

const HELP_TEXT = [
  'Commands:',
  '  /help            show this help',
  '  /models          show model status',
  '  /on <name>       enable a model (and clear unavailable)',
  '  /off <name>      disable a model',
  '  /limit <n>       set the turn limit',
  '  /continue        grant another turn limit after "limit reached"',
  '  /status          show who is working, turn, elapsed time, last action and waiting requests',
  '  /auto edits      approve file edits inside this project; still ask for the rest',
  '  /auto on|off     approve every tool request automatically (off by default)',
  '  /tell            pass your last message to the helper on to the main discussion',
  '  /stop helper     stop the helper turn and drop its waiting messages',
  '  /new             start a fresh room and fresh agent sessions',
  '  /quit            quit (stops started agents)',
  '',
  'Input:',
  '  Enter            send; plain text during a discussion goes to the helper, @name/@all join it',
  '  @helper ...      send to the helper even when the main discussion is not running',
  '  @name ...        only the named models reply, once each, in order',
  '  @all ...         same as unaddressed',
  '  y + Enter / n + Enter  approve or deny a pending tool request',
  '  Esc              first cancel a pending request, then interrupt the speaker and stop the discussion',
  '  ↑/↓, PgUp/PgDn   scroll the chat (or a long approval)',
  '  Ctrl+O           show or hide tool call and approval details',
  '  Ctrl+C twice     quit and stop agents',
].join('\n');

export interface EngineOptions {
  config: Config;
  cwd: string;
  connectors?: Map<string, Connector>;
  createConnector?: (model: ModelConfig, cwd: string) => Connector;
  /** Factory for the helper's own connector; defaults to createConnector. */
  createHelperConnector?: (model: ModelConfig, cwd: string) => Connector;
  store?: EntryStore | null;
  storeFactory?: (sessionId: string) => EntryStore;
  sessionId?: string;
  clock?: () => number;
  /** Picks which model opens a new room: a number from 0 up to, not including, 1. */
  random?: () => number;
  /** How long a request must be on screen before typing can bind to it (default 500 ms). */
  requestDisplayDelayMs?: number;
  onQuit?: () => void;
}

export function makeSessionId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return `${stamp}-${randomBytes(2).toString('hex')}`;
}

export class DiscussionEngine {
  /** Minimum time a request must be displayed before typing can bind to it. */
  readonly requestDisplayDelayMs: number;
  private readonly cwd: string;
  private readonly models: InternalModel[];
  private readonly clock: () => number;
  private readonly createHelperConnector: (model: ModelConfig, cwd: string) => Connector;
  private readonly helperPreference?: string;
  private readonly storeFactory?: (sessionId: string) => EntryStore;
  private readonly onQuit?: () => void;
  private store: EntryStore | null;
  private sessionId: string;
  private baseLimit: number;
  private readonly configuredLimit: number;
  private lastTurn = 0;
  private lastLimit: number;

  private entries: ChatEntry[] = [];
  /** History delivered to the main models (no helper conversation). */
  private agentHistory: HistoryItem[] = [];
  /** History delivered to the helper: main room entries plus its own conversation. */
  private helperHistory: HistoryItem[] = [];
  private helperSession: HelperSession | null = null;
  private lastHelperOwnerMessage: string | null = null;
  private mainChangedFiles = new Set<string>();
  private idCounter = 0;
  private listeners = new Set<(state: RoomState) => void>();

  private currentDiscussion: DiscussionState | null = null;
  private activeLoopPromise: Promise<void> | null = null;
  private currentSpeaker: InternalModel | null = null;
  private streaming: { model: string; text: string } | null = null;
  private queued: string[] = [];
  private requestQueue: RequestItem[] = [];
  private requestCounter = 0;
  /** Kept for stale-typing checks so an old room id can still be recognized. */
  private requestKinds = new Map<string, 'approval' | 'question'>();
  private turnStartedAt: number | null = null;
  private interruptRequested = false;
  /** Messages to the whole room so far; @name messages do not count. */
  private roomMessageCount = 0;
  /** Random position of the model that opens this room; set by its first message. */
  private firstOpener: number | null = null;
  private readonly random: () => number;
  private generation = 0;
  private turnToken = 0;
  private turnAssistantIds: string[] = [];
  private instructions: ProjectInstructions | null = null;
  private autoMode: AutoMode = 'off';
  private autoApprovalInFlight = false;

  constructor(options: EngineOptions) {
    this.cwd = options.cwd;
    this.clock = options.clock ?? (() => Date.now());
    this.random = options.random ?? Math.random;
    this.requestDisplayDelayMs = Math.max(0, options.requestDisplayDelayMs ?? 500);
    this.onQuit = options.onQuit;
    const sessionId = options.sessionId ?? makeSessionId();
    this.sessionId = sessionId;
    this.storeFactory = options.storeFactory;
    const factory =
      options.createConnector ?? ((model: ModelConfig, cwd: string) => createConnector(model, cwd));
    this.createHelperConnector = options.createHelperConnector ?? factory;
    this.helperPreference = options.config.helper;
    this.models = options.config.models.map((config) => {
      const injected = options.connectors?.get(config.name);
      const connector = injected ?? factory(config, options.cwd);
      return {
        config,
        name: config.name,
        connector,
        enabled: config.enabled !== false,
        available: true,
        status: config.enabled !== false ? 'idle' : 'off',
        detail: modelDetail(config),
        started: false,
        firstTurnDone: false,
        lastDelivered: 0,
      };
    });
    this.baseLimit = options.config.turnLimit;
    this.configuredLimit = options.config.turnLimit;
    this.lastLimit = this.baseLimit;
    if (options.store === null) {
      this.store = null;
    } else if (options.store) {
      this.store = options.store;
    } else if (options.storeFactory) {
      this.store = options.storeFactory(this.sessionId);
    } else {
      this.store = new Storage(this.sessionId);
    }
    this.loadInstructions();
    this.addDshWarnings();
  }

  subscribe(listener: (state: RoomState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getState(): RoomState {
    const d = this.currentDiscussion;
    return {
      sessionId: this.sessionId,
      cwd: this.cwd,
      entries: [...this.entries],
      models: this.models.map((m) => this.modelState(m)),
      currentSpeaker: this.currentSpeaker?.name ?? null,
      turn: d?.turns ?? this.lastTurn,
      limit: d?.turnLimit ?? this.lastLimit,
      limitReached: !!d?.pausedAtLimit,
      streaming: this.streaming ? { ...this.streaming } : null,
      helper: this.helperState(),
      pendingApproval: this.pendingApproval(),
      pendingQuestion: this.pendingQuestion(),
      queued: [...this.queued],
      autoMode: this.autoMode,
      busy: this.activeLoopPromise !== null,
      active: this.activeLoopPromise !== null,
      turnStartedAt: this.turnStartedAt,
      mode: d ? d.mode : 'idle',
    };
  }

  private emitChange(): void {
    if (this.listeners.size === 0) return;
    const state = this.getState();
    for (const listener of [...this.listeners]) {
      try {
        listener(state);
      } catch {
        /* a listener must not break the room */
      }
    }
  }

  private modelState(m: InternalModel): ModelState {
    let status: ModelStatus = m.status;
    if (!m.enabled) status = 'off';
    else if (!m.available) status = 'unavailable';
    else if (this.currentSpeaker?.name === m.name) status = 'speaking';
    else if (status === 'off' || status === 'unavailable' || status === 'speaking') status = 'idle';
    return {
      name: m.name,
      type: m.config.type,
      enabled: m.enabled,
      available: m.available,
      status,
      detail: m.detail,
    };
  }

  private pendingApproval(): PendingApproval | null {
    const item = this.requestQueue[0];
    if (!item || item.kind !== 'approval') return null;
    return {
      id: item.id,
      source: item.source,
      model: item.model,
      summary: item.summary,
    };
  }

  private pendingQuestion(): PendingQuestion | null {
    const item = this.requestQueue[0];
    if (!item || item.kind !== 'question') return null;
    return {
      requestId: item.id,
      source: item.source,
      model: item.model,
      questions: item.questions,
      index: item.index,
      answers: [...item.answers],
    };
  }

  private nextRequestId(): string {
    this.requestCounter += 1;
    return `req-${this.requestCounter}`;
  }

  private selectHelperModel(): ModelConfig | null {
    const usable = (m: InternalModel) =>
      m.enabled && m.available && m.config.type !== 'dsh';
    if (this.helperPreference) {
      const preferred = this.findModel(this.helperPreference);
      if (preferred && usable(preferred)) return preferred.config;
    }
    const claude = this.models.find((m) => usable(m) && m.config.type === 'claude-code');
    if (claude) return claude.config;
    const api = this.models.find((m) => usable(m) && m.config.type === 'openai');
    return api ? api.config : null;
  }

  private helperState(): HelperState {
    const session = this.helperSession;
    if (session) {
      return {
        model: session.model.name,
        status: session.status,
        queued: session.inbox.length,
        streaming: session.streaming,
        lastError: session.lastError,
      };
    }
    const candidate = this.selectHelperModel();
    if (candidate) {
      return { model: candidate.name, status: 'idle', queued: 0, streaming: null };
    }
    return { model: null, status: 'none', queued: 0, streaming: null };
  }

  private findModel(name: string): InternalModel | undefined {
    return this.models.find((m) => m.name === name);
  }

  private nextEntryId(): string {
    this.idCounter += 1;
    return `e${this.idCounter}`;
  }

  private addEntry<T extends ChatEntry>(
    partial: Omit<T, 'id' | 'ts'> & { kind: T['kind'] },
  ): T {
    const entry = { ...partial, id: this.nextEntryId(), ts: this.clock() } as T;
    this.entries.push(entry);
    try {
      this.store?.append(entry);
    } catch {
      /* storage failures must not take down the room */
    }
    if (entry.kind === 'user') {
      if (entry.to !== 'helper') {
        this.agentHistory.push({ label: 'owner', text: entry.text });
        this.helperHistory.push({ label: 'owner (room)', text: entry.text });
      }
    } else if (entry.kind === 'assistant') {
      if (entry.text.trim()) {
        const item = { label: entry.model, text: entry.text };
        if (entry.model === 'helper') {
          this.helperHistory.push(item);
        } else {
          this.agentHistory.push({ ...item });
          this.helperHistory.push({ ...item });
        }
      }
      if (this.currentSpeaker?.name === entry.model) this.turnAssistantIds.push(entry.id);
    } else if (entry.kind === 'tool') {
      const item = { label: `${entry.model} tool`, text: entry.summary };
      if (entry.model === 'helper') {
        this.helperHistory.push(item);
      } else {
        this.agentHistory.push({ ...item });
        this.helperHistory.push({ ...item });
      }
    } else if (entry.kind === 'answer') {
      if (entry.model === 'helper') {
        this.helperHistory.push({
          label: 'owner → helper',
          text: `answered helper's question: ${entry.text}`,
        });
      } else {
        const text = `answered ${entry.model}'s question: ${entry.text}`;
        this.agentHistory.push({ label: 'owner', text });
        this.helperHistory.push({ label: 'owner (room)', text });
      }
    }
    this.emitChange();
    return entry;
  }

  private addInfo(text: string): InfoEntry {
    return this.addEntry<InfoEntry>({ kind: 'info', text });
  }

  private addError(text: string, model?: string): ErrorEntry {
    return this.addEntry<ErrorEntry>({ kind: 'error', model, text });
  }

  private addAssistant(
    model: string,
    text: string,
    extra: Partial<Pick<AssistantEntry, 'mark' | 'interrupted' | 'elapsedMs'>> = {},
  ): AssistantEntry {
    return this.addEntry<AssistantEntry>({
      kind: 'assistant',
      model,
      text,
      ...extra,
    });
  }

  /** Read once per room, so every model works from the same version. */
  private loadInstructions(): void {
    this.instructions = null;
    try {
      this.instructions = loadProjectInstructions(this.cwd);
    } catch (err) {
      this.addError(errorMessage(err));
      return;
    }
    if (!this.instructions) return;
    const { path, hidden } = this.instructions;
    const note = hidden > 0 ? ` (too long: the last ${hidden} characters are left out)` : '';
    this.addInfo(`Every model gets the project instructions in ${path}${note}.`);
  }

  // ── input and commands ──

  /**
   * The UI ties typed text to the request that was on screen when typing started
   * (`requestId`, or null when no request was shown). Returns true and explains in
   * chat when using the text now would answer a different or vanished request; the
   * caller should keep the text in the input.
   */
  rejectStaleRequest(
    text: string,
    requestId: string | null,
    questionIndex?: number | null,
  ): boolean {
    const reason = this.staleReason(text, requestId, questionIndex);
    if (!reason) return false;
    this.addInfo(reason);
    return true;
  }

  private staleReason(
    text: string,
    requestId: string | null,
    questionIndex?: number | null,
  ): string | null {
    const line = text.trim();
    if (!line) return null;
    const current = this.requestQueue[0];
    if (current && requestId !== null && current.id === requestId) {
      if (
        current.kind === 'question' &&
        questionIndex !== undefined &&
        questionIndex !== null &&
        current.index !== questionIndex
      ) {
        return 'The question changed while you were typing, so your answer was not used. Clear the input and answer the question on the screen.';
      }
      return null;
    }
    const boundKind = requestId === null ? null : this.requestKinds.get(requestId) ?? null;
    const isYN = /^[yn]$/i.test(line);
    if (boundKind === 'question') {
      return current
        ? 'A different request is on screen now, so your answer was not used. Clear the input and answer the request on the screen.'
        : 'That question is no longer on screen, so your answer was not used. Clear the input and type it again if you still mean it.';
    }
    if (current?.kind === 'question') {
      return requestId === null
        ? `A question from ${current.model} appeared after you started typing, so your text was not used as an answer. Read it, clear the input and type your answer again.`
        : 'A different request is on screen now, so your text was not used as an answer. Clear the input and answer the request on the screen.';
    }
    if (isYN && current?.kind === 'approval') {
      return requestId === null
        ? `An approval request from ${current.model} appeared after you started typing, so y/n was not used. Read it, clear the input and type y or n again.`
        : 'A different request is on screen now, so y/n was not used. Read the request on the screen, clear the input and type y or n again.';
    }
    if (!current && isYN && boundKind === 'approval') {
      return 'That approval request is no longer on screen, so y/n was not used. Clear the input and type y or n again if you still mean it.';
    }
    return null;
  }

  private parseHelperMessage(line: string): string | null {
    const m = /^@helper(?:\s+([\s\S]*))?$/.exec(line);
    if (!m) return null;
    return (m[1] ?? '').trim();
  }

  private async deliverToMain(text: string): Promise<void> {
    const line = text.trim();
    if (!line) return;
    if (this.activeLoopPromise) {
      this.queued.push(line);
      this.emitChange();
      return;
    }
    await this.startFromOwnerText(line);
  }

  async submit(
    text: string,
    requestId?: string | null,
    questionIndex?: number | null,
  ): Promise<void> {
    const line = text.trim();
    if (!line) return;
    if (requestId !== undefined && this.rejectStaleRequest(line, requestId, questionIndex)) {
      return;
    }
    const current = this.requestQueue[0];
    if (current?.kind === 'question') {
      await this.answerQuestion(line);
      return;
    }
    if (current?.kind === 'approval' && /^[yn]$/i.test(line)) {
      await this.answerApproval(line.toLowerCase() === 'y', current.id);
      return;
    }
    if (line.startsWith('/')) {
      await this.executeCommand(line);
      return;
    }
    const helperText = this.parseHelperMessage(line);
    if (helperText !== null) {
      if (!helperText) {
        this.addInfo('Usage: @helper <message>');
        return;
      }
      if (await this.routeToHelper(helperText)) return;
      await this.deliverToMain(helperText);
      return;
    }
    if (this.activeLoopPromise) {
      const mentions = this.extractOwnerMentions(line);
      const addressedMain = !mentions.unaddressed || /(^|\s)@all\b/.test(line);
      if (!addressedMain) {
        if (await this.routeToHelper(line)) return;
        await this.deliverToMain(line);
        return;
      }
      this.queued.push(line);
      this.emitChange();
      return;
    }
    await this.startFromOwnerText(line);
  }

  private async executeCommand(line: string): Promise<void> {
    const parts = line.split(/\s+/);
    const cmd = parts[0];
    const arg = parts.slice(1).join(' ').trim();
    switch (cmd) {
      case '/help':
        this.addInfo(HELP_TEXT);
        return;
      case '/models':
        this.addInfo(this.modelsReport());
        return;
      case '/on':
        await this.commandOn(arg);
        return;
      case '/off':
        this.commandOff(arg);
        return;
      case '/limit':
        await this.commandLimit(arg);
        return;
      case '/continue':
        await this.commandContinue();
        return;
      case '/status':
        this.addInfo(this.statusReport());
        return;
      case '/auto':
        await this.commandAuto(arg);
        return;
      case '/tell':
        await this.commandTell();
        return;
      case '/stop':
        await this.commandStop(arg);
        return;
      case '/new':
        await this.commandNew();
        return;
      case '/quit':
        this.onQuit?.();
        return;
      default:
        this.addInfo(`Unknown command ${cmd}. Type /help for commands.`);
    }
  }

  private modelsReport(): string {
    const lines = ['Models:'];
    for (const m of this.models) {
      const st = this.modelState(m);
      const flags = `${st.enabled ? 'on' : 'off'}${st.available ? '' : ', unavailable'}`;
      const detail = st.detail ? ` — ${st.detail}` : '';
      lines.push(`  ${m.name} (${m.config.type}) [${st.status}; ${flags}]${detail}`);
    }
    return lines.join('\n');
  }

  private async commandOn(name: string): Promise<void> {
    if (!name) {
      this.addInfo('Usage: /on <name>');
      return;
    }
    const model = this.findModel(name);
    if (!model) {
      this.addError(`Unknown model "${name}".`);
      return;
    }
    const wasEnabled = model.enabled;
    const wasAvailable = model.available;
    const changed = !wasEnabled || !wasAvailable;
    if (changed) {
      try {
        await model.connector.stop();
      } catch {
        /* starting fresh is enough */
      }
      model.started = false;
      model.firstTurnDone = false;
      model.lastDelivered = 0;
    }
    model.enabled = true;
    model.available = true;
    model.lastError = undefined;
    if (model.status === 'off' || model.status === 'unavailable') model.status = 'idle';
    if (!wasEnabled || !wasAvailable) this.addInfo(`${name} is on.`);
    else this.addInfo(`${name} is already on.`);
    if (changed && model.config.type === 'dsh') {
      this.addDshWarning(name);
    }
    const d = this.currentDiscussion;
    if (d && d.mode === 'discussion' && !d.participants.includes(name)) {
      d.participants.push(name);
      d.skipNotified.delete(name);
    }
    this.emitChange();
  }

  private commandOff(name: string): void {
    if (!name) {
      this.addInfo('Usage: /off <name>');
      return;
    }
    const model = this.findModel(name);
    if (!model) {
      this.addError(`Unknown model "${name}".`);
      return;
    }
    if (!model.enabled) {
      this.addInfo(`${name} is already off.`);
      return;
    }
    model.enabled = false;
    model.status = 'off';
    this.addInfo(`${name} is off.`);
    this.emitChange();
  }

  private async commandLimit(arg: string): Promise<void> {
    if (!/^[1-9]\d*$/.test(arg)) {
      this.addInfo('Usage: /limit <positive integer>');
      return;
    }
    const n = Number(arg);
    this.baseLimit = n;
    const d = this.currentDiscussion;
    if (!d) {
      this.lastLimit = n;
      this.addInfo(`Turn limit set to ${n}.`);
      return;
    }
    d.turnLimit = n;
    this.lastLimit = n;
    if (d.pausedAtLimit && d.turns < n) {
      d.pausedAtLimit = false;
      this.addInfo(`Turn limit set to ${n}. Continuing.`);
      await this.runLoop();
    } else {
      this.addInfo(`Turn limit set to ${n}.`);
    }
  }

  private async commandContinue(): Promise<void> {
    const d = this.currentDiscussion;
    if (!d) {
      this.addInfo('Nothing to continue.');
      return;
    }
    d.turnLimit += this.baseLimit;
    this.lastLimit = d.turnLimit;
    if (d.pausedAtLimit) {
      d.pausedAtLimit = false;
      this.addInfo(`Continuing (turn limit raised to ${d.turnLimit}).`);
      await this.runLoop();
      return;
    }
    if (this.activeLoopPromise) {
      this.addInfo(`Turn limit raised to ${d.turnLimit}.`);
      return;
    }
    this.addInfo('Nothing to continue.');
  }

  private async commandNew(): Promise<void> {
    const wasAuto = this.autoMode !== 'off';
    this.generation++;
    this.turnToken++;
    this.interruptRequested = false;
    this.currentDiscussion = null;
    this.currentSpeaker = null;
    this.streaming = null;
    this.queued = [];
    this.requestQueue = [];
    this.autoMode = 'off';
    this.autoApprovalInFlight = false;
    this.turnStartedAt = null;
    this.roomMessageCount = 0;
    this.firstOpener = null;
    this.baseLimit = this.configuredLimit;
    this.lastTurn = 0;
    this.lastLimit = this.baseLimit;
    const activeLoop = this.activeLoopPromise;
    this.activeLoopPromise = null;
    const models = this.models;
    const helperSession = this.helperSession;
    this.helperSession = null;
    const helperLoop = helperSession?.activeLoop ?? null;
    if (helperSession) {
      helperSession.inbox = [];
      helperSession.interruptRequested = true;
    }
    await Promise.allSettled([
      ...models.map((m) => m.connector.stop()),
      ...(helperSession ? [helperSession.connector.stop()] : []),
    ]);
    if (activeLoop) await activeLoop.catch(() => undefined);
    if (helperLoop) await helperLoop.catch(() => undefined);
    this.entries = [];
    this.agentHistory = [];
    this.helperHistory = [];
    this.lastHelperOwnerMessage = null;
    this.mainChangedFiles.clear();
    this.turnAssistantIds = [];
    this.idCounter = 0;
    for (const m of models) {
      m.started = false;
      m.firstTurnDone = false;
      m.lastDelivered = 0;
      m.available = true;
      m.lastError = undefined;
      m.status = m.enabled ? 'idle' : 'off';
    }
    this.sessionId = makeSessionId();
    if (this.storeFactory) this.store = this.storeFactory(this.sessionId);
    else if (this.store instanceof Storage) this.store = new Storage(this.sessionId, this.store.dir);
    this.addInfo('New room started.');
    if (wasAuto) this.addInfo('Auto-approval is off; use /auto edits or /auto on to enable it.');
    this.loadInstructions();
    this.addDshWarnings();
    this.emitChange();
  }

  // ── starting/stopping discussions ──

  private async commandAuto(arg: string): Promise<void> {
    const usage = 'Usage: /auto on, /auto edits or /auto off.';
    const value = arg.toLowerCase();
    if (!value) {
      const now =
        this.autoMode === 'edits' ? 'on for file edits in this project only' : this.autoMode;
      this.addInfo(`Auto-approval is ${now}. ${usage}`);
      return;
    }
    if (value !== 'on' && value !== 'edits' && value !== 'off') {
      this.addInfo(usage);
      return;
    }
    if (value === this.autoMode) {
      this.addInfo(
        value === 'edits'
          ? 'Auto-approval is already on for file edits.'
          : `Auto-approval is already ${value}.`,
      );
      return;
    }
    if (value === 'edits') {
      const blocked = autoEditsBlockedReason(this.cwd);
      if (blocked) {
        const still = this.autoMode === 'on' ? 'on for everything' : 'off';
        this.addInfo(`/auto edits is not available here: ${blocked}. Auto-approval is still ${still}.`);
        return;
      }
    }
    this.autoMode = value;
    if (value === 'on') {
      this.addInfo(
        'Auto-approval is ON: tool requests will be approved automatically, without asking. Type /auto off to stop.',
      );
    } else if (value === 'edits') {
      this.addInfo(
        'Auto-approval is on for file edits inside this project. Commands, files outside it, and .git or tool settings still ask. Type /auto off to stop.',
      );
    } else {
      this.addInfo('Auto-approval is off: tool requests wait for y or n, then Enter.');
    }
    this.emitChange();
    this.maybeAutoApprove();
  }

  private async startFromOwnerText(text: string): Promise<void> {
    if (!this.startDiscussionState(text)) return;
    await this.runLoop();
  }

  private startDiscussionState(text: string): boolean {
    this.lastTurn = 0;
    this.lastLimit = this.baseLimit;
    this.addEntry<UserEntry>({ kind: 'user', text });
    const mentions = this.extractOwnerMentions(text);
    if (mentions.unaddressed) {
      const enabled = this.models.filter((m) => m.enabled && m.available);
      for (const model of this.models) {
        if (model.enabled && !model.available) {
          this.addError(`${model.name} is unavailable; skipping.`, model.name);
        }
      }
      if (enabled.length === 0) {
        this.addError('No models are enabled and available. Use /on <name>.');
        return false;
      }
      this.firstOpener ??= Math.floor(this.random() * enabled.length);
      const offset = (this.firstOpener + this.roomMessageCount) % enabled.length;
      this.roomMessageCount += 1;
      const rotated = [...enabled.slice(offset), ...enabled.slice(0, offset)];
      this.currentDiscussion = {
        mode: 'discussion',
        participants: rotated.map((m) => m.name),
        pointer: -1,
        planIndex: 0,
        turns: 0,
        turnLimit: this.baseLimit,
        stances: new Map(),
        lastSpokeSeq: new Map(),
        lastContinueSeq: 0,
        nextSpeakerOverride: null,
        nextSpeakerFromOwner: false,
        lastSpeaker: null,
        singleShotDoneFor: null,
        pausedAtLimit: false,
        skipNotified: new Set(),
      };
      this.emitChange();
      return true;
    }
    const named: string[] = [];
    for (const name of mentions.names) {
      const model = this.findModel(name);
      if (!model) continue;
      if (!model.enabled || !model.available) {
        this.addError(
          `${name} is ${!model.enabled ? 'off' : 'unavailable'}; skipping.`,
          name,
        );
        continue;
      }
      if (!named.includes(name)) named.push(name);
    }
    if (named.length === 0) return false;
    this.currentDiscussion = {
      mode: 'mention',
      participants: named,
      pointer: -1,
      planIndex: 0,
      turns: 0,
      turnLimit: named.length,
      stances: new Map(),
      lastSpokeSeq: new Map(),
      lastContinueSeq: 0,
      nextSpeakerOverride: null,
      nextSpeakerFromOwner: false,
      lastSpeaker: null,
      singleShotDoneFor: null,
      pausedAtLimit: false,
      skipNotified: new Set(),
    };
    this.emitChange();
    return true;
  }

  /** Deliver messages typed while a discussion is running into that discussion between turns. */
  private joinDiscussion(d: DiscussionState): void {
    const messages = this.queued.splice(0);
    if (messages.length === 0) return;
    // Earlier agreement no longer counts: every participant must speak again.
    d.stances.clear();
    d.lastContinueSeq = Math.max(d.lastContinueSeq, d.turns);
    d.singleShotDoneFor = null;
    d.pausedAtLimit = false;
    for (const text of messages) {
      this.addEntry<UserEntry>({ kind: 'user', text });
      this.applyJoinedMessage(d, text);
    }
    this.raiseLimitForJoinedMessage(d);
    this.lastLimit = d.turnLimit;
    this.emitChange();
  }

  private applyJoinedMessage(d: DiscussionState, text: string): void {
    const mentions = this.extractOwnerMentions(text);
    if (d.mode === 'mention') {
      if (mentions.unaddressed) {
        this.convertToDiscussion(d);
        return;
      }
      for (const name of mentions.names) {
        const model = this.findModel(name);
        if (!model) continue;
        if (!model.enabled || !model.available) {
          this.addError(
            `${name} is ${!model.enabled ? 'off' : 'unavailable'}; skipping.`,
            name,
          );
          continue;
        }
        // A model still waiting in the plan will see this message on its turn.
        // A model that already spoke is added to the end to reply again,
        // unless it is already queued there by an earlier joined message.
        if (!d.participants.includes(name, d.planIndex)) d.participants.push(name);
      }
      return;
    }
    if (mentions.unaddressed) return;
    for (const name of mentions.names) {
      const model = this.findModel(name);
      if (!model) continue;
      if (!model.enabled || !model.available) {
        this.addError(
          `${name} is ${!model.enabled ? 'off' : 'unavailable'}; skipping.`,
          name,
        );
        continue;
      }
      if (!d.participants.includes(name)) d.participants.push(name);
      d.nextSpeakerOverride = name;
      d.nextSpeakerFromOwner = true;
      break;
    }
  }

  private convertToDiscussion(d: DiscussionState): void {
    const names = this.models.filter((m) => m.enabled && m.available).map((m) => m.name);
    const lastIdx = d.lastSpeaker ? names.indexOf(d.lastSpeaker) : -1;
    const rotated =
      lastIdx >= 0 ? [...names.slice(lastIdx + 1), ...names.slice(0, lastIdx + 1)] : names;
    d.mode = 'discussion';
    d.participants = rotated;
    d.pointer = -1;
    d.planIndex = 0;
    d.stances.clear();
    d.lastContinueSeq = d.turns;
    d.nextSpeakerOverride = null;
    d.nextSpeakerFromOwner = false;
    d.lastSpeaker = null;
    d.singleShotDoneFor = null;
    d.pausedAtLimit = false;
    // A normal discussion gets a normal allowance from this point on.
    const freshLimit = d.turns + this.baseLimit;
    if (d.turnLimit < freshLimit) {
      d.turnLimit = freshLimit;
      this.addInfo(`Turn limit raised to ${d.turnLimit} for the normal discussion.`);
    }
  }

  private raiseLimitForJoinedMessage(d: DiscussionState): void {
    const needed =
      d.mode === 'mention'
        ? Math.max(0, d.participants.length - d.planIndex)
        : d.participants.filter((name) => {
            const m = this.findModel(name);
            return !!m && m.enabled && m.available;
          }).length;
    if (needed > 0 && d.turnLimit - d.turns < needed) {
      d.turnLimit = d.turns + needed;
      this.addInfo(`Turn limit raised to ${d.turnLimit} so every model can reply to the new message.`);
    }
  }

  private statusReport(): string {
    const lines = ['Status:'];
    const d = this.currentDiscussion;
    const turns = d?.turns ?? this.lastTurn;
    const limit = d?.turnLimit ?? this.lastLimit;
    if (this.currentSpeaker) {
      const elapsed =
        this.turnStartedAt !== null
          ? formatDuration(Math.max(0, this.clock() - this.turnStartedAt))
          : '0s';
      lines.push(`  speaker: ${this.currentSpeaker.name} (turn ${turns} of ${limit}, ${elapsed})`);
    } else if (d?.pausedAtLimit) {
      lines.push(`  speaker: none (paused at turn limit, turn ${turns} of ${limit})`);
    } else if (this.activeLoopPromise) {
      lines.push(`  speaker: none (between turns, turn ${turns} of ${limit})`);
    } else {
      lines.push('  speaker: none');
    }
    if (d) {
      const mode = d.mode === 'mention' ? '@name exchange' : 'discussion';
      const paused = d.pausedAtLimit ? ', paused at limit' : '';
      lines.push(`  discussion: ${mode}${paused}, turn limit ${d.turnLimit}`);
    } else {
      lines.push('  discussion: none');
    }
    lines.push(`  last action: ${this.lastActionReport()}`);
    const waiting: string[] = [];
    const approvals = this.requestQueue.filter(
      (r): r is ApprovalItem => r.kind === 'approval',
    );
    const approval = approvals[0];
    if (approval) {
      const count = approvals.length;
      waiting.push(
        `${count} approval${count === 1 ? '' : 's'} (${approval.model}: ${oneLine(approval.summary, 60)})`,
      );
    }
    const questions = this.requestQueue.filter(
      (r): r is QuestionItem => r.kind === 'question',
    );
    const question = questions[0];
    if (question) {
      const count = questions.length;
      waiting.push(`${count} question${count === 1 ? '' : 's'} (${question.model})`);
    }
    if (this.queued.length > 0) {
      const count = this.queued.length;
      waiting.push(`${count} queued message${count === 1 ? '' : 's'}`);
    }
    lines.push(`  waiting: ${waiting.length > 0 ? waiting.join('; ') : 'nothing'}`);
    const helper = this.helperState();
    if (!helper.model) {
      lines.push('  helper: none');
    } else {
      let state: string = helper.status;
      if (
        helper.status === 'speaking' &&
        this.helperSession?.turnStartedAt !== null &&
        this.helperSession?.turnStartedAt !== undefined
      ) {
        state += `, ${formatDuration(Math.max(0, this.clock() - this.helperSession.turnStartedAt))}`;
      }
      if (helper.status === 'unavailable' && helper.lastError) {
        state = `unavailable: ${oneLine(helper.lastError, 60)}`;
      }
      const queued = helper.queued > 0 ? `, ${helper.queued} waiting` : '';
      lines.push(`  helper: ${helper.model} (${state}${queued})`);
    }
    return lines.join('\n');
  }

  private lastActionReport(): string {
    if (this.streaming && this.streaming.text.trim()) {
      return `${this.streaming.model}: replying: ${oneLine(this.streaming.text, 80)}`;
    }
    if (this.helperSession?.streaming?.trim()) {
      return `helper: replying: ${oneLine(this.helperSession.streaming, 80)}`;
    }
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i];
      if (e.kind === 'tool') return `${e.model}: tool ${oneLine(e.summary, 80)}`;
      if (e.kind === 'approval') return `${e.model}: approval ${oneLine(e.summary, 80)}`;
      if (e.kind === 'assistant') {
        return `${e.model}: replied${e.text ? ' ' + oneLine(e.text, 80) : ''}`;
      }
      if (e.kind === 'question') return `${e.model}: asked ${oneLine(e.question.question, 80)}`;
      if (e.kind === 'error') {
        return `${e.model ? `${e.model}: ` : ''}error ${oneLine(e.text, 80)}`;
      }
    }
    return 'none';
  }

  private extractOwnerMentions(text: string): { unaddressed: boolean; names: string[] } {
    const re = /@([a-z0-9_-]+)/g;
    const names: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const token = m[1];
      if (token === 'all') return { unaddressed: true, names: [] };
      if (this.models.some((model) => model.name === token)) names.push(token);
    }
    if (names.length === 0) return { unaddressed: true, names: [] };
    return { unaddressed: false, names };
  }

  private async runLoop(): Promise<void> {
    if (this.activeLoopPromise) {
      await this.activeLoopPromise;
      return;
    }
    const loop = (async () => {
      await Promise.resolve();
      await this.driveDiscussion();
    })();
    this.activeLoopPromise = loop;
    this.emitChange();
    try {
      await loop;
    } finally {
      if (this.activeLoopPromise === loop) {
        this.activeLoopPromise = null;
        this.emitChange();
      }
    }
  }

  private async driveDiscussion(): Promise<void> {
    const gen = this.generation;
    while (true) {
      if (gen !== this.generation) break;
      if (!this.currentDiscussion) {
        if (this.queued.length === 0) break;
        const next = this.queued.shift()!;
        if (!this.startDiscussionState(next)) {
          if (this.queued.length === 0) break;
          continue;
        }
      } else if (this.queued.length > 0) {
        this.joinDiscussion(this.currentDiscussion);
      }
      const d = this.currentDiscussion!;
      if (this.interruptRequested) {
        this.interruptRequested = false;
        this.currentDiscussion = null;
        break;
      }
      const step = this.selectNextSpeaker(d);
      if (step.type === 'end') {
        if (step.keep) {
          // paused at turn limit; keep state for /continue
        } else {
          this.currentDiscussion = null;
        }
        break;
      }
      await this.runTurn(step.model, d);
      if (gen !== this.generation) break;
      if (this.currentSpeaker === null && this.currentDiscussion && this.currentDiscussion.pausedAtLimit) {
        break;
      }
      if (this.currentDiscussion && this.currentDiscussion.mode === 'mention') {
        // mention mode continues until plan exhausted (handled by selectNextSpeaker)
      }
    }
  }

  private selectNextSpeaker(d: DiscussionState): SelectStep {
    if (d.mode === 'mention') {
      while (d.planIndex < d.participants.length) {
        const name = d.participants[d.planIndex++];
        const model = this.findModel(name);
        if (!model) continue;
        if (!model.enabled || !model.available) {
          this.addError(`${name} is ${!model.enabled ? 'off' : 'unavailable'}; skipping.`, name);
          continue;
        }
        return { type: 'speaker', model };
      }
      return { type: 'end' };
    }
    const active = d.participants
      .map((name) => this.findModel(name))
      .filter((m): m is InternalModel => !!m && m.enabled && m.available);
    if (active.length === 0) {
      this.addError('No models are available.');
      return { type: 'end' };
    }
    const agreed = d.participants.every((name) => {
      const model = this.findModel(name);
      if (!model || !model.enabled || !model.available) return true;
      if (d.stances.get(name) !== 'agree') return false;
      const lastSpoke = d.lastSpokeSeq.get(name) ?? 0;
      return lastSpoke > d.lastContinueSeq;
    });
    if (active.length > 1 && d.turns > 0 && agreed) {
      this.addInfo('All models agree.');
      return { type: 'end' };
    }
    if (d.turns >= d.turnLimit) {
      d.pausedAtLimit = true;
      this.addInfo(
        `Turn limit reached (${d.turnLimit}). Type /continue for ${this.baseLimit} more turns.`,
      );
      return { type: 'end', keep: true };
    }
    if (active.length === 1) {
      const only = active[0];
      if (d.singleShotDoneFor === only.name) return { type: 'end' };
      d.singleShotDoneFor = only.name;
      return { type: 'speaker', model: only };
    }
    d.singleShotDoneFor = null;
    if (d.nextSpeakerOverride) {
      const override = d.nextSpeakerOverride;
      const fromOwner = d.nextSpeakerFromOwner;
      d.nextSpeakerOverride = null;
      d.nextSpeakerFromOwner = false;
      const model = this.findModel(override);
      if (
        model &&
        model.enabled &&
        model.available &&
        d.participants.includes(override) &&
        (fromOwner || override !== d.lastSpeaker)
      ) {
        d.pointer = d.participants.indexOf(override);
        return { type: 'speaker', model };
      }
    }
    const len = d.participants.length;
    for (let i = 1; i <= len; i++) {
      const idx = (d.pointer + i) % len;
      const name = d.participants[idx];
      const model = this.findModel(name);
      if (!model) continue;
      if (!model.enabled || !model.available) {
        if (!d.skipNotified.has(name)) {
          d.skipNotified.add(name);
          this.addError(
            `${name} is ${!model.enabled ? 'off' : 'unavailable'}; skipping.`,
            name,
          );
        }
        continue;
      }
      d.pointer = idx;
      return { type: 'speaker', model };
    }
    this.addError('No models are available.');
    return { type: 'end' };
  }

  // ── turn execution ──

  private buildTurnRequest(model: InternalModel): TurnRequest {
    const others = this.models.filter((m) => m.enabled && m.name !== model.name).map((m) => m.name);
    const intro = buildIntroduction(model.name, others, this.instructions);
    const fullReplay = !model.firstTurnDone;
    const unseen = fullReplay
      ? this.agentHistory.map((h) => ({ ...h }))
      : this.agentHistory
          .slice(model.lastDelivered)
          .filter((h) => h.label !== model.name && h.label !== `${model.name} tool`);
    model.lastDelivered = this.agentHistory.length;
    const lines = unseen.map(formatHistoryItem);
    let firstIntro = '';
    if (fullReplay) {
      model.firstTurnDone = true;
      firstIntro = intro;
    }
    const promptParts: string[] = [];
    if (firstIntro) promptParts.push(firstIntro);
    if (lines.length > 0) {
      promptParts.push((firstIntro ? 'New messages:\n' : '') + lines.join('\n'));
    } else if (!firstIntro) {
      promptParts.push('(no new messages)');
    }
    const prompt = promptParts.join('\n\n');
    const history = this.agentHistory.map((h) => ({ ...h }));
    return { prompt, intro, history };
  }

  private async runTurn(model: InternalModel, d: DiscussionState): Promise<void> {
    d.turns += 1;
    this.lastTurn = d.turns;
    this.lastLimit = d.turnLimit;
    const turnNo = d.turns;
    d.lastSpeaker = model.name;
    this.turnToken += 1;
    const token = this.turnToken;
    const gen = this.generation;
    this.currentSpeaker = model;
    model.status = 'starting';
    this.turnStartedAt = this.clock();
    this.turnAssistantIds = [];
    this.streaming = null;
    this.emitChange();

    const emit: TurnEmit = (ev) => {
      if (this.generation !== gen || this.turnToken !== token) return;
      if (this.interruptRequested) return;
      this.handleAgentEvent(model, ev);
    };
    let outcome: TurnOutcome;
    try {
      if (!model.started) {
        model.status = 'starting';
        this.emitChange();
        await model.connector.start();
        model.started = true;
      }
      if (this.generation !== gen || this.turnToken !== token) return;
      model.status = 'speaking';
      this.emitChange();
      const request = this.buildTurnRequest(model);
      outcome = await model.connector.sendTurn(request, emit);
    } catch (err) {
      outcome = {
        reason: 'error',
        error: errorMessage(err),
        unavailable: !model.started,
      };
    }
    if (this.generation !== gen || this.turnToken !== token) return;

    const elapsedMs = Math.max(0, this.clock() - (this.turnStartedAt ?? this.clock()));
    if (this.interruptRequested && outcome.reason !== 'interrupted') {
      outcome = { reason: 'interrupted' };
    }
    if (outcome.reason === 'completed') {
      this.finishCompletedTurn(model, d, turnNo, elapsedMs);
    } else if (outcome.reason === 'interrupted') {
      this.finishInterruptedTurn(model, elapsedMs);
      this.currentDiscussion = null;
    } else {
      this.finishErrorTurn(model, d, turnNo, elapsedMs, outcome);
    }
    // Only this source's requests belong to the turn that just ended.
    this.cancelRequestsForSource('main');
    this.streaming = null;
    this.currentSpeaker = null;
    model.status = !model.enabled ? 'off' : !model.available ? 'unavailable' : 'idle';
    if (model.status === 'unavailable') d.skipNotified.delete(model.name);
    this.turnStartedAt = null;
    this.interruptRequested = false;
    this.turnAssistantIds = [];
    this.emitChange();
  }

  private handleAgentEvent(model: InternalModel, ev: Parameters<TurnEmit>[0]): void {
    switch (ev.type) {
      case 'text_delta': {
        if (!this.streaming) this.streaming = { model: model.name, text: '' };
        this.streaming.text += ev.text;
        this.emitChange();
        return;
      }
      case 'tool': {
        this.finalizeIntermediateText(model);
        this.addEntry<ToolEntry>({
          kind: 'tool',
          model: model.name,
          summary: ev.summary,
          toolUseId: ev.toolUseId,
        });
        return;
      }
      case 'tool_error': {
        this.addError(ev.text, model.name);
        return;
      }
      case 'approval':
      case 'question':
      case 'question_cancelled': {
        this.handleRequestEvent('main', model.name, model.connector, ev);
        return;
      }
    }
  }

  /**
   * Enqueue an approval, question or question-cancelled event from a source.
   * Each request gets a room-unique id; the connector id is kept only for its reply.
   */
  handleRequestEvent(
    source: RequestSource,
    modelName: string,
    connector: Connector,
    ev: AgentEvent,
  ): void {
    if (ev.type === 'approval') {
      const id = this.nextRequestId();
      this.requestKinds.set(id, 'approval');
      const entry = this.addEntry<ApprovalEntry>({
        kind: 'approval',
        model: modelName,
        approvalId: id,
        summary: ev.summary,
        toolUseId: ev.toolUseId,
      });
      this.requestQueue.push({
        kind: 'approval',
        id,
        source,
        model: modelName,
        connector,
        entryId: entry.id,
        connectorId: ev.approvalId,
        summary: ev.summary,
        editPath: ev.editPath,
      });
      // Before emitting, so an auto-approved request never shows a prompt.
      this.maybeAutoApprove();
      this.emitChange();
      return;
    }
    if (ev.type === 'question') {
      const id = this.nextRequestId();
      this.requestKinds.set(id, 'question');
      const entryIds: string[] = [];
      for (let i = 0; i < ev.questions.length; i++) {
        const entry = this.addEntry<QuestionEntry>({
          kind: 'question',
          model: modelName,
          question: ev.questions[i],
          index: i,
          total: ev.questions.length,
        });
        entryIds.push(entry.id);
      }
      this.requestQueue.push({
        kind: 'question',
        id,
        source,
        model: modelName,
        connector,
        entryId: entryIds[0] ?? '',
        entryIds,
        connectorId: ev.questionId,
        questions: ev.questions,
        index: 0,
        answers: [],
      });
      this.emitChange();
      return;
    }
    if (ev.type === 'question_cancelled') {
      const idx = this.requestQueue.findIndex(
        (r) =>
          r.kind === 'question' &&
          r.source === source &&
          r.connector === connector &&
          r.connectorId === ev.questionId,
      );
      if (idx >= 0) {
        const [removed] = this.requestQueue.splice(idx, 1);
        if (removed.kind === 'question') {
          for (const entryId of removed.entryIds) {
            const entry = this.entries.find((e) => e.id === entryId);
            if (entry && entry.kind === 'question') entry.cancelled = true;
          }
        }
        this.addInfo(`Question from ${removed.model} was cancelled.`);
      }
      this.emitChange();
    }
  }

  private finalizeIntermediateText(model: InternalModel): void {
    const s = this.streaming;
    if (!s) return;
    this.streaming = null;
    const text = s.text.replace(/\s+$/, '');
    if (text.trim()) {
      this.addAssistant(model.name, text);
    }
  }

  private finishCompletedTurn(
    model: InternalModel,
    d: DiscussionState,
    turnNo: number,
    elapsedMs: number,
  ): void {
    const s = this.streaming;
    this.streaming = null;
    let mark: AgreementMark = 'continue';
    let finalText = '';
    if (s) {
      const parsed = parseAgreementTag(s.text);
      mark = parsed.mark;
      finalText = parsed.text;
      this.addAssistant(model.name, finalText, { mark, elapsedMs });
    } else if (this.turnAssistantIds.length > 0) {
      const lastId = this.turnAssistantIds[this.turnAssistantIds.length - 1];
      const last = this.entries.find((e) => e.id === lastId);
      if (last && last.kind === 'assistant') last.mark = 'continue';
      mark = 'continue';
    } else {
      this.addAssistant(model.name, '', { mark: 'continue', elapsedMs });
    }
    if (finalText) this.parseModelMention(finalText, d, model.name);
    d.stances.set(model.name, mark);
    d.lastSpokeSeq.set(model.name, turnNo);
    if (mark === 'continue') d.lastContinueSeq = turnNo;
  }

  private finishInterruptedTurn(model: InternalModel, elapsedMs: number): void {
    const s = this.streaming;
    this.streaming = null;
    if (s) {
      const text = s.text.replace(/\s+$/, '');
      this.addAssistant(model.name, text, { interrupted: true, elapsedMs });
    } else if (this.turnAssistantIds.length > 0) {
      const lastId = this.turnAssistantIds[this.turnAssistantIds.length - 1];
      const last = this.entries.find((e) => e.id === lastId);
      if (last && last.kind === 'assistant') last.interrupted = true;
    } else {
      this.addInfo(`${model.name} interrupted.`);
    }
  }

  private finishErrorTurn(
    model: InternalModel,
    d: DiscussionState,
    turnNo: number,
    elapsedMs: number,
    outcome: TurnOutcome,
  ): void {
    const s = this.streaming;
    this.streaming = null;
    if (s) {
      const text = s.text.replace(/\s+$/, '');
      if (text) this.addAssistant(model.name, text, { elapsedMs });
    }
    this.addError(outcome.error || 'turn failed', model.name);
    if (outcome.unavailable) {
      model.available = false;
      model.status = 'unavailable';
      model.lastError = outcome.error;
    } else {
      d.stances.set(model.name, 'continue');
      d.lastSpokeSeq.set(model.name, turnNo);
      d.lastContinueSeq = turnNo;
    }
  }

  private parseModelMention(text: string, d: DiscussionState, speakerName: string): void {
    if (d.mode !== 'discussion') return;
    const re = /@([a-z0-9_-]+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const name = m[1];
      if (name === speakerName || !d.participants.includes(name)) continue;
      const model = this.findModel(name);
      if (!model || !model.enabled || !model.available) continue;
      d.nextSpeakerOverride = name;
      d.nextSpeakerFromOwner = false;
      return;
    }
  }

  // ── helper ──

  private async ensureHelperSession(): Promise<{
    session: HelperSession | null;
    reason?: string;
    orphaned?: string[];
  }> {
    const gen = this.generation;
    const existing = this.helperSession;
    if (existing) {
      const own = this.findModel(existing.model.name);
      const ownUsable =
        !!own && own.enabled && own.available && own.config.type !== 'dsh';
      if (ownUsable && existing.status !== 'unavailable') {
        if (existing.startPromise) {
          try {
            await existing.startPromise;
          } catch (err) {
            if (gen !== this.generation) return { session: null, reason: 'The room was reset.' };
            return {
              session: null,
              reason: `The helper could not start: ${errorMessage(err)}.`,
            };
          }
        }
        if (gen !== this.generation) return { session: null, reason: 'The room was reset.' };
        if (this.helperSession !== existing) {
          return { session: null, reason: 'The helper was replaced.' };
        }
        return { session: existing };
      }
    }

    const selected = this.selectHelperModel();
    let carried: HelperInboxItem[] = [];
    if (existing) carried = await this.discardHelperSession(existing);
    const orphaned = carried.map((item) => item.text);
    if (!selected) {
      return {
        session: null,
        reason: 'No helper model is available (enable a claude-code or openai model).',
        orphaned,
      };
    }
    let connector: Connector;
    try {
      connector = this.createHelperConnector(selected, this.cwd);
    } catch (err) {
      return {
        session: null,
        reason: `The helper could not be created: ${errorMessage(err)}.`,
        orphaned,
      };
    }
    const session: HelperSession = {
      model: selected,
      connector,
      started: false,
      firstTurnDone: false,
      lastDelivered: 0,
      status: 'starting',
      streaming: null,
      turnStartedAt: null,
      turnToken: 0,
      interruptRequested: false,
      inbox: carried,
      activeLoop: null,
      startPromise: null,
    };
    this.helperSession = session;
    session.startPromise = connector.start();
    try {
      await session.startPromise;
      session.started = true;
      session.startPromise = null;
      if (gen !== this.generation) {
        try {
          await connector.stop();
        } catch {
          /* ignore */
        }
        if (this.helperSession === session) this.helperSession = null;
        this.emitChange();
        return { session: null, reason: 'The room was reset.' };
      }
      if (session.status === 'starting') session.status = 'idle';
    } catch (err) {
      session.startPromise = null;
      if (this.helperSession === session) this.helperSession = null;
      // Do not await cleanup here: all concurrent waiters on startPromise must
      // return in the order they called, so their fallback messages stay ordered.
      void connector.stop().catch(() => undefined);
      return {
        session: null,
        reason: `The helper could not start: ${errorMessage(err)}.`,
        orphaned,
      };
    }
    this.emitChange();
    return { session };
  }

  private async discardHelperSession(session: HelperSession): Promise<HelperInboxItem[]> {
    const active = session.activeLoop;
    const carried = session.inbox;
    session.inbox = [];
    session.interruptRequested = true;
    this.cancelRequestsForSource('helper');
    if (session.started) {
      try {
        await session.connector.stop();
      } catch {
        /* ignore */
      }
    }
    if (active) {
      try {
        await active;
      } catch {
        /* ignore */
      }
    }
    if (this.helperSession === session) this.helperSession = null;
    this.emitChange();
    return carried;
  }

  private async routeToHelper(text: string): Promise<boolean> {
    const gen = this.generation;
    const { session, reason, orphaned } = await this.ensureHelperSession();
    if (gen !== this.generation) return true;
    if (!session) {
      const where = this.activeLoopPromise
        ? 'joins the main discussion instead'
        : 'starts a new discussion instead';
      this.addInfo(`${reason ?? 'No helper is available.'} Your message ${where}.`);
      if (orphaned) {
        for (const message of orphaned) await this.deliverToMain(message);
      }
      return false;
    }
    this.lastHelperOwnerMessage = text;
    // Chat shows it right away; helperHistory gets it when its turn starts, so
    // messages dropped by /stop helper never reach the helper later.
    this.addEntry<UserEntry>({ kind: 'user', text, to: 'helper' });
    session.inbox.push({ text });
    this.emitChange();
    if (!session.activeLoop) void this.runHelperLoop(session, gen);
    return true;
  }

  private helperContextLines(): string {
    const files = [...this.mainChangedFiles].sort();
    const fileText = files.length > 0 ? files.join(', ') : 'none known';
    return [
      'Room status for context:',
      this.statusReport(),
      '',
      `Files changed by the main models: ${fileText}`,
      'Avoid editing files the main models changed; if you need to, ask the owner first.',
    ].join('\n');
  }

  private buildHelperRequest(session: HelperSession): TurnRequest {
    const others = this.models.filter((m) => m.enabled).map((m) => m.name);
    const intro = buildHelperIntroduction(others, this.instructions);
    const fullReplay = !session.firstTurnDone;
    const raw = fullReplay
      ? this.helperHistory
      : this.helperHistory.slice(session.lastDelivered);
    // A restarted session has no memory, so a full replay includes its own
    // earlier replies; later turns skip its own messages because it remembers them.
    const unseen = fullReplay
      ? raw
      : raw.filter((h) => h.label !== 'helper' && h.label !== 'helper tool');
    session.lastDelivered = this.helperHistory.length;
    const lines = unseen.map(formatHistoryItem);
    let firstIntro = '';
    if (fullReplay) {
      session.firstTurnDone = true;
      firstIntro = intro;
    }
    const promptParts: string[] = [];
    if (firstIntro) promptParts.push(firstIntro);
    if (lines.length > 0) {
      promptParts.push((firstIntro ? 'New messages:\n' : '') + lines.join('\n'));
    } else if (!firstIntro) {
      promptParts.push('(no new messages)');
    }
    return {
      prompt: promptParts.join('\n\n'),
      intro,
      history: this.helperHistory.map((h) => ({ ...h })),
    };
  }

  private handleHelperEvent(session: HelperSession, ev: AgentEvent): void {
    switch (ev.type) {
      case 'text_delta': {
        session.streaming = (session.streaming ?? '') + ev.text;
        this.emitChange();
        return;
      }
      case 'tool': {
        if (session.streaming) {
          const text = session.streaming.replace(/\s+$/, '');
          session.streaming = null;
          if (text.trim()) {
            this.addEntry<AssistantEntry>({ kind: 'assistant', model: 'helper', text });
          }
        }
        this.addEntry<ToolEntry>({
          kind: 'tool',
          model: 'helper',
          summary: ev.summary,
          toolUseId: ev.toolUseId,
        });
        return;
      }
      case 'tool_error': {
        this.addError(ev.text, 'helper');
        return;
      }
      case 'approval':
      case 'question':
      case 'question_cancelled': {
        this.handleRequestEvent('helper', 'helper', session.connector, ev);
        return;
      }
    }
  }

  private runHelperLoop(session: HelperSession, gen: number): Promise<void> {
    if (session.activeLoop) return session.activeLoop;
    const loop = (async () => {
      await Promise.resolve();
      while (
        this.generation === gen &&
        this.helperSession === session &&
        session.inbox.length > 0
      ) {
        const item = session.inbox.shift()!;
        await this.runHelperTurn(session, item, gen);
      }
    })();
    session.activeLoop = loop;
    this.emitChange();
    const cleanup = (): void => {
      if (session.activeLoop !== loop) return;
      session.activeLoop = null;
      if (
        this.generation === gen &&
        this.helperSession === session &&
        session.inbox.length > 0
      ) {
        void this.runHelperLoop(session, gen);
      } else {
        this.emitChange();
      }
    };
    void loop.then(cleanup, cleanup);
    return loop;
  }

  private async runHelperTurn(
    session: HelperSession,
    item: HelperInboxItem,
    gen: number,
  ): Promise<void> {
    // Record this owner message and the current room facts now that its turn starts.
    this.helperHistory.push({ label: 'owner → helper', text: item.text });
    this.helperHistory.push({ label: 'status', text: this.helperContextLines() });
    session.turnToken += 1;
    const token = session.turnToken;
    session.status = 'starting';
    session.streaming = null;
    session.turnStartedAt = this.clock();
    session.interruptRequested = false;
    this.emitChange();
    const emit: TurnEmit = (ev) => {
      if (this.generation !== gen || session.turnToken !== token) return;
      if (session.interruptRequested) return;
      this.handleHelperEvent(session, ev);
    };
    let outcome: TurnOutcome;
    try {
      if (!session.started) {
        await session.connector.start();
        session.started = true;
      }
      if (this.generation !== gen || session.turnToken !== token) return;
      session.status = 'speaking';
      this.emitChange();
      const request = this.buildHelperRequest(session);
      outcome = await session.connector.sendTurn(request, emit);
    } catch (err) {
      outcome = { reason: 'error', error: errorMessage(err), unavailable: !session.started };
    }
    if (this.generation !== gen || session.turnToken !== token) return;
    if (session.interruptRequested && outcome.reason !== 'interrupted') {
      outcome = { reason: 'interrupted' };
    }
    const elapsedMs = Math.max(0, this.clock() - (session.turnStartedAt ?? this.clock()));
    if (outcome.reason === 'completed') {
      const text = (session.streaming ?? '').replace(/\s+$/, '');
      session.streaming = null;
      if (text.trim()) {
        this.addEntry<AssistantEntry>({ kind: 'assistant', model: 'helper', text, elapsedMs });
      }
    } else if (outcome.reason === 'interrupted') {
      const text = (session.streaming ?? '').replace(/\s+$/, '');
      session.streaming = null;
      if (text.trim()) {
        this.addEntry<AssistantEntry>({
          kind: 'assistant',
          model: 'helper',
          text,
          interrupted: true,
          elapsedMs,
        });
      } else {
        this.addInfo('Helper interrupted.');
      }
    } else {
      const text = (session.streaming ?? '').replace(/\s+$/, '');
      session.streaming = null;
      if (text.trim()) {
        this.addEntry<AssistantEntry>({ kind: 'assistant', model: 'helper', text, elapsedMs });
      }
      this.addError(outcome.error || 'helper turn failed', 'helper');
      if (outcome.unavailable) {
        session.status = 'unavailable';
        session.lastError = outcome.error;
      }
    }
    // Only helper requests belong to the helper turn that just ended.
    this.cancelRequestsForSource('helper');
    if (session.status !== 'unavailable') session.status = 'idle';
    session.streaming = null;
    session.turnStartedAt = null;
    session.interruptRequested = false;
    this.emitChange();
  }

  private isHelperBusy(): boolean {
    const session = this.helperSession;
    if (!session) return false;
    return (
      session.status === 'speaking' ||
      session.status === 'starting' ||
      session.activeLoop !== null ||
      session.inbox.length > 0
    );
  }

  private async stopHelper(): Promise<number> {
    const session = this.helperSession;
    if (!session) return 0;
    const dropped = session.inbox.length;
    session.inbox = [];
    session.interruptRequested = true;
    this.cancelRequestsForSource('helper');
    const active = session.activeLoop;
    const busy =
      session.status === 'speaking' || session.status === 'starting' || active !== null;
    if (busy && session.started) {
      try {
        await session.connector.interrupt();
      } catch (err) {
        this.addError(errorMessage(err), 'helper');
      }
    }
    if (active) {
      try {
        await active;
      } catch {
        /* ignore */
      }
    }
    session.streaming = null;
    session.turnStartedAt = null;
    session.interruptRequested = false;
    if (session.status === 'speaking' || session.status === 'starting') session.status = 'idle';
    this.emitChange();
    return dropped;
  }

  private async commandTell(): Promise<void> {
    const text = this.lastHelperOwnerMessage;
    if (!text) {
      this.addInfo('No message has been sent to the helper yet.');
      return;
    }
    await this.deliverToMain(text);
  }

  private async commandStop(arg: string): Promise<void> {
    if (arg.toLowerCase() !== 'helper') {
      this.addInfo('Usage: /stop helper');
      return;
    }
    if (!this.isHelperBusy()) {
      this.addInfo('The helper is not running.');
      return;
    }
    const dropped = await this.stopHelper();
    const droppedText =
      dropped > 0 ? ` Dropped ${dropped} waiting message${dropped === 1 ? '' : 's'}.` : '';
    this.addInfo(`Helper stopped.${droppedText}`);
  }

  // ── approvals and questions ──

  private findApprovalEntry(entryId: string): ApprovalEntry | undefined {
    const entry = this.entries.find((e) => e.id === entryId);
    return entry && entry.kind === 'approval' ? entry : undefined;
  }

  async answerApproval(allowed: boolean, requestId?: string): Promise<void> {
    const idx =
      requestId !== undefined
        ? this.requestQueue.findIndex((r) => r.id === requestId && r.kind === 'approval')
        : this.requestQueue.findIndex((r) => r.kind === 'approval');
    if (idx < 0) return;
    const [item] = this.requestQueue.splice(idx, 1) as ApprovalItem[];
    const entry = this.findApprovalEntry(item.entryId);
    if (entry) entry.decision = allowed ? 'approved' : 'denied';
    if (allowed && item.source === 'helper') {
      // The main models see one line per approved helper action, never its conversation.
      this.agentHistory.push({ label: 'helper tool', text: oneLine(item.summary, 200) });
    }
    if (allowed && item.source === 'main' && item.editPath) {
      this.mainChangedFiles.add(item.editPath);
    }
    try {
      await item.connector.answerApproval(item.connectorId, allowed);
    } catch (err) {
      this.addError(errorMessage(err), item.model);
    }
    // The next queued request may be one /auto can approve.
    this.maybeAutoApprove();
    this.emitChange();
  }

  /**
   * Approve eligible main requests if the /auto mode allows it, even when a
   * helper request or a question is waiting ahead of them. Helper requests are
   * never auto-approved.
   */
  private maybeAutoApprove(): void {
    if (this.autoMode === 'off' || this.autoApprovalInFlight) return;
    const item = this.requestQueue.find(
      (r): r is ApprovalItem =>
        r.kind === 'approval' &&
        r.source === 'main' &&
        (this.autoMode === 'on' ||
          (r.editPath !== undefined && isSafeProjectEdit(this.cwd, r.editPath))),
    );
    if (!item) return;
    const entry = this.findApprovalEntry(item.entryId);
    if (entry) entry.auto = true;
    this.autoApprovalInFlight = true;
    void this.answerApproval(true, item.id)
      .catch(() => undefined)
      .finally(() => {
        this.autoApprovalInFlight = false;
        this.maybeAutoApprove();
      });
  }

  async answerQuestion(line: string): Promise<void> {
    const item = this.requestQueue[0];
    if (!item || item.kind !== 'question') return;
    const question = item.questions[item.index];
    const options = question?.options ?? [];
    const trimmed = line.trim();
    if (!trimmed) {
      this.addInfo('Type an answer or choose a number.');
      return;
    }
    let answer: QuestionAnswer | null = null;
    if (options.length > 0 && /^\d+(\s*,\s*\d+)*$/.test(trimmed)) {
      const nums = trimmed.split(',').map((s) => Number(s.trim()));
      if (nums.every((n) => Number.isInteger(n) && n >= 1 && n <= options.length)) {
        const picks = question.multiSelect ? [...new Set(nums)] : [nums[0]];
        answer = {
          id: question.id,
          selected: picks.map((n) => options[n - 1].label),
        };
      }
    }
    if (!answer) {
      answer = { id: question.id, selected: [], custom: trimmed };
    }
    item.answers.push(answer);
    item.index += 1;
    const echo = answer.selected.length > 0 ? answer.selected.join(', ') : answer.custom ?? '';
    this.addEntry<AnswerEntry>({ kind: 'answer', model: item.model, text: echo });
    if (item.index >= item.questions.length) {
      this.requestQueue.shift();
      try {
        await item.connector.answerQuestion(item.connectorId, item.answers);
      } catch (err) {
        this.addError(errorMessage(err), item.model);
      }
    }
    this.emitChange();
  }

  private markQuestionCancelled(item: QuestionItem): void {
    for (const entryId of item.entryIds) {
      const entry = this.entries.find((e) => e.id === entryId);
      if (entry && entry.kind === 'question') entry.cancelled = true;
    }
  }

  private async cancelCurrentQuestion(): Promise<void> {
    const item = this.requestQueue[0];
    if (!item || item.kind !== 'question') return;
    this.requestQueue.shift();
    this.markQuestionCancelled(item);
    try {
      await item.connector.cancelQuestion(item.connectorId);
    } catch (err) {
      this.addError(errorMessage(err), item.model);
    }
    this.addInfo('Question cancelled.');
    this.emitChange();
  }

  /**
   * Cancel pending requests from one source; other sources' requests stay.
   * Used when that source's turn ends or is stopped.
   */
  cancelRequestsForSource(source: RequestSource): void {
    const removed = this.requestQueue.filter((r) => r.source === source);
    if (removed.length === 0) return;
    this.requestQueue = this.requestQueue.filter((r) => r.source !== source);
    let cancelledQuestions = 0;
    for (const item of removed) {
      if (item.kind === 'approval') {
        const entry = this.findApprovalEntry(item.entryId);
        if (entry && !entry.decision) entry.decision = 'cancelled';
      } else {
        cancelledQuestions += 1;
        this.markQuestionCancelled(item);
      }
    }
    if (cancelledQuestions > 0) {
      this.addInfo(cancelledQuestions === 1 ? 'Question cancelled.' : 'Questions cancelled.');
    } else {
      this.emitChange();
    }
  }

  // ── interrupt ──

  async interrupt(): Promise<void> {
    // Esc first rejects/cancels the request on screen; only the next Esc
    // interrupts the speaker and stops the discussion.
    const top = this.requestQueue[0];
    if (top) {
      if (top.kind === 'question') await this.cancelCurrentQuestion();
      else await this.answerApproval(false, top.id);
      return;
    }
    if (!this.currentSpeaker && !this.activeLoopPromise) {
      if (this.currentDiscussion?.pausedAtLimit) {
        this.currentDiscussion = null;
        this.emitChange();
        return;
      }
      if (this.isHelperBusy()) {
        await this.stopHelper();
      }
      return;
    }
    this.interruptRequested = true;
    // Stopping the main discussion cancels only main requests, never a helper's.
    this.cancelRequestsForSource('main');
    const speaker = this.currentSpeaker;
    this.emitChange();
    if (speaker) {
      try {
        await speaker.connector.interrupt();
      } catch (err) {
        this.addError(errorMessage(err), speaker.name);
      }
    }
    const loop = this.activeLoopPromise;
    if (loop) {
      try {
        await loop;
      } catch {
        /* ignore */
      }
    }
    this.emitChange();
  }

  private addDshWarning(name: string): void {
    this.addInfo(`${name} has no approval prompts and can change files without asking.`);
  }

  private addDshWarnings(): void {
    for (const m of this.models) {
      if (m.enabled && m.config.type === 'dsh') this.addDshWarning(m.name);
    }
  }

  // ── shutdown ──

  async shutdown(): Promise<void> {
    this.generation++;
    this.turnToken++;
    this.interruptRequested = true;
    this.currentDiscussion = null;
    this.queued = [];
    this.requestQueue = [];
    this.currentSpeaker = null;
    this.streaming = null;
    const activeLoop = this.activeLoopPromise;
    this.activeLoopPromise = null;
    const helperSession = this.helperSession;
    this.helperSession = null;
    if (helperSession) {
      helperSession.inbox = [];
      helperSession.interruptRequested = true;
    }
    const stops = this.models.map((m) => m.connector.stop().catch(() => undefined));
    if (helperSession) stops.push(helperSession.connector.stop().catch(() => undefined));
    await Promise.allSettled([
      ...stops,
      activeLoop?.catch(() => undefined),
      helperSession?.activeLoop?.catch(() => undefined),
    ]);
    this.emitChange();
  }
}

function modelDetail(config: ModelConfig): string {
  switch (config.type) {
    case 'dsh':
      return 'default permissions may run commands without asking';
    case 'claude-code':
      return 'tool approvals via manual mode';
    case 'openai':
      return 'chat only (no tools)';
    default:
      return '';
  }
}

// Keep unused imports referenced for type-only clarity in tests/docs.
export type { HistoryItem };
export { MemoryStorage };

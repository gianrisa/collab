export type ModelKind = 'claude-code' | 'dsh' | 'openai';

export interface ModelConfig {
  name: string;
  type: ModelKind;
  command?: string;
  enabled?: boolean;
  baseUrl?: string;
  model?: string;
  apiKeyEnv?: string;
}

export interface Config {
  turnLimit: number;
  models: ModelConfig[];
  /** Preferred model name for the helper session (optional). */
  helper?: string;
}

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface Question {
  id?: string;
  header?: string;
  question: string;
  detail?: string;
  options?: QuestionOption[];
  multiSelect?: boolean;
}

export interface QuestionAnswer {
  id?: string;
  selected: string[];
  custom?: string;
}

export interface BaseEntry {
  id: string;
  ts: number;
}

export interface UserEntry extends BaseEntry {
  kind: 'user';
  text: string;
  /** Set when the owner sent this message to the helper instead of the room. */
  to?: 'helper';
}

export type AgreementMark = 'agree' | 'continue';

export interface AssistantEntry extends BaseEntry {
  kind: 'assistant';
  model: string;
  text: string;
  mark?: AgreementMark;
  interrupted?: boolean;
  elapsedMs?: number;
}

export interface ToolEntry extends BaseEntry {
  kind: 'tool';
  model: string;
  summary: string;
  /** Connector id linking this call to its approval request, when there is one. */
  toolUseId?: string;
}

export interface InfoEntry extends BaseEntry {
  kind: 'info';
  text: string;
}

export interface ErrorEntry extends BaseEntry {
  kind: 'error';
  model?: string;
  text: string;
}

export interface ApprovalEntry extends BaseEntry {
  kind: 'approval';
  model: string;
  approvalId: string;
  summary: string;
  /** Connector id of the tool call this request approves, when known. */
  toolUseId?: string;
  decision?: 'approved' | 'denied' | 'cancelled';
  /** True when the approval was granted by /auto rather than the owner. */
  auto?: boolean;
}

export interface QuestionEntry extends BaseEntry {
  kind: 'question';
  model: string;
  question: Question;
  index: number;
  total: number;
  cancelled?: boolean;
}

export interface AnswerEntry extends BaseEntry {
  kind: 'answer';
  model: string;
  text: string;
}

export type ChatEntry =
  | UserEntry
  | AssistantEntry
  | ToolEntry
  | InfoEntry
  | ErrorEntry
  | ApprovalEntry
  | QuestionEntry
  | AnswerEntry;

export interface HistoryItem {
  label: string;
  text: string;
}

export interface TurnRequest {
  /** Text sent to stateful agents: introduction (first turn) plus unseen room entries. */
  prompt: string;
  /** Room introduction and discussion rules (for stateless agents). */
  intro: string;
  /** Full labelled room history (for stateless agents). */
  history: HistoryItem[];
}

export type AgentEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'tool'; summary: string; toolUseId?: string }
  | { type: 'tool_error'; text: string }
  | {
      type: 'approval';
      approvalId: string;
      summary: string;
      /** Connector id of the matching tool call, when known. */
      toolUseId?: string;
      /** The file this request edits; set only for known file-editing tools. */
      editPath?: string;
    }
  | { type: 'question'; questionId: string; questions: Question[] }
  | { type: 'question_cancelled'; questionId: string };

export interface TurnOutcome {
  reason: 'completed' | 'interrupted' | 'error';
  error?: string;
  /** True when the agent cannot be used again until /on <name>. */
  unavailable?: boolean;
}

export type TurnEmit = (event: AgentEvent) => void;

export interface Connector {
  readonly name: string;
  start(): Promise<void>;
  sendTurn(request: TurnRequest, emit: TurnEmit): Promise<TurnOutcome>;
  interrupt(): Promise<void>;
  answerApproval(approvalId: string, allowed: boolean): Promise<void>;
  answerQuestion(questionId: string, answers: QuestionAnswer[]): Promise<void>;
  cancelQuestion(questionId: string): Promise<void>;
  stop(): Promise<void>;
}

export type ModelStatus = 'off' | 'idle' | 'starting' | 'speaking' | 'unavailable';

export interface ModelState {
  name: string;
  type: ModelKind;
  enabled: boolean;
  available: boolean;
  status: ModelStatus;
  detail?: string;
}

export type AutoMode = 'off' | 'edits' | 'on';

export type HelperStatus = 'none' | 'idle' | 'starting' | 'speaking' | 'unavailable';

export interface HelperState {
  /** Base model config name selected for the helper, or null when none is available. */
  model: string | null;
  status: HelperStatus;
  queued: number;
  streaming: string | null;
  lastError?: string;
}

/** Where a pending approval or question came from. */
export type RequestSource = 'main' | 'helper';

export interface PendingApproval {
  /** Room-unique request id, not the connector's own id. */
  id: string;
  source: RequestSource;
  model: string;
  summary: string;
}

export interface PendingQuestion {
  /** Room-unique request id, not the connector's own id. */
  requestId: string;
  source: RequestSource;
  model: string;
  questions: Question[];
  index: number;
  answers: QuestionAnswer[];
}

export interface RoomState {
  sessionId: string;
  cwd: string;
  entries: ChatEntry[];
  models: ModelState[];
  currentSpeaker: string | null;
  turn: number;
  limit: number;
  limitReached: boolean;
  streaming: { model: string; text: string } | null;
  helper: HelperState;
  pendingApproval: PendingApproval | null;
  pendingQuestion: PendingQuestion | null;
  queued: string[];
  /** What /auto approves without asking: nothing, project file edits, or everything. */
  autoMode: AutoMode;
  busy: boolean;
  active: boolean;
  turnStartedAt: number | null;
  mode: 'idle' | 'discussion' | 'mention';
}

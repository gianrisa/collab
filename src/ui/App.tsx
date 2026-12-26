import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, useInput, useWindowSize } from 'ink';
import os from 'node:os';
import type { DiscussionEngine } from '../discussion.js';
import type {
  ApprovalEntry,
  AssistantEntry,
  ChatEntry,
  ModelState,
  QuestionEntry,
  RoomState,
  ToolEntry,
} from '../types.js';
import { displayWidth, expandTabs, formatDuration, takeByWidth } from '../util.js';

interface Segment {
  text: string;
  color?: string;
  dim?: boolean;
  bold?: boolean;
  inverse?: boolean;
}

type VisualLine = Segment[];

const MODEL_COLORS = ['cyan', 'magenta', 'green', 'yellow', 'blue', 'red', 'cyan', 'green'];
const OWNER_COLOR = 'white';

function modelColor(state: RoomState, name: string): string {
  if (name === 'helper') return 'magenta';
  const idx = state.models.findIndex((m) => m.name === name);
  if (idx < 0) return 'white';
  return MODEL_COLORS[idx % MODEL_COLORS.length];
}

function wrapText(text: string, width: number): string[] {
  const w = Math.max(1, width);
  const out: string[] = [];
  for (const rawLine of expandTabs(String(text ?? '')).split(/\r?\n/)) {
    if (rawLine === '') {
      out.push('');
      continue;
    }
    let remaining = rawLine;
    while (displayWidth(remaining) > w) {
      let cutIdx = 0;
      let cutWidth = 0;
      let spaceIdx = -1;
      let spaceWidth = 0;
      for (const ch of remaining) {
        const cw = ch === '\t' ? 4 - (cutWidth % 4) : displayWidth(ch);
        if (cutWidth + cw > w) break;
        cutIdx += ch.length;
        cutWidth += cw;
        if (ch === ' ') {
          spaceIdx = cutIdx;
          spaceWidth = cutWidth;
        }
      }
      if (cutIdx === 0) {
        // A single wide character wider than the available columns: still make progress.
        const first = [...remaining][0] ?? '';
        cutIdx = first.length;
        cutWidth = displayWidth(first);
      }
      // Prefer breaking at a space, unless it would leave the line empty.
      const breakAt = spaceIdx > 0 ? spaceIdx : cutIdx;
      out.push(remaining.slice(0, breakAt));
      remaining = remaining.slice(breakAt).replace(/^ /, '');
      void spaceWidth;
    }
    out.push(remaining);
  }
  return out.length > 0 ? out : [''];
}

function prefixedLines(
  firstPrefix: Segment,
  continuationPrefix: string,
  text: string,
  width: number,
  textSeg: Omit<Segment, 'text'>,
): VisualLine[] {
  const prefixLen = displayWidth(firstPrefix.text);
  const contLen = displayWidth(continuationPrefix);
  const avail = Math.max(4, width - Math.max(prefixLen, contLen));
  const wrapped = wrapText(text, avail);
  return wrapped.map((line, i) => {
    if (i === 0) {
      const segs: Segment[] = [firstPrefix];
      if (line) segs.push({ ...textSeg, text: line });
      return segs;
    }
    const segs: Segment[] = [{ text: continuationPrefix }];
    if (line) segs.push({ ...textSeg, text: line });
    return segs;
  });
}

function lineWidth(line: VisualLine): number {
  return line.reduce((n, s) => n + displayWidth(s.text), 0);
}

function labelFor(state: RoomState): number {
  const names = ['you', 'helper', ...state.models.map((m) => m.name), '→'];
  return Math.max(5, Math.min(14, Math.max(...names.map((n) => n.length)) + 2));
}

function assistantLines(
  state: RoomState,
  entry: AssistantEntry,
  width: number,
  labelWidth: number,
): VisualLine[] {
  const label = `${entry.model.padEnd(labelWidth)}`;
  const color = modelColor(state, entry.model);
  const prefix: Segment = { text: label, color, bold: true };
  const cont = ' '.repeat(labelWidth);
  const lines = prefixedLines(prefix, cont, entry.text, width, { color: undefined });
  const last = lines[lines.length - 1];
  const markers: Segment[] = [];
  if (entry.mark === 'agree') markers.push({ text: '  · agree', color: 'green', dim: true });
  else if (entry.mark === 'continue') markers.push({ text: '  · continue', color: 'yellow', dim: true });
  if (entry.interrupted) markers.push({ text: '  · interrupted', color: 'yellow', dim: true });
  if (entry.elapsedMs !== undefined && entry.elapsedMs >= 1000) {
    markers.push({ text: `  · ${formatDuration(entry.elapsedMs)}`, dim: true });
  }
  if (markers.length) {
    const lastLen = lineWidth(last);
    const markerLen = markers.reduce((n, s) => n + displayWidth(s.text), 0);
    if (last[last.length - 1]?.text?.trim() === '') {
      last.splice(last.length - 1, 1, ...markers);
    } else if (lastLen + markerLen > width) {
      lines.push([{ text: ' '.repeat(labelWidth) }, ...markers]);
    } else {
      last.push(...markers);
    }
  }
  return lines;
}

function toolLines(model: string, summary: string, width: number): VisualLine[] {
  const prefix = '  ⚙ ';
  return prefixedLines(
    { text: prefix, color: 'gray' },
    '    ',
    summary,
    width,
    { color: 'gray' },
  ).map((line) => line.map((s) => ({ ...s })));
}

type ActionCategory = 'command' | 'edit' | 'read' | 'search' | 'other';

const ACTION_LABELS: Record<ActionCategory, [string, string]> = {
  command: ['command', 'commands'],
  edit: ['edit', 'edits'],
  read: ['read', 'reads'],
  search: ['search', 'searches'],
  other: ['tool', 'tools'],
};

const ACTION_ORDER: ActionCategory[] = ['command', 'edit', 'read', 'search', 'other'];

function summaryFirstLine(summary: string): string {
  return String(summary ?? '').split(/\r?\n/)[0].trim();
}

function actionCategory(summary: string): ActionCategory {
  const head = summaryFirstLine(summary);
  if (/^run:/i.test(head)) return 'command';
  if (/^(edit|write|multiedit|notebookedit|apply_patch|patch|create|str_replace)\b/i.test(head)) {
    return 'edit';
  }
  if (/^read\b/i.test(head)) return 'read';
  if (/^(glob|grep|search|webfetch|websearch|find)\b/i.test(head)) return 'search';
  return 'other';
}

function toolLinkKey(model: string, toolUseId: string): string {
  return `${model}\u0000${toolUseId}`;
}

/** Every tool-use id that has an approval entry. The approval entry represents
 *  that action, so the matching tool entry is hidden while folded: a pending
 *  or denied call must not be counted as something that ran. */
function linkedToolKeys(entries: ChatEntry[]): Set<string> {
  const keys = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === 'approval' && entry.toolUseId) {
      keys.add(toolLinkKey(entry.model, entry.toolUseId));
    }
  }
  return keys;
}

function isLinkedTool(entry: ChatEntry, linked: Set<string>): boolean {
  return (
    entry.kind === 'tool' &&
    Boolean(entry.toolUseId && linked.has(toolLinkKey(entry.model, entry.toolUseId)))
  );
}

/** Tool calls and approved (or auto-approved) requests fold into a one-line
 *  per-model summary unless details are shown. Errors, denials, cancellations
 *  and pending requests never fold; linked tool calls are represented by their
 *  approval entry. */
function isCompactFoldable(
  entry: ChatEntry,
  linked: Set<string>,
): entry is ToolEntry | ApprovalEntry {
  if (entry.kind === 'tool') return !isLinkedTool(entry, linked);
  if (entry.kind === 'approval') return entry.decision === 'approved';
  return false;
}

/** True when Ctrl+O has anything to show or hide. */
function hasCollapsible(entries: ChatEntry[]): boolean {
  return entries.some(
    (e) => e.kind === 'tool' || (e.kind === 'approval' && e.decision === 'approved'),
  );
}

function foldedLines(
  model: string,
  group: (ToolEntry | ApprovalEntry)[],
  width: number,
): VisualLine[] {
  const counts: Record<ActionCategory, number> = { command: 0, edit: 0, read: 0, search: 0, other: 0 };
  for (const entry of group) counts[actionCategory(entry.summary)] += 1;
  const parts = ACTION_ORDER.filter((c) => counts[c] > 0).map((c) => {
    const n = counts[c];
    const [one, many] = ACTION_LABELS[c];
    return `${n} ${n === 1 ? one : many}`;
  });
  return toolLines(model, `${model}: ${parts.join(', ')}`, width);
}

function questionLines(entry: QuestionEntry, width: number): VisualLine[] {
  const header = entry.question.header ? `[${entry.question.header}] ` : '';
  const num = entry.total > 1 ? ` (${entry.index + 1}/${entry.total})` : '';
  const cancelled = entry.cancelled ? ' (cancelled)' : '';
  let text = `${header}${entry.question.question}${num}${cancelled}`;
  if (entry.question.detail) text += `\n${entry.question.detail}`;
  if (entry.question.options?.length) {
    entry.question.options.forEach((o, i) => {
      text += `\n  ${i + 1}) ${o.label}${o.description ? ` — ${o.description}` : ''}`;
    });
  }
  return prefixedLines(
    { text: '? ', color: 'yellow', bold: true },
    '  ',
    text,
    width,
    { color: 'yellow' },
  );
}

function entryLines(state: RoomState, entry: ChatEntry, width: number, labelWidth: number): VisualLine[] {
  switch (entry.kind) {
    case 'user': {
      if (entry.to === 'helper') {
        const label = 'you → helper '.padEnd(Math.max(labelWidth, 13));
        return prefixedLines(
          { text: label, color: OWNER_COLOR, bold: true },
          ' '.repeat(label.length),
          entry.text,
          width,
          { color: OWNER_COLOR },
        );
      }
      return prefixedLines(
        { text: 'you'.padEnd(labelWidth), color: OWNER_COLOR, bold: true },
        ' '.repeat(labelWidth),
        entry.text,
        width,
        { color: OWNER_COLOR },
      );
    }
    case 'assistant':
      return assistantLines(state, entry, width, labelWidth);
    case 'tool':
      return toolLines(entry.model, entry.summary, width);
    case 'info': {
      const wrapped = wrapText(entry.text, Math.max(4, width - 4));
      return wrapped.map((line, i) => [
        { text: i === 0 ? '  · ' : '    ', color: 'gray' },
        { text: line, color: 'gray', dim: true },
      ]);
    }
    case 'error': {
      const text = entry.model ? `${entry.model}: ${entry.text}` : entry.text;
      return prefixedLines(
        { text: '! ', color: 'red', bold: true },
        '  ',
        text,
        width,
        { color: 'red' },
      );
    }
    case 'approval': {
      if (!entry.decision) return [];
      const suffix =
        entry.decision === 'approved'
          ? entry.auto
            ? ' (auto-approved)'
            : ' (approved)'
          : entry.decision === 'denied'
            ? ' (denied)'
            : ' (cancelled)';
      const text = `${entry.model} wants to ${entry.summary}${suffix}`;
      return prefixedLines(
        { text: '! ', color: entry.decision === 'approved' ? 'green' : 'red' },
        '  ',
        text,
        width,
        { color: entry.decision === 'approved' ? 'green' : 'red', dim: entry.decision === 'cancelled' },
      );
    }
    case 'question':
      return questionLines(entry, width);
    case 'answer':
      return prefixedLines(
        { text: 'you'.padEnd(labelWidth), color: OWNER_COLOR, bold: true },
        ' '.repeat(labelWidth),
        `↳ ${entry.text}`,
        width,
        { color: OWNER_COLOR, dim: true },
      );
    default:
      return [];
  }
}

function truncatePlain(text: string, width: number): string {
  if (displayWidth(text) <= width) return text;
  if (width <= 1) return takeByWidth(text, Math.max(0, width)).text;
  return takeByWidth(text, width - 1).text + '…';
}

function padPlain(text: string, width: number): string {
  const w = displayWidth(text);
  if (w >= width) return takeByWidth(text, width).text;
  return text + ' '.repeat(width - w);
}

function renderSegments(segs: Segment[], key: string): React.ReactNode {
  return (
    <Text key={key} wrap="truncate-end">
      {segs.map((s, i) => (
        <Text key={i} color={s.color} dimColor={s.dim} bold={s.bold} inverse={s.inverse}>
          {s.text}
        </Text>
      ))}
    </Text>
  );
}

function modelDot(m: ModelState, color: string): Segment {
  if (!m.enabled) return { text: `○ ${m.name}`, color: 'gray', dim: true };
  if (!m.available) return { text: `× ${m.name}`, color: 'red' };
  return { text: `● ${m.name}`, color };
}

export interface AppProps {
  engine: DiscussionEngine;
}

export function App({ engine }: AppProps): React.ReactElement {
  const { columns, rows } = useWindowSize();
  const cols = Math.max(40, columns || 100);
  const totalRows = Math.max(10, rows || 30);
  const innerWidth = Math.max(20, cols - 4);

  const [state, setState] = useState<RoomState>(() => engine.getState());
  const [input, setInput] = useState('');
  const [cursor, setCursor] = useState(0);
  const [scroll, setScroll] = useState<{ follow: boolean; top: number }>({ follow: true, top: 0 });
  const [approvalScroll, setApprovalScroll] = useState(0);
  const [showDetails, setShowDetails] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [ctrlCWarn, setCtrlCWarn] = useState(false);
  const ctrlCTimer = useRef<NodeJS.Timeout | null>(null);
  const quitting = useRef(false);
  const totalLinesRef = useRef(0);
  const chatHeightRef = useRef(1);
  const approvalPanelRef = useRef({ overflow: false, contentRows: 1, maxScroll: 0 });
  const stateRef = useRef(state);
  stateRef.current = state;
  // Refs keep fast keystrokes (y then Enter before a redraw) consistent with the
  // text and request that were actually on screen when typing started.
  const inputRef = useRef('');
  const cursorRef = useRef(0);
  const requestBindingRef = useRef<
    { requestId: string | null; questionIndex: number | null } | undefined
  >(undefined);

  const displayedRequestInfo = (
    shown: RoomState,
  ): { key: string | null; requestId: string | null; questionIndex: number | null } => {
    if (shown.pendingApproval) {
      const id = shown.pendingApproval.id;
      return { key: `approval:${id}`, requestId: id, questionIndex: null };
    }
    if (shown.pendingQuestion) {
      const id = shown.pendingQuestion.requestId;
      const index = shown.pendingQuestion.index;
      return { key: `question:${id}:${index}`, requestId: id, questionIndex: index };
    }
    return { key: null, requestId: null, questionIndex: null };
  };
  // When the request (or question number) currently on screen first appeared.
  const displayRef = useRef<{ key: string | null; since: number }>({
    key: null,
    since: Date.now(),
  });
  const shownOnScreen = displayedRequestInfo(state);
  if (displayRef.current.key !== shownOnScreen.key) {
    displayRef.current = { key: shownOnScreen.key, since: Date.now() };
  }
  const updateCursor = (next: number): void => {
    cursorRef.current = next;
    setCursor(next);
  };
  const updateInput = (next: string, nextCursor: number): void => {
    inputRef.current = next;
    cursorRef.current = nextCursor;
    if (next.length === 0) requestBindingRef.current = undefined;
    setInput(next);
    setCursor(nextCursor);
  };

  useEffect(() => {
    const unsubscribe = engine.subscribe((next) => setState(next));
    return unsubscribe;
  }, [engine]);

  useEffect(() => {
    setScroll({ follow: true, top: 0 });
  }, [state.sessionId]);

  useEffect(() => {
    if (!state.turnStartedAt && !state.busy) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    timer.unref?.();
    return () => clearInterval(timer);
  }, [state.turnStartedAt, state.busy]);

  useEffect(() => {
    return () => {
      if (ctrlCTimer.current) clearTimeout(ctrlCTimer.current);
    };
  }, []);

  const quit = async () => {
    if (quitting.current) return;
    quitting.current = true;
    try {
      await engine.shutdown();
    } catch {
      /* ignore */
    }
    process.exit(0);
  };

  const labelWidth = useMemo(() => labelFor(state), [state.models]);

  // Build the pending approval panel: its summary lines plus a pinned y/n
  // prompt. When the summary is taller than the screen allows, it scrolls
  // inside the panel instead of pushing the prompt (or the bottom of the
  // request) off screen.
  const pendingApproval = state.pendingApproval;
  const approvalId = pendingApproval?.id ?? '';
  useEffect(() => {
    setApprovalScroll(0);
  }, [approvalId]);

  const approvalSummary: VisualLine[] = useMemo(() => {
    if (!pendingApproval) return [];
    const color = modelColor(state, pendingApproval.model);
    const wrapped = wrapText(
      `! ${pendingApproval.model} wants to ${pendingApproval.summary}`,
      innerWidth,
    );
    return wrapped.map((line, i) => [
      { text: line, color: i === 0 ? color : 'yellow', bold: i === 0 },
    ]);
  }, [pendingApproval, state.models, innerWidth]);

  const maxPanelRows = Math.max(3, totalRows - 6);
  let approvalVisible: VisualLine[] = [];
  let approvalFooter: VisualLine[] = [];
  let approvalOverflow = false;
  let approvalContentRows = 1;
  if (pendingApproval) {
    const totalSummary = approvalSummary.length;
    const promptText = '[y]es / [n]o + Enter';
    const plainPromptRows = wrapText(promptText, innerWidth).length;
    approvalOverflow = totalSummary + plainPromptRows > maxPanelRows;
    if (!approvalOverflow) {
      approvalVisible = approvalSummary;
      approvalFooter = wrapText(promptText, innerWidth).map((line) => [
        { text: line, color: 'yellow', bold: true },
      ]);
    } else {
      approvalContentRows = Math.max(1, maxPanelRows - 2);
      let approvalStart = 0;
      for (let pass = 0; pass < 3; pass++) {
        approvalStart = Math.min(
          Math.max(0, approvalScroll),
          Math.max(0, totalSummary - approvalContentRows),
        );
        const end = Math.min(totalSummary, approvalStart + approvalContentRows);
        const note = `lines ${approvalStart + 1}–${end} of ${totalSummary} · PgUp/PgDn to scroll · ${promptText}`;
        approvalFooter = wrapText(note, innerWidth).map((line) => [
          { text: line, color: 'yellow', bold: true },
        ]);
        const nextRows = Math.max(1, maxPanelRows - approvalFooter.length);
        if (nextRows === approvalContentRows) break;
        approvalContentRows = nextRows;
      }
      approvalStart = Math.min(
        Math.max(0, approvalScroll),
        Math.max(0, totalSummary - approvalContentRows),
      );
      approvalVisible = approvalSummary.slice(approvalStart, approvalStart + approvalContentRows);
    }
  }
  const approvalPanelRows = pendingApproval
    ? approvalVisible.length + approvalFooter.length
    : 0;
  approvalPanelRef.current = {
    overflow: approvalOverflow,
    contentRows: approvalContentRows,
    maxScroll: Math.max(0, approvalSummary.length - approvalContentRows),
  };

  const fixedRows = 1 + 1 + 1 + 1 + (pendingApproval ? 1 + approvalPanelRows : 0);
  const chatHeight = Math.max(1, totalRows - fixedRows);
  chatHeightRef.current = chatHeight;

  // Build all chat lines.
  const chatLines: VisualLine[] = useMemo(() => {
    const lines: VisualLine[] = [];
    if (state.entries.length === 0 && !state.streaming) {
      lines.push([{ text: '  Ask a question, or mention models with @name.', color: 'gray', dim: true }]);
      lines.push([{ text: `  cwd: ${state.cwd}`, color: 'gray', dim: true }]);
    }
    const linked = linkedToolKeys(state.entries);
    let i = 0;
    while (i < state.entries.length) {
      const entry = state.entries[i];
      if (showDetails) {
        lines.push(...entryLines(state, entry, innerWidth, labelWidth));
        i++;
        continue;
      }
      if (isLinkedTool(entry, linked)) {
        i++;
        continue;
      }
      if (!isCompactFoldable(entry, linked)) {
        lines.push(...entryLines(state, entry, innerWidth, labelWidth));
        i++;
        continue;
      }
      const model = entry.model;
      const group: (ToolEntry | ApprovalEntry)[] = [];
      while (i < state.entries.length) {
        const next = state.entries[i];
        if (isLinkedTool(next, linked)) {
          i++;
          continue;
        }
        if (!isCompactFoldable(next, linked) || next.model !== model) break;
        group.push(next);
        i++;
      }
      lines.push(...foldedLines(model, group, innerWidth));
    }
    if (state.streaming) {
      const label = state.streaming.model.padEnd(labelWidth);
      const color = modelColor(state, state.streaming.model);
      const sLines = prefixedLines(
        { text: label, color, bold: true },
        ' '.repeat(labelWidth),
        state.streaming.text + '▌',
        innerWidth,
        { color: undefined },
      );
      lines.push(...sLines);
    }
    if (state.helper.streaming) {
      const label = 'helper'.padEnd(labelWidth);
      const color = modelColor(state, 'helper');
      const sLines = prefixedLines(
        { text: label, color, bold: true },
        ' '.repeat(labelWidth),
        state.helper.streaming + '▌',
        innerWidth,
        { color: undefined },
      );
      lines.push(...sLines);
    }
    return lines;
  }, [
    state.entries,
    state.streaming,
    state.helper.streaming,
    state.models,
    innerWidth,
    labelWidth,
    state.cwd,
    showDetails,
  ]);

  totalLinesRef.current = chatLines.length;
  const maxTop = Math.max(0, chatLines.length - chatHeight);
  const top = scroll.follow ? maxTop : Math.min(Math.max(0, scroll.top), maxTop);
  const visibleChat = chatLines.slice(top, top + chatHeight);

  // Input row.
  const pendingQuestion = state.pendingQuestion;
  const currentQuestion =
    pendingQuestion && pendingQuestion.questions[pendingQuestion.index]
      ? pendingQuestion.questions[pendingQuestion.index]
      : undefined;
  const inputPrefix = pendingQuestion ? '? ' : '> ';
  const helperReady = state.helper.status !== 'none' && state.helper.status !== 'unavailable';
  const placeholder = pendingQuestion
    ? `answer ${pendingQuestion.model}: ${currentQuestion?.question ?? ''}`
    : state.pendingApproval
      ? state.busy
        ? 'type y or n, then Enter (other text continues)'
        : 'type y or n, then Enter'
      : state.busy
        ? helperReady
          ? 'Message the helper (main discussion keeps running)…'
          : 'Type to join the discussion after this turn…'
        : 'Message the room…';
  let inputSegments: Segment[];
  if (input.length === 0) {
    inputSegments = [
      { text: inputPrefix, color: pendingQuestion ? 'yellow' : 'white', bold: true },
      { text: truncatePlain(placeholder, innerWidth - inputPrefix.length), color: 'gray', dim: true },
    ];
  } else {
    const maxInput = Math.max(1, innerWidth - inputPrefix.length - 1);
    let shown = input;
    let shownCursor = cursor;
    if (shown.length > maxInput) {
      const start = Math.max(0, Math.min(cursor - maxInput + 1, input.length - maxInput));
      shown = input.slice(start, start + maxInput);
      shownCursor = cursor - start;
    }
    const before = shown.slice(0, shownCursor);
    const after = shown.slice(shownCursor);
    if (after.length > 0) {
      inputSegments = [
        { text: inputPrefix, color: pendingQuestion ? 'yellow' : 'white', bold: true },
        { text: before },
        { text: after[0], inverse: true },
        { text: after.slice(1) },
      ];
    } else {
      inputSegments = [
        { text: inputPrefix, color: pendingQuestion ? 'yellow' : 'white', bold: true },
        { text: before },
        { text: ' ', inverse: true },
      ];
    }
  }

  // Header.
  const home = os.homedir();
  const shortCwd = state.cwd.startsWith(home) ? '~' + state.cwd.slice(home.length) : state.cwd;
  const titleText = truncatePlain(
    `collab ─ ${shortCwd} ─ turn ${state.turn}/${state.limit}`,
    Math.max(10, cols - 4),
  );
  const headerFill = Math.max(0, cols - displayWidth(titleText) - 4);

  // Footer.
  const footerStatus: Segment[] = [];
  state.models.forEach((m, i) => {
    if (i > 0) footerStatus.push({ text: '  ' });
    footerStatus.push(modelDot(m, MODEL_COLORS[i % MODEL_COLORS.length]));
  });
  for (const m of state.models) {
    if (m.enabled && m.type === 'dsh') {
      footerStatus.push({ text: `  · ${m.name} (no approvals)`, color: 'yellow' });
    }
  }
  if (state.autoMode === 'edits') {
    footerStatus.push({ text: '  · AUTO-APPROVE EDITS', color: 'yellow', bold: true });
  } else if (state.autoMode === 'on') {
    footerStatus.push({ text: '  · AUTO-APPROVE ON', color: 'red', bold: true });
  }
  if (hasCollapsible(state.entries)) {
    footerStatus.push({
      text: showDetails ? '  · Ctrl+O: compact' : '  · Ctrl+O: details',
      dim: true,
    });
  }
  if (state.queued.length > 0) {
    footerStatus.push({ text: `  · ${state.queued.length} queued`, color: 'yellow' });
  }
  if (state.helper.status === 'speaking' || state.helper.status === 'starting') {
    footerStatus.push({ text: '  · helper working', color: 'magenta' });
  } else if (state.helper.queued > 0) {
    footerStatus.push({ text: `  · ${state.helper.queued} helper waiting`, color: 'yellow' });
  }
  if (!scroll.follow) {
    footerStatus.push({ text: '  · scrolled up — PgDn for newest', color: 'yellow' });
  }
  if (state.turnStartedAt) {
    footerStatus.push({
      text: `  · ${formatDuration(Math.max(0, now - state.turnStartedAt))}`,
      dim: true,
    });
  }
  if (ctrlCWarn) {
    footerStatus.push({ text: '  Press Ctrl+C again to quit', color: 'yellow', bold: true });
  } else if (state.limitReached) {
    footerStatus.push({ text: '  limit reached — /continue for more', color: 'yellow' });
  } else if (state.busy) {
    footerStatus.push({ text: '  Esc = interrupt', dim: true });
  } else {
    footerStatus.push({ text: '  Enter = send', dim: true });
  }
  const statusLen = footerStatus.reduce((n, s) => n + displayWidth(s.text), 0);
  const maxStatusLen = Math.max(1, cols - 6);
  let footerSegments = footerStatus;
  if (statusLen > maxStatusLen) {
    // Drop the trailing hint first, keeping the model dots visible.
    footerSegments = [];
    let used = 0;
    for (const seg of footerStatus) {
      if (used + displayWidth(seg.text) > maxStatusLen) break;
      footerSegments.push(seg);
      used += displayWidth(seg.text);
    }
  }
  const shownStatusLen = footerSegments.reduce((n, s) => n + displayWidth(s.text), 0);
  const footerFill = Math.max(0, cols - shownStatusLen - 4);

  const handleScrollKeys = (dir: -1 | 1, page: boolean): void => {
    const panel = approvalPanelRef.current;
    if (panel.overflow) {
      const step = page ? Math.max(1, panel.contentRows - 1) : 3;
      setApprovalScroll((cur) => Math.min(panel.maxScroll, Math.max(0, cur + dir * step)));
      return;
    }
    const currentLines = totalLinesRef.current;
    const h = chatHeightRef.current;
    const max = Math.max(0, currentLines - h);
    const step = page ? Math.max(1, h - 1) : 3;
    setScroll((s) => {
      const curTop = s.follow ? max : Math.min(s.top, max);
      const nextTop = Math.min(max, Math.max(0, curTop + dir * step));
      if (nextTop >= max) return { follow: true, top: max };
      return { follow: false, top: nextTop };
    });
  };

  useInput((rawInput, key) => {
    if (key.ctrl && rawInput === 'c') {
      if (ctrlCWarn) {
        if (ctrlCTimer.current) clearTimeout(ctrlCTimer.current);
        setCtrlCWarn(false);
        void quit();
        return;
      }
      setCtrlCWarn(true);
      if (ctrlCTimer.current) clearTimeout(ctrlCTimer.current);
      ctrlCTimer.current = setTimeout(() => {
        setCtrlCWarn(false);
      }, 1500);
      ctrlCTimer.current.unref?.();
      return;
    }
    if (key.escape) {
      void engine.interrupt();
      return;
    }
    if (key.ctrl && rawInput === 'o') {
      setShowDetails((v) => !v);
      return;
    }
    if (key.pageUp) {
      handleScrollKeys(-1, true);
      return;
    }
    if (key.pageDown) {
      handleScrollKeys(1, true);
      return;
    }
    if (key.upArrow) {
      handleScrollKeys(-1, false);
      return;
    }
    if (key.downArrow) {
      handleScrollKeys(1, false);
      return;
    }

    if (key.return) {
      const line = inputRef.current;
      if (!line.trim()) {
        if (line.length > 0) updateInput('', 0);
        return;
      }
      const binding = requestBindingRef.current ?? { requestId: null, questionIndex: null };
      if (engine.rejectStaleRequest(line, binding.requestId, binding.questionIndex)) return;
      updateInput('', 0);
      void engine.submit(line, binding.requestId, binding.questionIndex);
      return;
    }
    if (key.backspace) {
      const cur = cursorRef.current;
      if (cur > 0) {
        const value = inputRef.current;
        updateInput(value.slice(0, cur - 1) + value.slice(cur), cur - 1);
      }
      return;
    }
    if (key.delete) {
      const cur = cursorRef.current;
      const value = inputRef.current;
      if (cur < value.length) {
        updateInput(value.slice(0, cur) + value.slice(cur + 1), cur);
      }
      return;
    }
    if (key.leftArrow) {
      updateCursor(Math.max(0, cursorRef.current - 1));
      return;
    }
    if (key.rightArrow) {
      updateCursor(Math.min(inputRef.current.length, cursorRef.current + 1));
      return;
    }
    if (key.home) {
      updateCursor(0);
      return;
    }
    if (key.end) {
      updateCursor(inputRef.current.length);
      return;
    }
    if (key.ctrl && rawInput === 'u') {
      updateInput('', 0);
      return;
    }
    if (key.ctrl && rawInput === 'w') {
      const value = inputRef.current;
      const cur = cursorRef.current;
      const before = value.slice(0, cur);
      const trimmed = before.replace(/\S+\s*$/, '');
      const removed = before.length - trimmed.length;
      updateInput(trimmed + value.slice(cur), Math.max(0, cur - removed));
      return;
    }
    if (key.tab) return;
    if (key.ctrl || key.meta || key.super || key.hyper) return;
    if (rawInput) {
      const cleaned = rawInput.replace(/[\r\n\t]/g, ' ').replace(/[\x00-\x1f\x7f]/g, '');
      if (!cleaned) return;
      const value = inputRef.current;
      const cur = cursorRef.current;
      // Tie the text to the request (and question number) actually displayed when
      // typing started, once it has been on screen long enough to read.
      if (value.length === 0) {
        const shown = displayedRequestInfo(stateRef.current);
        const ready =
          shown.requestId !== null &&
          displayRef.current.key === shown.key &&
          Date.now() - displayRef.current.since >= engine.requestDisplayDelayMs;
        requestBindingRef.current = ready
          ? { requestId: shown.requestId, questionIndex: shown.questionIndex }
          : { requestId: null, questionIndex: null };
      }
      updateInput(value.slice(0, cur) + cleaned + value.slice(cur), cur + cleaned.length);
    }
  });

  // Assemble the rows.
  const renderedRows: VisualLine[] = [];
  renderedRows.push([
    { text: '┌ ', color: 'gray' },
    { text: titleText, bold: true },
    { text: ' ' + '─'.repeat(headerFill) + '┐', color: 'gray' },
  ]);
  for (let i = 0; i < chatHeight; i++) {
    const line = visibleChat[i];
    if (!line) {
      renderedRows.push([
        { text: '│', color: 'gray' },
        { text: ' '.repeat(cols - 2) },
        { text: '│', color: 'gray' },
      ]);
      continue;
    }
    const plainLen = lineWidth(line);
    const segs: Segment[] = [
      { text: '│ ', color: 'gray' },
      ...line.map((s) => ({ ...s })),
      { text: ' '.repeat(Math.max(0, innerWidth - plainLen)), },
      { text: ' │', color: 'gray' },
    ];
    renderedRows.push(segs);
  }
  if (pendingApproval) {
    renderedRows.push([{ text: '├' + '─'.repeat(cols - 2) + '┤', color: 'gray' }]);
    for (const aline of [...approvalVisible, ...approvalFooter]) {
      const plainLen = lineWidth(aline);
      renderedRows.push([
        { text: '│ ', color: 'gray' },
        ...aline,
        { text: ' '.repeat(Math.max(0, innerWidth - plainLen)) },
        { text: ' │', color: 'gray' },
      ]);
    }
  }
  renderedRows.push([{ text: '├' + '─'.repeat(cols - 2) + '┤', color: 'gray' }]);
  {
    const plainLen = inputSegments.reduce((n, s) => n + displayWidth((s as any).text), 0);
    renderedRows.push([
      { text: '│ ', color: 'gray' },
      ...inputSegments.map((s) => ({ ...(s as Segment) })),
      { text: ' '.repeat(Math.max(0, innerWidth - plainLen)) },
      { text: ' │', color: 'gray' },
    ]);
  }
  renderedRows.push([
    { text: '└ ', color: 'gray' },
    ...footerSegments,
    { text: ' ' + '─'.repeat(footerFill) + '┘', color: 'gray' },
  ]);

  return (
    <Box flexDirection="column" width={cols} height={totalRows}>
      {renderedRows.slice(0, totalRows).map((segs, i) => {
        if (segs.length === 1 && segs[0].text.length > cols && segs[0].text.startsWith('├')) {
          return renderSegments([{ ...segs[0], text: segs[0].text.slice(0, cols) }], `r${i}`);
        }
        return renderSegments(segs, `r${i}`);
      })}
    </Box>
  );
}

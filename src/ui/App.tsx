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
} from '../types.js';
import { formatDuration } from '../util.js';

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
  const idx = state.models.findIndex((m) => m.name === name);
  if (idx < 0) return 'white';
  return MODEL_COLORS[idx % MODEL_COLORS.length];
}

function wrapText(text: string, width: number): string[] {
  const w = Math.max(1, width);
  const out: string[] = [];
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    if (rawLine === '') {
      out.push('');
      continue;
    }
    let remaining = rawLine;
    while (remaining.length > w) {
      let cut = remaining.lastIndexOf(' ', w);
      if (cut <= 0) cut = w;
      out.push(remaining.slice(0, cut));
      remaining = remaining.slice(cut).replace(/^ /, '');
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
  const prefixLen = firstPrefix.text.length;
  const contLen = continuationPrefix.length;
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

function labelFor(state: RoomState): number {
  const names = ['you', ...state.models.map((m) => m.name), '→'];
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
    const lastLen = last.reduce((n, s) => n + s.text.length, 0);
    const markerLen = markers.reduce((n, s) => n + s.text.length, 0);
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

function questionLines(entry: QuestionEntry, width: number): VisualLine[] {
  const header = entry.question.header ? `[${entry.question.header}] ` : '';
  const num = entry.total > 1 ? ` (${entry.index + 1}/${entry.total})` : '';
  let text = `${header}${entry.question.question}${num}`;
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
  if (text.length <= width) return text;
  if (width <= 1) return text.slice(0, Math.max(0, width));
  return text.slice(0, width - 1) + '…';
}

function padPlain(text: string, width: number): string {
  if (text.length >= width) return text.slice(0, width);
  return text + ' '.repeat(width - text.length);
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
  const [now, setNow] = useState(() => Date.now());
  const [ctrlCWarn, setCtrlCWarn] = useState(false);
  const ctrlCTimer = useRef<NodeJS.Timeout | null>(null);
  const quitting = useRef(false);
  const totalLinesRef = useRef(0);
  const chatHeightRef = useRef(1);
  const stateRef = useRef(state);
  stateRef.current = state;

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

  // Build approval lines for the current pending approval (full text, wrapped).
  const approvalLines: VisualLine[] = useMemo(() => {
    const a = state.pendingApproval;
    if (!a) return [];
    const color = modelColor(state, a.model);
    const text = `! ${a.model} wants to ${a.summary}    [y]es / [n]o + Enter`;
    const wrapped = wrapText(text, innerWidth);
    return wrapped.map((line, i) => [
      { text: line, color: i === 0 ? color : 'yellow', bold: i === 0 },
    ]);
  }, [state.pendingApproval, state.models, innerWidth]);

  const fixedRows = 1 + 1 + 1 + 1 + (approvalLines.length > 0 ? 1 + approvalLines.length : 0);
  const chatHeight = Math.max(1, totalRows - fixedRows);
  chatHeightRef.current = chatHeight;

  // Build all chat lines.
  const chatLines: VisualLine[] = useMemo(() => {
    const lines: VisualLine[] = [];
    if (state.entries.length === 0 && !state.streaming) {
      lines.push([{ text: '  Ask a question, or mention models with @name.', color: 'gray', dim: true }]);
      lines.push([{ text: `  cwd: ${state.cwd}`, color: 'gray', dim: true }]);
    }
    for (const entry of state.entries) {
      lines.push(...entryLines(state, entry, innerWidth, labelWidth));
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
    return lines;
  }, [state.entries, state.streaming, state.models, innerWidth, labelWidth, state.cwd]);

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
  const placeholder = pendingQuestion
    ? `answer ${pendingQuestion.model}: ${currentQuestion?.question ?? ''}`
    : state.pendingApproval
      ? state.busy
        ? 'type y or n, then Enter (other text queues)'
        : 'type y or n, then Enter'
      : state.busy
        ? 'Type to queue a message for after this turn…'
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
  const headerFill = Math.max(0, cols - titleText.length - 4);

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
  if (state.autoApprove) {
    footerStatus.push({ text: '  · AUTO-APPROVE ON', color: 'red', bold: true });
  }
  if (state.queued.length > 0) {
    footerStatus.push({ text: `  · ${state.queued.length} queued`, color: 'yellow' });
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
  const statusLen = footerStatus.reduce((n, s) => n + s.text.length, 0);
  const maxStatusLen = Math.max(1, cols - 6);
  let footerSegments = footerStatus;
  if (statusLen > maxStatusLen) {
    // Drop the trailing hint first, keeping the model dots visible.
    footerSegments = [];
    let used = 0;
    for (const seg of footerStatus) {
      if (used + seg.text.length > maxStatusLen) break;
      footerSegments.push(seg);
      used += seg.text.length;
    }
  }
  const shownStatusLen = footerSegments.reduce((n, s) => n + s.text.length, 0);
  const footerFill = Math.max(0, cols - shownStatusLen - 4);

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
    if (key.pageUp) {
      const current = stateRef.current;
      const currentLines = totalLinesRef.current;
      const h = chatHeightRef.current;
      const max = Math.max(0, currentLines - h);
      setScroll((s) => {
        const curTop = s.follow ? max : Math.min(s.top, max);
        const nextTop = Math.max(0, curTop - Math.max(1, h - 1));
        return { follow: false, top: nextTop };
      });
      return;
    }
    if (key.pageDown) {
      const currentLines = totalLinesRef.current;
      const h = chatHeightRef.current;
      const max = Math.max(0, currentLines - h);
      setScroll((s) => {
        const curTop = s.follow ? max : Math.min(s.top, max);
        const nextTop = curTop + Math.max(1, h - 1);
        if (nextTop >= max) return { follow: true, top: max };
        return { follow: false, top: nextTop };
      });
      return;
    }

    if (key.return) {
      const line = input;
      setInput('');
      setCursor(0);
      if (!line.trim()) return;
      void engine.submit(line);
      return;
    }
    if (key.backspace) {
      if (cursor > 0) {
        setInput((s) => s.slice(0, cursor - 1) + s.slice(cursor));
        setCursor((c) => Math.max(0, c - 1));
      }
      return;
    }
    if (key.delete) {
      if (cursor < input.length) {
        setInput((s) => s.slice(0, cursor) + s.slice(cursor + 1));
      }
      return;
    }
    if (key.leftArrow) {
      setCursor((c) => Math.max(0, c - 1));
      return;
    }
    if (key.rightArrow) {
      setCursor((c) => Math.min(input.length, c + 1));
      return;
    }
    if (key.home) {
      setCursor(0);
      return;
    }
    if (key.end) {
      setCursor(input.length);
      return;
    }
    if (key.ctrl && rawInput === 'u') {
      setInput('');
      setCursor(0);
      return;
    }
    if (key.ctrl && rawInput === 'w') {
      const before = input.slice(0, cursor);
      const trimmed = before.replace(/\S+\s*$/, '');
      const removed = before.length - trimmed.length;
      setInput(trimmed + input.slice(cursor));
      setCursor((c) => Math.max(0, c - removed));
      return;
    }
    if (key.tab) return;
    if (key.upArrow || key.downArrow) return;
    if (key.ctrl || key.meta || key.super || key.hyper) return;
    if (rawInput) {
      const cleaned = rawInput.replace(/[\r\n\t]/g, ' ').replace(/[\x00-\x1f\x7f]/g, '');
      if (!cleaned) return;
      setInput((s) => s.slice(0, cursor) + cleaned + s.slice(cursor));
      setCursor((c) => c + cleaned.length);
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
    const plainLen = line.reduce((n, s) => n + s.text.length, 0);
    const segs: Segment[] = [
      { text: '│ ', color: 'gray' },
      ...line.map((s) => ({ ...s })),
      { text: ' '.repeat(Math.max(0, innerWidth - plainLen)), },
      { text: ' │', color: 'gray' },
    ];
    renderedRows.push(segs);
  }
  if (approvalLines.length > 0) {
    renderedRows.push([{ text: '├' + '─'.repeat(cols - 2) + '┤', color: 'gray' }]);
    for (const aline of approvalLines) {
      const plainLen = aline.reduce((n, s) => n + s.text.length, 0);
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
    const plainLen = inputSegments.reduce((n, s) => n + (s as any).text.length, 0);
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

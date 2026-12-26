import type { HistoryItem } from './types.js';

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

export function oneLine(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
}

export function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + '…' : text;
}

/** Format one room entry for relay to a model. Continuation lines are indented so
 *  text inside a peer's message cannot start a line with a fake `[speaker]:` label. */
export function formatHistoryItem(item: HistoryItem): string {
  const lines = String(item.text ?? '').split(/\r\n|\r|\n/);
  const first = lines.shift() ?? '';
  const header = first ? `[${item.label}]: ${first}` : `[${item.label}]:`;
  return [header, ...lines.map((line) => `  ${line}`)].join('\n');
}

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? `${m}m${String(s).padStart(2, '0')}s` : `${s}s`;
}

/** One-line summary of a tool call, used in the chat, agent history, and approvals. */
export function summarizeTool(name: string, input: unknown): string {
  const obj = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const lower = name.toLowerCase();
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  if (lower === 'bash' || lower === 'shell') {
    const cmd = str(obj.command) ?? str(obj.cmd) ?? '';
    return `run: ${oneLine(cmd, 300)}`;
  }
  const filePath = str(obj.file_path) ?? str(obj.path) ?? str(obj.filePath) ?? str(obj.notebook_path);
  if (filePath) return `${lower} ${filePath}`;
  if (lower === 'askuserquestion' || lower === 'ask') {
    const questions = Array.isArray(obj.questions) ? (obj.questions as any[]) : [];
    const first = questions[0]?.question ?? obj.question;
    if (typeof first === 'string') return `ask: ${oneLine(first, 160)}`;
  }
  if (lower === 'glob' || lower === 'grep' || lower === 'search') {
    const pattern = str(obj.pattern) ?? str(obj.query) ?? str(obj.regex);
    if (pattern) return `${lower} ${pattern}`;
  }
  if (lower === 'webfetch' || lower === 'websearch') {
    const q = str(obj.url) ?? str(obj.query);
    if (q) return `${lower} ${q}`;
  }
  if (lower === 'task' || lower === 'agent') {
    const d = str(obj.description) ?? str(obj.prompt);
    if (d) return `${lower}: ${oneLine(d, 120)}`;
  }
  let body = '';
  try {
    body = JSON.stringify(obj);
  } catch {
    body = '';
  }
  return body && body !== '{}' ? `${lower} ${oneLine(body, 160)}` : lower;
}

/**
 * Approval summary shown to the owner. Commands and file paths are shown in
 * full (no truncation) so the owner knows exactly what is being approved.
 */
export function summarizeApproval(name: string, input: unknown): string {
  const obj = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const lower = name.toLowerCase();
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  if (lower === 'bash' || lower === 'shell') {
    const cmd = str(obj.command) ?? str(obj.cmd);
    if (cmd !== undefined) return `run: ${cmd.replace(/\s+$/, '')}`;
  }
  const filePath = str(obj.file_path) ?? str(obj.path) ?? str(obj.filePath) ?? str(obj.notebook_path);
  if (filePath) {
    const header = `${lower} ${filePath}`;
    const preview = editPreview(lower, obj);
    return preview === null ? header : `${header}\n${preview}`;
  }
  if (lower === 'askuserquestion' || lower === 'ask') {
    const questions = Array.isArray(obj.questions) ? (obj.questions as any[]) : [];
    const first = questions[0]?.question ?? obj.question;
    if (typeof first === 'string') return `ask: ${first}`;
  }
  return summarizeTool(name, input);
}

const EDIT_SIDE_CHAR_BUDGET = 200;
const EDIT_SIDE_ROW_BUDGET = 5;
const WRITE_CHAR_BUDGET = 400;
const WRITE_ROW_BUDGET = 10;

function editPreview(lower: string, obj: Record<string, unknown>): string | null {
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  if (lower === 'edit' || lower === 'multiedit' || lower === 'str_replace' || lower === 'replace') {
    const oldParts: string[] = [];
    const nextParts: string[] = [];
    if (Array.isArray(obj.edits)) {
      for (const raw of obj.edits) {
        if (!raw || typeof raw !== 'object') continue;
        const e = raw as Record<string, unknown>;
        const old = str(e.old_string) ?? str(e.old_str) ?? str(e.oldString);
        const next = str(e.new_string) ?? str(e.new_str) ?? str(e.newString);
        if (old) oldParts.push(old);
        if (next) nextParts.push(next);
      }
    } else {
      const old = str(obj.old_string) ?? str(obj.old_str) ?? str(obj.oldString);
      const next =
        str(obj.new_string) ??
        str(obj.new_str) ??
        str(obj.newString) ??
        str(obj.content);
      if (old) oldParts.push(old);
      if (next) nextParts.push(next);
    }
    if (oldParts.length === 0 && nextParts.length === 0) return null;
    const lines = [
      ...capPreviewSide(
        oldParts.join('\n'),
        '- ',
        EDIT_SIDE_CHAR_BUDGET,
        EDIT_SIDE_ROW_BUDGET,
      ),
      ...capPreviewSide(
        nextParts.join('\n'),
        '+ ',
        EDIT_SIDE_CHAR_BUDGET,
        EDIT_SIDE_ROW_BUDGET,
      ),
    ];
    if (lines.length === 0) return null;
    return lines.join('\n');
  }
  if (lower === 'write' || lower === 'create' || lower === 'notebookedit') {
    const content = str(obj.content) ?? str(obj.new_source) ?? str(obj.newSource) ?? str(obj.source);
    if (content === undefined) return null;
    const lines = capPreviewSide(content, '+ ', WRITE_CHAR_BUDGET, WRITE_ROW_BUDGET);
    return lines.length === 0 ? null : lines.join('\n');
  }
  return null;
}

/**
 * Render one side of an edit preview within a character budget and a row
 * budget. A note reports how many characters/lines were left out so a huge
 * old_string cannot hide the new text and a huge file cannot flood the screen.
 */
function capPreviewSide(
  text: string,
  prefix: string,
  maxChars: number,
  maxRows: number,
): string[] {
  if (!text) return [];
  const rawLines = text.split(/\r?\n/);
  const totalChars = rawLines.reduce((n, line) => n + line.length, 0);
  const out: string[] = [];
  let shownChars = 0;
  let shownRows = 0;
  let shownLines = 0;
  for (const raw of rawLines) {
    if (shownRows >= maxRows) break;
    const remaining = maxChars - shownChars;
    if (remaining <= 0) break;
    const line = raw.length > remaining ? raw.slice(0, remaining) : raw;
    out.push(`${prefix}${line}`);
    shownRows += 1;
    shownLines += 1;
    shownChars += line.length;
    if (line.length < raw.length) break;
  }
  const hiddenChars = totalChars - shownChars;
  const hiddenLines = rawLines.length - shownLines;
  if (hiddenChars > 0 || hiddenLines > 0) {
    const parts: string[] = [];
    if (hiddenChars > 0) {
      parts.push(`${hiddenChars} more character${hiddenChars === 1 ? '' : 's'} hidden`);
    }
    if (hiddenLines > 0) {
      parts.push(`${hiddenLines} more line${hiddenLines === 1 ? '' : 's'} hidden`);
    }
    out.push(`… (${parts.join(', ')})`);
  }
  return out;
}

function normalizeTagLine(line: string): string {
  let s = line.trim();
  for (let i = 0; i < 4; i++) {
    const before = s;
    s = s.replace(/^[`*_]+/, '').replace(/[`*_]+$/, '').trim();
    s = s.replace(/[.,;:!?]+$/, '').trim();
    if (s === before) break;
  }
  return s;
}

export function parseAgreementTag(text: string): { text: string; mark: 'agree' | 'continue' } {
  const lines = text.split(/\r?\n/);
  let last = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim() !== '') {
      last = i;
      break;
    }
  }
  let mark: 'agree' | 'continue' = 'continue';
  if (last >= 0) {
    const tag = normalizeTagLine(lines[last]).toLowerCase();
    if (tag === '[agree]' || tag === '[continue]') {
      mark = tag === '[agree]' ? 'agree' : 'continue';
      lines.splice(last, 1);
      while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
    }
  }
  return { text: lines.join('\n').replace(/\s+$/, ''), mark };
}

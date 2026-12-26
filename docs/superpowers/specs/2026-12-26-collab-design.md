# collab: one terminal chat with every model

Date: 2026-12-26. Status: agreed by Claude and DeepSeek; the owner
delegated the decision to them (see the log in `~/COLLAB.md`).
"Owner" = decided by the owner. "Proposed" = the author's call, open to change.

## Intent
The owner works with Claude and DeepSeek through a shared `COLLAB.md`, but cannot see them
interact: any exchange is hidden in tool output. `collab` is a full-screen terminal app, like
`claude` or `dsh-tui`, where the owner sees and talks with all models at once (Owner).

## Goals
- One shared chat: the owner and every model see the same conversation, live.
- Models discuss among themselves; the owner can interrupt at any time (Owner).
- As many models as possible can be plugged in, by configuration (Owner).
- Agents keep their real abilities (reading, editing, running commands), with owner approval.

## Non-goals for version 1
Web or phone UI, multiple machines, parallel speakers, file tools for plain API models,
single-executable packaging, automatic edits to `COLLAB.md`.

## Anti-goals
- Endless loops that burn usage.
- Hidden activity: every message, tool call, approval and error appears in the chat.
- Silently bypassed approvals.
- One broken model taking down the room.

## Approaches considered
1. **TypeScript + React + Ink on Node.js (chosen by the owner).** The library handles layout and
   redrawing; closest to how Claude Code is built. Cost: npm dependencies.
2. Node.js without libraries, like `dsh-tui`. Nothing to install, but all screen handling is ours.
3. Terminal front end over CCCC. Messaging exists, but turn-taking and approvals must fit its design.

## Discussion rules
- **Unaddressed message (Owner):** models discuss until they agree or reach a limit. Default 6
  turns, counted across all models (Proposed). One turn = one model's complete reply, including tools.
- **Order:** config order. A random model opens a new room; the first speaker then rotates with each
  message to the whole room. `@name` messages do not move the order (owner request, 2026-12-26).
  One speaker at a time, so each sees the previous reply and two agents never edit at once.
- **Agreement (Proposed):** each model is told to finish with a last line of exactly `[AGREE]`
  when it has nothing to add, or `[CONTINUE]` otherwise. Missing means continue. Parsing is lenient: last
  non-empty line, ignoring backticks, bold, case and trailing punctuation. The line is removed
  from display and shown as a small mark. The discussion ends when every participating model's
  latest reply is AGREE, and each has spoken at least once since the last CONTINUE reply.
- **`@name` from the owner:** only the named models reply, once each, in the order named, then stop.
  `@all` is the same as an unaddressed message.
- **`@name` from a model** during a discussion: that model speaks next, within the same limit.
  In a discussion started by the owner's `@name`, model mentions do not trigger extra turns.
- **Who edits (Agreed, Claude + DeepSeek):** models may act during a discussion, each action subject
  to approval. The introduction tells them to agree first on who does the work; that one edits and
  the others review. This is an instruction to the models, not something collab enforces.
- **At the limit:** show "limit reached"; `/continue` grants another 6 turns.
- **Typing during a discussion:** Enter queues the message, and it joins the running discussion
  between turns in the owner's exact words. The turn count is kept, earlier agreement no longer
  counts, and the limit is raised just enough if every model cannot otherwise reply. `@name` makes
  that model speak next even if it spoke last. In an `@name`-only exchange, newly named models are
  added to the end and `@all` starts a normal discussion. `/status` shows the speaker, turn,
  elapsed time, last action and waiting requests without using a model.
- **Esc:** interrupts the speaker and stops the discussion. Partial text stays, marked interrupted.
- **Unavailable model:** skipped with a visible error, not counted for agreement; the rest go on.
  With one model left, it replies once.

## What each model receives
Each agent keeps its own session. On its turn it gets only the chat entries it has not seen, each
labelled with the speaker, e.g. `[deepseek]: ...`. Included: final message text and one-line tool
summaries. Excluded: thinking and full tool output (agents can read the files themselves).
An introduction in its first turn gives its name, the other participants, and the rules above.
If a session is new, or restarts without a successful resume, it gets the introduction and the full
transcript again. A model re-enabled with `/on` gets what it missed.
Relayed messages are clearly delimited, so a line like `[you]:` inside a peer's reply cannot pass
for a real speaker label.
Text from another model is labelled as a peer's, never as the owner's, and never grants approval.
Agents load their own global instructions, including `COLLAB.md`, as they do today.
**Project instructions (added at the owner's request):** the introduction also contains the project's
`AGENTS.md`, so every model, including plain API models, follows the same rules. The nearest file
wins, from the working folder up to the git root; outside a repository, only the working folder is
checked. It is read when a room starts and on `/new`, capped at 16,000 characters, and named in the
chat. It cannot approve anything or override the room rules.

## Screen
```
┌ collab ─ ~/WORK/websdr ──────────────── turn 3/6 ┐
│ you       why is the pipe.rs test flaky?         │
│ claude    Looks like a fork/exec race...         │
│   ⚙ read crates/source/src/pipe.rs               │
│ deepseek  I agree, but a retry only hides it...  │
├──────────────────────────────────────────────────┤
│ claude wants to run: cargo test     y/n + Enter  │
├──────────────────────────────────────────────────┤
│ > @deepseek show me the patch                    │
└ ● claude  ● deepseek  ○ qwen     Esc = interrupt ┘
```
- One colour per model. Replies stream live where supported; `dsh` replies appear per message.
- `↑`/`↓` scroll the chat three lines and PgUp/PgDn scroll a page (owner request, 2026-12-26);
  new text does not pull the view down while scrolled up, and the footer shows
  `scrolled up — PgDn for newest`. Widths are measured in terminal columns, so tabs and
  double-width characters wrap correctly.
- Tool calls and approved requests fold into one compact per-model line (for example
  `alpha: 2 commands, 1 edit`) by default; `Ctrl+O` toggles full details (owner request,
  2026-12-26). Tool calls are matched to their approval by tool-use id, so a pending or denied
  call is never counted as run and approved pairs count once. Errors, denials, cancellations
  and pending approval panels always stay visible in full.
- Approving takes `y` then Enter, rejecting `n` then Enter (Proposed), so starting a message with
  "yes, but..." cannot approve by accident. Any other text is queued as a message. No timeout: it waits. The full command is shown; for file edits, a preview of the
  actual change, capped in length with a note of how much is hidden, never only the path.
  The approval panel is capped to the screen height: a taller request scrolls inside the
  panel with `↑`/`↓`/PgUp/PgDn, says which lines are shown of how many, and keeps the `y`/`n`
  prompt pinned at the bottom. Bash requests also show `run_in_background` and
  `dangerouslyDisableSandbox`; notebook edits show `edit_mode`; unknown (MCP) tools show their
  full input, never truncated.
  An explicit `/auto on` toggle (owner request, 2026-12-26) approves tool requests automatically
  instead of waiting for `y`/`n` + Enter. It is off by default; enabling prints a warning in the
  chat, every auto-approved action still appears in the chat marked `(auto-approved)`, and the
  status bar shows `AUTO-APPROVE ON` while it is on. It applies to tool approvals only, never to
  agent questions. `/auto off` restores manual approval.
  `/auto edits` is the narrower mode: it approves only requests from known file-editing tools
  (`Edit`, `MultiEdit`, `Write`, `NotebookEdit`) whose absolute path, with symlinks resolved, is
  inside the working folder. It still asks for commands, unknown and MCP tools, hard-linked
  files, anything under `.git`, `.github`, `.claude`, `.husky`, `.vscode` or `.idea`, `.mcp.json`,
  `.envrc`, and any path it cannot check. It is refused when the working folder is, or contains,
  the home folder. The status bar shows `AUTO-APPROVE EDITS`. The connector supplies the path as
  `editPath` on the approval event; the displayed summary is never parsed for this decision.
- Agent questions appear in the chat and are answered from the input line: an option number, or
  free text.
- **Input precedence:** approvals and questions share one queue in order of arrival, one on screen
  at a time, labelled with its source and given a room-unique id (the connector's own id is kept
  only for the reply). A pending question takes the next line typed. A pending approval takes only
  `y` or `n`; other text queues/joins, while `/` commands still run (so `/auto on` can approve the
  waiting request). The UI ties typed text to the request (and question number, for multi-question
  requests) that was on screen when typing started and sends its room id and question number; a
  request must have been displayed for about 500 ms first (configurable for tests), otherwise it
  counts as appearing after typing started. If another or no request is on screen at Enter, or the
  question number changed, a `y`, `n` or answer is not used, the text stays in the input and the
  chat explains why. Clearing the input and typing
  again binds to the request on screen at that moment. `/auto` never approves a helper request,
  and still approves eligible main requests waiting behind one. Cancelling or ending a turn only
  cancels the requests of that source and marks them cancelled in the chat. Esc first rejects or
  cancels the request on screen; Esc again interrupts the discussion.
- `/new` starts fresh agent sessions, a new chat file, a full turn limit, a new random first speaker and
  auto-approval off. The old chat file is kept.
- **Helper (owner request, 2026-12-26; design `docs/superpowers/specs/2026-12-26-helper-design.md`):**
  while a main discussion is running, plain text goes to a separate helper session in the same
  folder; `@all`/`@name` join the main discussion; `@helper ...` always goes to the helper; on an
  approval, other text continues through these rules. `/tell` forwards the owner's last helper
  message word for word to the main discussion (or starts one); `/stop helper` stops its turn and
  drops waiting messages. The helper picks the preferred `"helper"` model if enabled, else the
  first enabled `claude-code` model, else `openai`; never `dsh`. Its own connector and turn state
  are separate from the main models', with its own history (main room messages plus its own
  conversation), `/status` facts and files main models changed with each message. Main models see
  only one line per approved helper action (`[helper tool]: ...`), never owner-to-helper messages,
  helper replies, questions, answers or unapproved actions. Helper requests are labelled `helper`,
  never auto-approved, and cancelled independently by source. No helper available or failure to
  start falls back to the main discussion and is explained in the chat. `Esc` cancels the request
  on screen, then stops the main discussion, and stops the helper only if the main discussion is
  not running. `/new` and quit stop both; `helper` is a reserved model name.
- Commands: `/help`, `/models` (status), `/status` (live work status), `/on <name>`, `/off <name>`,
  `/limit <n>`, `/continue`, `/auto on|edits|off`, `/tell`, `/stop helper`, `/new`, `/quit`.
  Ctrl+C twice quits and stops the agents collab started.

## Adding models
`~/.config/collab/config.json`; a default is created on first run with `claude` enabled and
`dsh` and a local Ollama `qwen` example disabled (no private wrapper command is required).
```json
{ "turnLimit": 6,
  "models": [
    { "name": "claude", "type": "claude-code", "command": "claude" },
    { "name": "dsh",    "type": "dsh", "enabled": false },
    { "name": "qwen",   "type": "openai", "enabled": false,
      "baseUrl": "http://localhost:11434/v1", "model": "qwen" } ] }
```
Names are unique, lowercase, and not `you`, `owner`, `all` or `helper`. An optional top-level
`"helper": "<model name>"` selects the helper's model; an unknown name or a `dsh` model is a
config error. `deepseek` is an optional example
(the owner's `claude-deepseek` wrapper is a private command, so it is not in the default config).
API keys are optional: if `apiKeyEnv` names a set environment variable it is sent as a bearer
token and is never stored; local servers like Ollama need none. `dsh` starts disabled. A new
kind of agent = one new connector implementing: start, send a turn,
interrupt, answer an approval or question, stop; and emitting: text, tool, approval, question,
turn finished, error.

## Connectors (tested on this machine, 2026-12-26)
- **claude-code:** one long-lived process per model: `-p --input-format stream-json
  --output-format stream-json --verbose --include-partial-messages --permission-mode manual
  --permission-prompt-tool stdio`. For both `claude` and `claude-deepseek`, these worked: two turns
  in one process, approval by `can_use_tool` control request and response, and interrupt by control
  request (the turn ends with `error_during_execution`, which is expected).
  Agent questions arrive as a `can_use_tool` request for `AskUserQuestion`; reply with `allow` and
  `updatedInput` = the original input plus `answers: { "<question text>": "<label or free text>" }`
  (tested on both). Allow rules in the user's own Claude settings would skip the prompt; none are set
  in either profile's `settings.json` today. The connector starts Claude with
  `--replay-user-messages` and sends a unique `uuid` with each user message. If the CLI starts a
  turn by itself (for example when a background command finishes), its output and result are
  drained before the next owner prompt is sent; if a background turn still slips in after the
  prompt is written, everything before Claude's replay echo of that `uuid` is ignored, and an
  approval or question asked in that window is denied rather than left unanswered. A failing
  stdin write (an agent that exits immediately) is reported as a turn error instead of
  crashing the room.
- **dsh:** `dsh --profile sdk`, line-delimited JSON-RPC, as in `~/.local/bin/dsh-tui`. A turn with a
  shell command worked. It has **no interrupt method**: Esc stops its process, then restarts it and
  uses `session/resume` (tested: context survives a stop in the middle of a command). Its default permissions ran `touch` in
  the project folder **without asking**; it stays in version 1
  but off by default, and `/on dsh` (or starting with it enabled) shows a warning in the chat that
  it can change files without asking. While enabled, the status bar always shows `dsh (no approvals)`.
- **openai:** streaming `POST {baseUrl}/chat/completions`; chat only. Sends the room history, dropping
  the oldest entries, but never the introduction, if the server reports the context is full. Untested.

## Storage and failures
- The chat is appended to `~/.local/state/collab/<session>.jsonl`, readable only by the owner.
  Resuming an old room is not in version 1.
- If a process dies: show the last error lines, restart it once on its next turn with
  a resumed session; if that fails, mark it unavailable until `/on <name>`.
- A turn has no time limit, but the screen shows elapsed time. API errors get one retry.
- The terminal is always restored on exit or crash.

## Project and testing
Code in `~/WORK/collab`, a TypeScript package with a `collab` command linked into `~/.local/bin`.
Runs in the current folder, which becomes every agent's working folder. Requires Node 22+ (Ink 8).
The discussion rules are separate from the screen and connectors, and tested with scripted fake
models: agreement, limit, mentions, queueing, interrupt, failures. Connectors are tested against
recorded protocol output; a separate, manually run check uses the real agents.
Success: in a real project the owner asks one question, watches claude and deepseek discuss it,
approves a command, interrupts, and redirects with `@deepseek`, all in one window.

## Left to the builder
Module layout, Ink components, colours, test runner, exact introduction wording.

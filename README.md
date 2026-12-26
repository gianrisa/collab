# collab

One terminal chat room where you and every AI model talk together.

`collab` is a full-screen terminal app (built with TypeScript, React and Ink) in which you chat
with several agent models at once. Models see the same conversation, discuss among themselves,
and keep their real abilities — reading, editing and running commands — with your approval
(except `dsh`, which never asks).
Every message, tool call, approval and error is shown in the chat. Tool calls and approved
requests are folded into one short line per model (for example `alpha: 2 commands, 1 edit`)
to keep the chat readable; errors, denials and pending requests always stay in full.

> **Status: early v0.1.** The design is settled and the core is implemented and tested with
> scripted fake models, but a full v1 review is still pending and the connectors have not seen
> much real-world use yet. Expect rough edges.

## Requirements

- Node.js 22 or newer
- At least one agent CLI or API endpoint to connect to (see [Models](#models))

## Install and run

```sh
npm install
npm run build
npm link            # optional: puts the `collab` command on your PATH
collab init         # optional: detect installed agent CLIs and write a config
collab doctor       # check Node, config, models and agent executables
collab              # or: npm start
```

Run it in the folder you want the models to work in — the current directory becomes every
agent's working folder.

`collab init` looks for supported agents in `PATH` (`claude`, `claude-deepseek`, `dsh`, and
`ollama` for the OpenAI-compatible example) and writes an owner-only config with the detected
ones; it never overwrites an existing config unless you add `--force`, and you can pass
`--config <path>`. With `--force`, the old config is copied first to `config.json.bak` (or a
numbered `config.json.bak.N` if that exists) and the backup path is printed; if the backup
fails, the config is left untouched. Folders that `init` creates are private (`700`); it never
changes the permissions of an existing folder except collab's own config folder. `dsh` and
Ollama stay disabled by default (`dsh` has no approval prompts).
`collab doctor` checks the Node version, config validity, whether each enabled model's command
or API key is available, and lists installed agents (including ones whose connector is not
supported yet). Both accept `--config <path>`.

Other scripts:

```sh
npm test            # build, then run the test suite against scripted fake models
```

## How it works

- **One shared chat.** You and every model see the same conversation, live. Each agent keeps
  its own session and receives only the entries it has not seen yet, plus one-line tool
  summaries. Thinking and full tool output stay out of the transcript.
- **Discussion rules.** An unaddressed message starts a discussion: models take turns until
  they agree (each ends its reply with `[AGREE]` or `[CONTINUE]`) or hit the turn limit
  (default 6). `@name` from you makes only the named models reply, once each; `@all` is the
  same as an unaddressed message. `Esc` interrupts the current speaker and stops the
  discussion.
- **Approvals.** When Claude Code asks for permission, the request waits for `y` or `n`,
  then Enter. Approvals and questions share one queue in arrival order, one request on screen
  at a time. Typing is tied to the request that was on screen when you started typing, and
  to the question number for multi-question requests: if it is replaced, disappears, or a
  request appears after you started, a `y`/`n` or answer is not used, the text stays in the
  input, and the chat says why. A request must be on screen for about half a second before
  typing counts for it. Clear the input and type again to answer the request now on screen.
  Actions it doesn't ask about, such as those covered by allow rules in your
  Claude settings, run without a prompt. The approval panel shows the full command or edit
  preview; when a request is taller than the screen, it scrolls inside the panel and the
  `y`/`n` prompt stays pinned, with a line count telling you how much is hidden. If you don't
  want to answer every request, `/auto edits` approves file edits inside the project folder and
  still asks for everything else: commands, files outside the folder (including through
  symlinks), and `.git`, `.github` or tool settings such as `.claude` and `.vscode`. It checks where an
  edit goes, not what it says, so review the changes before you run the code. It is not
  available in your home folder. `/auto on` approves tool requests automatically (off by
  default); the chat shows a warning and marks each action `(auto-approved)`, the status bar
  shows `AUTO-APPROVE ON`, and `/auto off` restores manual approval. Auto-approval never
  answers agent questions, and `/new` turns it off. `dsh` never asks.
- **Helper.** While a discussion is running, plain text you type goes to a separate helper
  session in the same folder instead of interrupting the main models. `@all` or `@name` still
  joins the main discussion between turns: the turn count is kept, earlier agreement no longer
  counts, the limit is raised if needed so every model can reply, and `@name` can make that
  model speak next even if it spoke last. `@helper ...` goes to the helper even when no
  discussion is running. The helper picks the first enabled `claude-code` model (else `openai`,
  never `dsh`), or the model named by `"helper"` in config, and keeps its own session until
  `/new` or quit. It answers, asks questions and does tasks one at a time; more messages wait
  in line. Its requests are labelled `helper`, `/auto` never approves them, and the main
  models see only one line per approved helper action (`[helper tool]: ...`), not the
  conversation. `/tell` passes your last helper message to the main discussion word for word;
  `/stop helper` stops its turn and drops its waiting messages. If no helper is available or it
  fails to start, your message joins the main discussion (or starts one) and the chat says so.
  `/status` shows the main speaker, turn, elapsed time, last action, waiting requests and
  helper state without using a model. `Esc` cancels the request on screen first, then stops the
  main discussion, and stops the helper only when the main discussion is not running.
- **Keys.** `↑`/`↓` scroll the chat three lines; `PgUp`/`PgDn` scroll a page. When the view is
  scrolled up, the footer shows `scrolled up — PgDn for newest`. While a long approval is open,
  the same keys scroll the approval instead. `Ctrl+O` shows or hides tool call and approval
  details; the footer shows `Ctrl+O: details` while folded and `Ctrl+O: compact` while shown.
- **Project instructions.** The nearest `AGENTS.md` (from the working folder up to the git
  root) is included in each model's introduction, so every model, including plain API models,
  follows the same project rules.
- **Persistence.** The chat is appended to `~/.local/state/collab/<session>.jsonl` (readable
  only by you). Resuming an old room is not supported yet.

### Commands

`/help`, `/models` (status), `/status` (live work status), `/on <name>`, `/off <name>`,
`/limit <n>`, `/continue`, `/auto on|edits|off`, `/tell`, `/stop helper`, `/new`, `/quit`.
Ctrl+C twice quits and stops the agents collab started.

## Models

Configuration lives in `~/.config/collab/config.json`. A default is created on first run with
`claude` enabled and `dsh` and `qwen` (a local Ollama example) disabled. Example:

```json
{
  "turnLimit": 6,
  "models": [
    { "name": "claude", "type": "claude-code", "command": "claude" },
    { "name": "dsh",    "type": "dsh", "enabled": false },
    { "name": "qwen",   "type": "openai", "enabled": false,
      "baseUrl": "http://localhost:11434/v1", "model": "qwen" }
  ]
}
```

To add another Claude Code-launched model, add an entry like
`{ "name": "deepseek", "type": "claude-code", "command": "claude-deepseek" }`.
`claude-deepseek` is your own wrapper that runs Claude Code against DeepSeek's API; it isn't
included. Names are unique, lowercase, and may not be `you`, `owner`, `all` or `helper`.
An optional top-level `"helper": "<model name>"` picks the helper's model; unknown names and
`dsh` models are config errors. API keys are
optional: when `apiKeyEnv` names an environment variable that is set, its value is sent as a
bearer token; it is never stored in the config. Local endpoints such as Ollama need no key.

### Connectors

- **`claude-code`** — drives a long-lived Claude Code process over its stream-json protocol,
  including tool approvals, agent questions and interrupts.
- **`dsh`** — connects to `dsh --profile sdk` over JSON-RPC. **Warning: `dsh` runs shell
  commands without asking for approval.** It is disabled by default; enabling it shows a
  warning in the chat, and the status bar shows `dsh (no approvals)` while it is on.
- **`openai`** — streaming `POST {baseUrl}/chat/completions`; chat only, no file or command
  tools. Works with any OpenAI-compatible endpoint. It has automated tests but has not been
  tried against a real endpoint.

A new kind of agent is a single connector implementing start, send a turn, interrupt, answer
an approval or question, stop, and emitting text, tool, approval, question, turn-finished and
error events.

## Design document

The full design lives in [`docs/superpowers/specs/2026-12-26-collab-design.md`](docs/superpowers/specs/2026-12-26-collab-design.md).

## License

[MIT](LICENSE)

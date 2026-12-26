# collab

One terminal chat room where you and every AI model talk together.

`collab` is a full-screen terminal app (built with TypeScript, React and Ink) in which you chat
with several agent models at once. Models see the same conversation, discuss among themselves,
and keep their real abilities — reading, editing and running commands — with your approval
(except `dsh`, which never asks).
Every message, tool call, approval and error is shown in the chat.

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
collab              # or: npm start
```

Run it in the folder you want the models to work in — the current directory becomes every
agent's working folder.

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
  then Enter. Actions it doesn't ask about, such as those covered by allow rules in your
  Claude settings, run without a prompt. If you don't want to answer every request, `/auto on`
  approves tool requests automatically (off by default); the chat shows a warning and marks each
  action `(auto-approved)`, the status bar shows `AUTO-APPROVE ON`, and `/auto off` restores
  manual approval. Auto-approval never answers agent questions, and `/new` turns it off.
  `dsh` never asks. Text you type while a discussion is running is queued and delivered after
  the current turn.
- **Project instructions.** The nearest `AGENTS.md` (from the working folder up to the git
  root) is included in each model's introduction, so every model, including plain API models,
  follows the same project rules.
- **Persistence.** The chat is appended to `~/.local/state/collab/<session>.jsonl` (readable
  only by you). Resuming an old room is not supported yet.

### Commands

`/help`, `/models` (status), `/on <name>`, `/off <name>`, `/limit <n>`, `/continue`,
`/auto on|off`, `/new`, `/quit`. Ctrl+C twice quits and stops the agents collab started.

## Models

Configuration lives in `~/.config/collab/config.json`. A default is created on first run with
`claude` and `deepseek`. Example:

```json
{
  "turnLimit": 6,
  "models": [
    { "name": "claude",   "type": "claude-code", "command": "claude" },
    { "name": "deepseek", "type": "claude-code", "command": "claude-deepseek" },
    { "name": "dsh",      "type": "dsh", "enabled": false },
    { "name": "qwen",     "type": "openai", "enabled": false,
      "baseUrl": "http://localhost:11434/v1", "model": "qwen", "apiKeyEnv": "QWEN_API_KEY" }
  ]
}
```

Names are unique, lowercase, and may not be `you`, `owner` or `all`. `claude-deepseek` is
your own wrapper that runs Claude Code against DeepSeek's API; it isn't included. If you
don't have one, remove that entry or set `"enabled": false`. API keys are read from the
environment variables named by `apiKeyEnv` and are never stored in the config.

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

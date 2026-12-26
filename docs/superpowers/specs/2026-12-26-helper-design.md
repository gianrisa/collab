# Helper: talk to collab while the models are working

Status: **approved by the owner, 2026-12-26**, with DeepSeek's review points included. Design by
Claude, build by DeepSeek, code review by Claude.

## Why
The owner can always type, but a message sent during a discussion replaces that discussion after
the current turn. The owner wants to ask, get status and give other tasks at any time, "not
necessarily change what you are doing".

**Goals:** an answer while the main discussion keeps running; separate tasks in parallel; the
owner approves what the helper does.
**Not included:** more than one helper, separate worktrees, automatic merging.
**Failure would be:** a lost instruction, or a `y` that approves something the owner did not read.

## Approaches
- **A. Same folder (owner's choice).** Simple, and results show at once. Two models could touch the
  same file.
- **B. Separate git worktree.** No collisions while working, but needs merging, and git.
- **C. Tasks wait for the main discussion.** Safest, but not parallel.

## What the owner sees
```
│ deepseek  Working on config.ts...                 │
│ you → helper   how far are they?                  │
│ helper    DeepSeek is on turn 3 of 6, editing     │
│           config.ts.                              │
├───────────────────────────────────────────────────┤
│ ! helper wants to run: npm run lint               │
│ [y]es / [n]o + Enter                              │
```

## Where a message goes
Decided by collab, never by a model. First match wins:

1. A question on screen takes the line, as today.
2. An approval on screen takes `y` or `n`. Other text continues below.
3. `/` commands run, as today.
4. `@helper ...` goes to the helper, always.
5. Main discussion running: `@all` or `@name` joins it; plain text goes to the helper.
6. Main discussion not running: the room, as today, even if the helper is still busy.

If no helper is available, or it fails to start, the message is not lost: it joins the main
discussion, or starts one if none is running, and the chat says so.

New commands:
- `/tell` sends the last message **the owner wrote to the helper** (never the helper's reply), word
  for word, to the main discussion, or starts one if none is running. With no such message it says
  so. The helper suggests it when a message seems meant for the others; it cannot send anything
  itself.
- `/status` shows speaker, turn, elapsed time, last action, waiting requests and helper state. It
  uses no model.
- `/stop helper` stops the helper's turn and drops its waiting messages.

## Joining the main discussion
- Delivered between turns, in the owner's exact words. The discussion and turn count are kept.
- Earlier agreement no longer counts: every participant must speak again before it can end.
- `@name` makes that model speak next, even if it spoke last.
- If too few turns remain for everyone to reply, the limit is raised just enough.
- In an `@name`-only exchange, newly named models are added to the end; `@all` starts a normal
  discussion after it.

## The helper
- **Own session:** a separate connector instance, started on first use, even when it uses the same
  model as the main speaker. It is kept until `/new` or quit.
- **Which model:** the first model that is on and available of type `claude-code`, else `openai`
  (which can only chat). Never `dsh`, which does not reliably ask for approval. Optional
  config: `"helper": "<model name>"`; an unknown name or a `dsh` model is a config error at start.
  If the chosen model is turned off, the next message picks again.
- **What it gets:** its own introduction, room messages it has not seen, and with each message the
  `/status` facts plus the files the main models changed, as far as collab knows. It is told to
  avoid those files, or ask the owner first.
- One task at a time; more messages wait in line.
- **Who sees what:** the main models' history gets one line per approved helper action
  (`[helper tool]: edit ...`), so changed files do not surprise them, and `/tell` messages. Owner
  messages to the helper, its replies, questions, answers and unapproved actions never enter it.
  The helper's history has the room's messages plus its own conversation. The chat and the saved
  file have everything, marked with its source.
- `helper` becomes a reserved model name.

- **Separate turn state:** main and helper each have their own speaker, streaming text, turn token,
  timer, status and interrupt flag, so events from one never change the other. `RoomState` gets a
  `helper` part for the screen and `/status`. The helper's connector comes from the same factory as
  the others, and can be injected in tests.

## Approvals and questions
- **One queue** for approvals and questions together, in order of arrival (today there are two, and
  questions always win). One on screen, labelled with its source; a new request never replaces it.
- Each request gets an id unique in the room, because ids from two sessions can be the same. The
  connector's own id is kept only for the reply.
- **Typing is tied to what was on screen.** The UI remembers the request shown when the first
  character was typed and sends its id. If another request is on screen at Enter, a `y`, `n` or
  answer is not used: the text stays in the input and the chat explains why.
- **`/auto` never approves a helper request,** in any mode. It must still approve main requests
  waiting behind one; today it looks only at the first in line.
- **Cancelling is by source.** Today the end of a turn clears every request. Instead, the end of a
  turn, `Esc` or `/stop helper` denies or cancels only the requests of the turn being stopped and
  marks them cancelled in the chat. `/stop helper` also drops the helper's waiting messages and
  says how many. `/new` does this for both.
- `Esc`: first denies or cancels the request on screen; then stops the main discussion; if that is
  not running, stops the helper. `/new` and quit stop both.

## Known limits
- Two models can still edit the same file. collab does not see files changed by shell commands.
- A main request can wait behind a helper request until the owner answers.
- "Always asks" means every request the agent sends. Actions that Claude Code allows by itself
  (reading files, or allow rules in the owner's settings) do not ask, as today.
- Each helper message uses extra tokens.

## Build order
Each step is tested and reviewed before the next.

1. Joining the discussion, and `/status`. Until step 3, plain text also joins.
2. Requests tied to source and id: the typing rule, clearing by source, `/auto` by source.
3. The helper session, routing, `/tell`, `/stop helper`, display, README and main spec.

**Tests that must exist:** a joined message keeps the turn count and forces new replies; a `y` typed
for a request that was replaced approves nothing; `/auto on` leaves a helper request waiting but
approves a main request behind it; a main turn ending keeps the helper's request, and the reverse;
helper and main turns overlap on the same model; `Esc` during both stops only the main discussion;
`/new` stops both; no helper available, or one that fails to start, means the message still arrives;
two sessions using the same request id do not mix; a question and an approval show in order of
arrival; helper conversation never reaches a main model's prompt. Then one run with real
Claude: a helper task while a main turn is active.

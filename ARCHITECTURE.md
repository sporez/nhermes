# Architecture

nHermes is a small, self-hosted personal agent platform. Pi Durable does the agent work; this
project adds what Pi Durable deliberately leaves to its host (profiles, sessions as products, approvals,
memory, schedules, notifications, remote hosts) and its own client API (`docs/API.md`), which the nHermes app
for Mac, iPhone and iPad speaks.

```
 nHermes app (Mac/iPhone/iPad)     nhermes CLI           Pushover
        │ HTTPS/WSS (Tailscale or TLS proxy)  │ (local HTTP)       ▲
        ▼                                      ▼                    │
 ┌──────────────────────────── nhermes serve (one Node process) ───────────────────────────┐
 │  api/           client API: /api/v1 HTTP + /api/v1/ws, one operation table (docs/API.md) │
 │  admin/         small JSON API used by the CLI                                          │
 │  panel/         web control panel at /panel (static page + /panel/api/*)                 │
 │  federation/    members: invite/join, roster, member chats, /federation/manage;         │
 │                 TLS-PSK between members on the encrypted port (federation/psk.ts)       │
 │──────────────────────────────────────────────────────────────────────────────────────── │
 │  core/          profiles · sessions · runs/events hub · approvals · scheduler · notifier     │
 │  bots/          persistent bots: heartbeat, sources, reflection, opportunities          │
 │  memory/        per-profile memory + explicit shared notes (SQLite FTS5)                    │
 │  tools/         memory, skills, web/http, schedule, delegate, notify, browser, spaces   │
│  mcp/           MCP server connections: availability, tool snapshots (pi-mcp client)    │
 │──────────────────────────────────────────────────────────────────────────────────────── │
 │  engine/        owns the Harness: conversations, runs, events (tools/agent use Durable's │
 │                 extension API: defineTool, hooks, sections)                             │
 │                 models = pi ModelRuntime (auth.json + models.json)                      │
 │                 env    = NodeExecutionEnv | pi-env RemoteExecutionEnv over SSH          │
 └───────────────┬──────────────────────────────┬──────────────────────────────────────────┘
                 │ data/durable.sqlite           │ data/app.sqlite
                 ▼ (Pi Durable owns)             ▼ (we own)
                                  SSH ──► managed hosts (Mode A: tools run there)
                                  TLS-PSK ─► network members (Mode B: their profiles, on their machines)
```

## Principles applied

- **Pi Durable is the engine.** We never run a model loop ourselves. Generation, tool calls,
  retries, compaction, the inbox (follow-ups and steering), abort and restart recovery are Pi Durable's.
- **One process owns each Durable database.** `nhermes serve` opens `durable.sqlite` once; the CLI never
  opens it. It talks to the running service over the local admin API, so there are never two owners.
  A network member has its own database on its own machine.
- **The API layer only translates.** `src/api/` (the client API, `docs/API.md`) maps operations onto `core/`
  calls and canonical events onto its own events, from one operation table for HTTP and the socket. It holds no
  agent state beyond per-socket bookkeeping (followed chats) and a short buffer of recent chat events for
  clients that reconnect. `src/server.ts` owns the listeners and authentication for it, the admin API, the
  panel and the federation port.
- **Pi is installed before it loads.** `nhermes serve` first runs `core/pi-boot.ts`, which imports no Pi: it puts a
  Pi updated on this machine back in place after an `npm ci`, and follows a Pi update to its first start
  (`core/pi-updates.ts` tries one in a test copy, then installs it; see `docs/OPERATIONS.md`). Only then does the
  CLI import the modules that load Pi.
- **Upstream before custom.** Providers, OAuth and `models.json` custom endpoints come from Pi's
  `ModelRuntime`; catalog providers (`src/models/`, a key fetches the provider's model list) are
  registered into it with Pi's own `registerProvider`; SKILL.md discovery from Pi's skills loader; SSH
  execution from `pi-env`; file and shell tools from `pi-durable/tools`; browser control from Playwright.

## Canonical model

| Concept | What it is | Where it lives |
|---|---|---|
| **Profile** | A persistent agent identity: name, display name, instructions (SOUL), default model + thinking level (and fast mode), tool groups, skills, execution target (local dir or SSH host), approval policy, memory scope, optional peer URL | `config.yaml` (`profiles:`); per-profile skill toggles in `app.sqlite` |
| **Session** | One conversation belonging to one profile. Kinds: `chat` (the owner's), `job` (scheduled runs), `delegate` (work another profile asked for), `room` (a profile's own session for a group chat thread), `bot` and `bot-work` (a persistent bot's chat and background looks); the app's chat list leaves out `delegate` and `room` sessions unless one waits for an approval (the panel lists them) | A Pi Durable conversation, plus an `app.sessions` row (profile, title, kind, timestamps, preview, archived/pinned) |
| **Run** | One answered input: a Durable submission and the turns it took | Durable (`pi.inbox`, tasks, entries). We only keep ids |
| **Job** | A schedule with a prompt, target profile, optional model/skills, notification policy | `app.jobs`, `app.job_runs` |
| **Memory item** | A fact or Markdown note owned by one profile, or by a named shared space | `app.memories` + FTS5 index |
| **Project** | Owner instructions, notes and documents shared by selected chats across profiles | `app.projects`, `app.project_items`, membership on `app.sessions` |
| **Room** | A group chat of 2-6 profiles (this gateway's or members'): its members and one ordered log of typed events | `app.rooms`, `app.room_events`, `app.room_sessions`, `app.room_turns` |
| **Bot** | A persistent background assistant made from a profile: its role, focus, sources, heartbeat, budget, working notes and history. It inherits the profile's model, instructions and memory, read only, and nothing else: its tools, keys and chats are given to it | `app.bots`, `app.bot_cursors`, `app.bot_cycles`, `app.bot_activity`, `app.bot_messages`; its two conversations are sessions |
| **Opportunity** | Something a bot thinks it could help with, with evidence from what it read, a status and the owner's feedback. Not a memory, task or message | `app.opportunities` |

A profile's identity is separate from all of its sessions. Resetting, compacting, archiving or deleting a
session never touches the profile, its memory or its jobs. Profiles were called bots until
2026-12-21; "bot" now names a persistent background assistant made from a profile (`docs/PERSISTENT-BOTS.md`).

A session id is a string mapped to its Durable conversation id (`app.sessions`).

## Engine boundary (`src/engine/`)

The only module that opens and drives the Pi Durable Harness. (Tool and extension modules use
Durable's extension API, `defineTool`/`hook`/`section`, since that is how tools plug in; `core/` and
`api/` never import it.) It exposes a narrow interface:

- `open()` / `close()`; `resume()` on start so interrupted runs continue.
- `createConversation(profileId, agentConfig)`, `configure(id, change)`, `submit(id, content, requestId, mode)`
  (text, or text and image blocks; pictures are shrunk by Pi Durable's Photon processor, `engine/images.ts`),
  `updateWaiting(id, requestId, change)` (edits the Durable inbox in a single commit, preserving submission identity),
  `abort(id)`, `entries(id)`, `entriesBackwards(id, size, bounds)` (batches in a visible entry range),
  `watch(id, listener)` (events derived per commit from Durable's conversation view, `engine/events.ts`), `usage(id)`.
- Extensions installed in the registry: core tools (`read/write/edit/bash`), our tool groups, the
  `persona` section (profile instructions + pinned memory + recent chats + skill index), and the `guard` extension whose
  `beforeTool` hook is the approval gate.
- `env` callback: resolves the conversation's profile and returns its execution environment
  (`NodeExecutionEnv` with the profile's workspace, or a cached `RemoteExecutionEnv` for an SSH host).

`test/upstream/` exercises exactly this surface against the real packages with the faux provider, so a
Pi upgrade that changes it fails there first.

## Chat titles

The session catalogue holds one title and its source. A new unnamed chat gets the start of its first
message immediately. When enabled on the profile's machine, `core/chat-titles.ts` asks Pi's authenticated
model runtime for a brief topic in parallel with the reply. It makes a tool-free completion using the
chat model or a configured alternative. Only visible owner text is eligible, with known secrets removed.
An attachment without text or a model response of `WAIT` leaves one more message eligible. Title
requests stay outside the chat's transcript and its own usage (see Suggested replies for how they are counted).

If naming fails, the catalogue's `title_source` records the failed message's entry ID and a digest of
the redacted text and title model setting. The next successful reply to a later owner message allows
one retry. The gateway reads just that entry through the engine and checks the digest before sending
the same text again. This also works after a restart. Changing the title settings, renaming, archiving
or deleting the chat cancels pending work. A conditional update preserves a name the owner supplied.
The usual title event updates clients and the member relaying the chat, even after the reply ends.

## Suggested replies

`core/reply-suggestions.ts` writes the reply an app offers in its empty message box. It is pulled, not
pushed: an app asks when the owner has the chat in front of them, so scheduled work and chats nobody looks at cost
nothing. The answer is kept in memory for the chat's last turn, so every device shows the same one from one
request, and a restart only costs asking again. The model reads the conversation's words (the latest messages, always the first, and
the last compaction's summary when some between them do not fit; in a bot's one ongoing chat the first is not kept, because it
is no longer what the chat is about), never reasoning, tool output or files. What it writes is untrusted text:
it can only become a draft the owner sends, never a command, an approval or a message by itself.

Titles and suggestions are both asked through `core/side-request.ts`: a tool-free completion beside the chat,
on the model chosen for that job or the chat's own, outside the transcript. Each request is recorded in `side_requests`
with its job, profile, model, tokens and cost, never its chat or its words, and the usage report adds them up. Reasoning is off where the model
allows that, and the answer has no length cap, because a model that always reasons would spend one on
reasoning.

## Events

`engine.watch()` turns each Durable commit into `AgentEvent` batches (`engine/events.ts`), and `core/live.ts` turns those into canonical events:
`run.started`, `text.delta`, `reasoning.delta`, `tool.output`, `tool.finished`,
`run.finished {text, answer, status, usage, error}`, `approval.requested/resolved`, `session.updated`, and the turn
events the client API streams (`turn.started`, `item.started/updated/finished`, `turn.finished`). A chat's
history as turns is a pure projection of its entries (`core/turns.ts`) that names turns and items as the
live projection (`core/live.ts`) does; each run's end is written to the transcript as an `nh.run` entry the
model never sees, so history knows when and how a turn ended.

For a page of history, `core/turn-pages.ts` reads backwards from the newest entry or the cursor's entry id
using Durable's conversation index. It collects up to a page of user messages and the entries between them.
The same projector decides which notices open turns. Only returned turns have their uploads looked up.
An `nh.run` can land past the next user message. `core/history-index.ts` keeps sparse pointers in
`app.sqlite` for these records, tool calls and results, and the latest usable summary. The pointers belong to
one visible conversation, including any inherited entries. Only the engine reads their contents. It walks
Pi's immutable raw history through the public conversation API, independent of the model's current context.
A fresh snapshot always reads the current streaming reply.

On upgrade, missing pointers are backfilled in the background, with a checkpoint each batch. Runs advance the
checkpoint even when no device is following. A lookup finishes any outstanding catch-up for that conversation.
A first jump during backfill can therefore wait for it. The newest page needs no index. A shorter store that no
longer has the checkpoint entry invalidates the derived index. Deleting a chat removes its pointers.

The app's catalogue search (`sessions.list`) uses a separate contentless trigram index of titles and previews.
It narrows selective lookups before applying the existing SQL `LIKE` filters and exact count. Short and broad
queries can still scan the catalogue. Equal timestamps use row order to keep offset pages stable.

The hub sends chat events to client sockets following the chat, the scheduler waiting on a job
run and a delegation waiting for its answer. A client that reconnects to the same process soon gets the chat
events it missed (each carries the chat's `seq`; `src/api/events.ts` keeps the latest 2,000 for 5 minutes
after the last follower leaves); otherwise `sessions.subscribe` answers with a snapshot (the turns, the
reply streaming now, open approvals).

## Approvals and permissions

Every tool call passes the `guard` extension's `beforeTool` hook, which runs **before** Pi Durable
records the call's intent:

1. `src/core/classify.ts` says what the call does: it reads, it changes something, it is on the
   always-ask list (deadly commands such as wiping a disk or rebooting a machine, changes to nHermes, and
   on a Mac scripting other apps or reaching the Calendar, Reminders or Contacts outside MacBridge),
   or it touches the gateway's own files. A shell line is split into its commands, and wrappers (`sudo`,
   `ssh host '…'`, `sh -c`) are looked inside; patterns match the command being run, never a word in an
   argument.
2. `src/core/policy.ts` applies the work's mode (`docs/SECURITY.md`): reads run; the gateway's own files are
   refused; the always-ask list asks the owner in every mode; a change runs in `yolo`, asks in `ask`, and
   goes to Jev first in `smart`. The mode is the strictest of the chat's (its own mode, a scheduled task's, or
   its profile's) and every profile the work passed through (`workMode` in `src/agent/extensions.ts`).
3. `ask` creates an approval request, announces it to every owner socket (`approval.requested`, for every
   chat, followed or not), and waits (cancellable by interrupt, with a timeout that fails closed). The
   answer is an ordinary call from any device; every socket hears `approval.resolved`.
4. `once` lets this call run; `chat` allows the call's commands (`git`, `sudo apt`, `tool:write`) for the
   rest of the chat, for the profile that asked (in `app.sqlite`; a scheduled run starts with none); `deny`/timeout blocks the call and the model is told so. Nothing is
   remembered beyond the chat; the always-ask list offers only `once` and `deny`.

If the gateway restarts while a call waits, the call has no intent yet, so Pi Durable reruns the `call`
phase and the question is asked again; nothing ran. A scheduled run is a chat that started itself: it runs
in its task's own mode (loosened only by the owner; a task a profile makes or rewrites is held to the mode of the work that did
it, `Scheduler.handedMode`) or its profile's, Jev reads the task's prompt as the owner's words,
and its card notifies and waits until the task comes due again; a run reports the steps that were not
approved. A chat's own mode is kept on the session (`sessions.mode`).

A profile's question (its `ask` tool, `src/tools/ask.ts`) waits on the same broker as a second kind of request,
so it travels the same path: the same events, listing, withdrawal on interrupt, notification and forwarding
between machines. It has its own timeout (`questionTimeoutS`, capped at a scheduled task's next occurrence),
ends unanswered rather than denied, and its answer is the call's result. The tool is replay-safe, so a
restart asks it again. A message typed in the chat while it waits is taken as its answer.

A secret only the owner has (`src/tools/secrets.ts`, `docs/API.md` "Secret requests") is the third kind. The rule is that a
value goes to its use and never to the model: the broker hands it to the waiting call and nothing else (no event, audit row or
error has it), and the call's result names fields only. `request_secret` binds the values to a site: `core/private-values.ts` holds them in memory by chat,
and `browser_type` and `http_request` put in `{{private:NAME}}` after checking the site of the frame or address itself. With `space` they are bound to the browser in that space as well,
and the card says that the profile controls it: the values are kept from the model there, not from the profile's shell. `run_with_secret` binds them to one
command, passed as environment variables through the profile's env (local or SSH) and kept nowhere; its card shows the command, so
the guard asks for no other approval, and still refuses the gateway's files. The guard removes the values from what pages and sites return, short ones too.
There is no way to read a value back and no file holding one: a file the shell can read is a value the model can read. The idea follows
OpenChamber's `secret.run` and T3 Code's `request_secret`. A message typed in the chat sets a request aside rather than answering it.

Every profile's prompt carries fixed ground rules (`groundRules` in `src/agent/extensions.ts`): do ordinary
work on the owner's machine and apps with the tools it has, but say so rather than fake a missing reach
(another profile, gateway or machine), reach other profiles only through `delegate`, and leave the gateway's own
config, secrets, databases and API alone. A profile's shell runs as the gateway's user, so these
rules, the approval guard and the operating-system user are what keep it from the gateway's secrets.

Jev permission review (`src/core/review.ts`): in Smart mode, every change (not the always-ask list; not work
another machine's profile started) goes to Jev first. It gets the call, the profile's description and last few
calls, the owner's recent messages from the chat where the work started, the profile's reply just before the
latest of them (so "yes, option 1" has a meaning; it authorizes nothing), and the delegated task texts
(marked as not the owner's). It judges what a call does rather than how it gets there, allows ordinary work
and refuses only concrete harm. A confident allow runs; anything else is the card, with Jev's odds (it gives
no reason). Without its key, Smart asks like Ask. Reviews are logged in `app.sqlite` (`reviews`) and listed
in the panel. The instructions were measured on a live gateway's history before use (`docs/PERMISSIONS.md`).

Trust boundaries: profile instructions and configured hosts are owner-trusted. Tool output (web pages, files,
logs, API responses) is untrusted content; it never changes policy, and approvals are keyed on what the
call does, not on what a page said. The gateway-wide tools (other profiles, gateway settings, shared skills,
software) are a tool group, `gateway` ("Manage nHermes"); every change through them asks the owner, so handing
work to such a profile gains nothing a card would not show. Work another machine started cannot use them.

## Tools

| Group | Tools | Notes |
|---|---|---|
| `files`, `shell` | `read`, `write`, `edit`, `bash`, `run_with_secret` | Pi Durable's own, run in the profile's env (local or SSH); `run_with_secret` is ours (see Approvals and permissions) |
| `web` | `web_fetch`, `http_request`, `request_secret` | `fetch` with size/time limits; credentials as `{{secret:NAME}}`, scrubbed from results. `core/profile-keys.ts` owns who has which key (a profile's `secrets:` list, a bot's `bots.keys`) and the sites each key may go to (`key.sites.<NAME>` in `app.settings`): the owner gives keys from Keys or a profile's settings, or allows the guard's card for a key or a site that is new; the tool checks the final address again before sending. nHermes's own keys are never given |
| `memory` | `remember`, `recall`, `forget`, `memory_list`, `memory_update`, `chat_search`, `chat_read` | Scoped to the profile; shared spaces only when granted; chats are the profile's own with the owner, or for a bot those the owner lets it read |
| `skills` | `skill` (load a SKILL.md by name) | The prompt lists names + descriptions only |
| `schedule` | `schedule_create/list/update/delete/run/history`, `wake_me`, `wake_cancel` | Same service the app's Scheduled section uses. `wake_me` (`src/tools/wake.ts`) wakes the profile later in the same chat: a background `nh.wake` task owned by the chat's conversation sleeps (Durable's task `sleep`), then posts the profile's note as a follow-up. The task is the only record; `core/wakeups.ts` lists the ones sleeping for clients, so a restart refills it as Durable resumes them, and Stop aborts them with the chat's other background work. With `on` it also waits for an MCP server's event (`src/tools/wake-watch.ts`), whichever comes first |
| `delegate` | `delegate` (ask another profile, wait or not) | Durable child conversations / peer HTTP |
| `notify` | `notify` (push to the owner's devices, and/or Pushover) | |
| `browser` | `browser_open/snapshot/click/type/select/press/scroll/back/wait/screenshot/tabs`, `request_secret` | Playwright, persistent isolated profile per profile. With `space`, the Chromium on that space's desktop, over its own pipes through the space's pi-env daemon (`src/spaces/browser.ts`); the `spaces` group has these too, with `browser_upload` |
| `spaces` | `space_open/list/close/shell/copy/view`, `desktop_screenshot/click/type/key/scroll/windows/focus/launch/accessibility` | Disposable desktops (see Spaces); the desktop tools act only in one: `import`, `xdotool`, `wmctrl`, AT-SPI |
| `mcp:<server>` | `mcp__<server>__<tool>` for each tool the server lists (narrowed by its include/exclude) | One group per configured MCP server (`src/tools/mcp.ts`). The server's last known list, kept while it is offline; re-installed as Durable's `mcp` extension when a list or the config changes. `exposure: deferred` leaves them out of the request until `tool_search` loads them. Not read-only (by the owner's `tools.readOnly`) → asks; read-only → `replay: "safe"` |
| `self` | `self_info`, `self_models` (the pickers' model list), `nhermes_docs`, `self_update`, `self_skill_write/delete`; with the `gateway` group ("Manage nHermes") also `gateway_profile_update/add/remove`, `gateway_update`, `gateway_reload`, `gateway_skill_write/delete`, `gateway_software` | Adds the `about` prompt section (what nHermes is, the profile's live settings, a docs map). Edits go through `Settings`; every change asks the owner with a diff (never Jev, no "always"); refused in work another machine started unless this machine lets the others manage it. `src/tools/self.ts` |

Long-running tools stream output through Pi Durable's `api.output()`, honour cancellation through the
call's context, declare timeouts, and are `replay: "unsafe"` unless they are read-only
(`web_fetch`, `recall`, `skill`, `browser_snapshot`, `desktop_screenshot` are `safe`).

## MCP servers (`src/mcp/`, `docs/MCP.md`)

An MCP server is an optional capability whose availability can change at any moment; the gateway stays fully
usable whatever the servers do. Config: `mcp.servers.<name>` in config.yaml (Streamable HTTP, headers whose
values may name `{{secret:NAME}}` from secrets.env). The client is Pi's `pi-mcp` (protocol 2025-11-25 and
earlier with an `initialize` handshake; a server that refuses it is tried with the stateless 2026-07-28, and one
that refuses both is reported as set up wrong).

- **One connection per server** (`McpConnection`): states `connecting`, `online`, `offline`, `needs_key`,
  `failed`, `disabled`. Only `online` is available. pi-mcp keeps a client "connected" after any failed
  request, so availability is ours: a successful initialize, request or idle health check (`ping`, every
  `healthCheckS`) makes it online; two missed checks, or a call that shows the server unreachable, take it
  offline. Offline retries back off (5 s doubling to 5 min, jittered); a refused key or a broken setup retries
  every 30 min, or at once when the key or config changes. A state change is logged once, not per attempt.
  Starting never waits for a server, and no server waits on another.
- **Calls** are sent at most once: no queue, no replay after a reconnect. The one exception is a 404 on an
  expired session, which the spec defines as not processed. A call that finds its server offline makes one
  short reconnect attempt (3 s) and otherwise fails at once. Every failure is classified
  (`src/mcp/outcome.ts`) by whether the tool may have run: never sent, refused, or unknown (dropped after
  sending, timed out, server error).
- **A down server keeps its tools declared**, and calls to it fail fast with what happened, so the model can
  tell the owner "the calendar is offline" instead of believing it never had one, and no chat's tool list
  churns as a laptop sleeps and wakes. Tools leave only when the owner changes the config or a fresh list
  drops them (Durable answers a stale call with `tool_unavailable`). A call on an idle connection is preceded
  by a `ping`, so a dead pooled connection fails there and the call is reported as not sent. The profile's prompt
  names its servers and the owner's descriptions, never live status.
- **Tool snapshots**: the last tool list per server is kept in `app.sqlite` (`mcp_snapshots`), so its tools
  are known while it is offline and after a restart, with a log of what changed between lists
  (`mcp_changes`). A list is taken at every (re)connect and on `notifications/tools/list_changed`; a server
  that does not declare `tools.listChanged` is listed at its health check instead of pinged. A changed
  URL is a different server: its snapshot is dropped.
- **Events** (`src/mcp/events.ts`): a server on the MCP Events extension says which kinds of event it reports. They
  are kept in its snapshot, and while a wake-up waits for one the gateway polls the server, without the model
  (`docs/MCP.md`, "Events").
- A server URL comes only from the owner's config, never from a model, and may not be this gateway itself;
  redirects are refused so headers never follow one; the client declares no capabilities (no sampling,
  elicitation or roots).

## Skills

Standard `SKILL.md` directories, loaded with Pi's loader:

- `skills/` (global; a profile opts in with `skills: ["*"]` or a list), `__KEEP_DIR_PROFILES__/<name>/skills/` (per profile),
  and `skills:` on a job (attached to that job's runs only).
- The system prompt carries only the index (name, description); the `skill` tool returns the body when
  the model decides it is relevant. `GET /api/v1/profiles/:id/skills` shows which are active for a profile, and
  `PUT /api/v1/profiles/:id/skills/:name` enables or disables one; the panel's Skills section uses the same
  service (`Skills.setEnabled`, stored as profile overrides).

## Projects

`core/projects.ts` owns the catalogue on the gateway where the owner created the project.
A session keeps its id, profile and history when assigned. The profile list and project list query the same
sessions. Deleting a project detaches its chats and deletes the project items in one transaction.

`core/project-context.ts` builds context on each model call from the current assignment, instructions,
the ten most recent shared chat previews and a bounded index of files and notes, with pinned items first.
The profile gets `project_search` and `project_read` even when general memory is off. They read visible
conversation text from the existing Durable histories, with up to 20 chats and 20 items per search page
and 12,000 characters per read page. Chat reads start at the newest end. File reads start at the beginning.
The tools check sharing again after asynchronous reads. The model can cite a chat by session id.

For a member profile the initiating gateway keeps the project id and privacy setting. The host records
`project_relay` and requests context for the relayed chat over the authenticated member socket.
The initiating gateway can fetch a transcript excerpt from a host only for a chat it relayed.
Neither operation accepts a project id. An unavailable member cannot silently open general memory.
On detachment the next prompt refresh clears the host's relay flag. See `docs/API.md` and `docs/SECURITY.md`.

## Memory

`app.sqlite` table `memories(id, owner, kind, title, body, tags, source, pinned, created_at, updated_at)`
with an FTS5 index. `owner` is a profile name or `shared:<space>`. A profile reads its own memories and the
shared spaces listed in its config; nothing is merged automatically. Pinned items render into the
`persona` section (small budget), so they survive compaction; everything else is reached through
`recall`. Provenance: `source` records the session and entry (or "user", "job:<id>").
Conversation history stays in Pi Durable and is not copied into memory.

**Recent chats.** A new chat of a profile with the memory tools gets a "Recent chats" section: its latest
`recentChats` chats with the owner (default 5, `0` turns it off), each with its id, date, title, last
question and the start of the last answer. Jobs, delegated tasks, archived chats, chats with a member's
profile, project chats and work a member started are left out. The section is worked out at the chat's first prompt and kept
in `sessions.recap`. Assigning a chat to a project invalidates cached lists containing it. Chats from
before this feature keep `''`. `chat_search` (every message, through the search index) and `chat_read`
(one chat in pages, latest first) reach the rest, limited to the same chats.
In the panel: Recent chats in the profile editor, the section in its System prompt view, and each chat's
saved list under Sessions.

**Search index.** `core/chat-index.ts` keeps every message the owner, a profile or a bot wrote in `app.chat_messages` with an
FTS5 index, by chat and position. It is derived: Durable stays the source of truth, a chat is indexed from where it
stopped whenever it is newer than its index (at start, when a run ends, and before a search), and it can be rebuilt by
emptying the two tables. Checkpoints store both the Durable entry id and the transcript row number, since
entries can be hidden and ids have gaps. Search indexes the first 50,000 trimmed characters of a message.
Full reads retrieve the original entry when trimming or clipping changed it. Tool output and reasoning are
left out, known secrets are redacted before storing, chats that are not kept are never indexed, and a
trigger removes a deleted chat's messages. Who may see a chat is decided at each
query with the Recent chats rules; a bot's leave out chats with memory off and take in the shared chats of projects the owner
opened to bots (`projects.bots_can_read`). A bot's own chat is indexed too, and only that bot may read it. It matches words (and their forms), not meaning.

Exact BM25 ranking visits all matching messages. The first file-backed search starts one worker
(`core/chat-search.ts`) with a read-only connection to `app.sqlite`. It ranks one query at a time in a read
transaction and computes snippets only for the winners. At most 32 searches can be outstanding. The gateway
checks the returned message ids and access again on its writer before handing out any text. Shutdown lets
the current query finish and closes the reader. An in-memory database uses the same ranking on its only
connection. Neither search path opens the Durable database.

**Quick chats.** Two per-chat options on `app.sessions`, set when the chat is created. An ephemeral chat
(`ephemeral`) is left out of every list and every other chat's recap and search, its profile gets no
memory-writing tools, and an hourly sweep deletes one idle for a day; Keep clears the flag for good. A chat
with memory off (`context` 0) gets no pinned memories, no recap and no memory tools, for its whole life.
Both are applied where a chat's tools are worked out (`agentFor`, from `chatScope`), travel to work it
delegates and to a member that runs it, and are described in `docs/API.md` "Quick chats".

## Scheduling

`core/scheduler.ts` with `croner` for cron expressions in a time zone (DST-correct), plus one-shot
(`at`) and interval (`every`) schedules. A tick every 15 s computes due jobs from `next_run_at`.

- **Idempotent start:** each occurrence has a key `job:<id>:<scheduled-iso>`. The run row is inserted
  with a unique constraint and the Durable submission uses the same `requestId`, so a restart in the
  middle never starts the occurrence twice.
- **Overlap:** a job whose previous run is still active skips the occurrence (recorded as `skipped`).
- **Missed runs:** at start-up, occurrences missed while down are coalesced into one catch-up run if
  the job's `catch_up` window allows it (default: run once if missed by less than 6 h), otherwise
  recorded as `missed`.
- **Restarts:** an in-flight run continues because the Durable run does (`harness.resume()`); tools
  that were mid-execution are not replayed unless they are replay-safe (Pi Durable rule). The run
  record waits on the same submission after restart.
- **Results:** each job has one session (kind `job`, listed in the app); every run starts it from a fresh
  context (Durable reset), so runs are independent while their history stays readable. `context: continue`
  skips the reset so runs share one thread (Durable compacts it as it grows); switching a job to it
  continues from the last run. `deliver: chat`
  also posts a notice into the profile's most recent chat; `notify: never|always|on_error|on_change|agent`
  decides the notification (`agent`: the run calls `notify` itself).

- **Other machines' tasks:** each machine keeps and runs its own. The members publish theirs to each other, and the client
  API lists them together (`src/federation/job-roster.ts`, `docs/FEDERATION.md` "Scheduled tasks"); a change goes to the task's machine.

Exactly-once is **not** claimed for side effects: Durable request deduplication only guarantees the
run is not submitted twice.

## Notifications (`src/notify/`)

`notify/push.ts` decides what reaches the owner's devices: an approval asked in a chat (replaced quietly once
it is answered, times out or is withdrawn), a chat's turn that finished or failed (unless a connected app says that
chat is in front of the owner, `notify/presence.ts`), and, through the
`Notifier` interface, scheduled-task results and the `notify` tool. A chat another
network member started here is that member's to notify, so a phone registered with both gets each one once.
The chat alert puts a compact topic beside the profile. Its body leads with the question, approval reason,
failure or final answer. The live projection tracks the last response boundary for `answer` while `text`
keeps the full run. A relayed chat tracks that boundary from the member's item events.
`notify/apns.ts` delivers it straight to Apple (token authentication with the owner's `.p8` key, HTTP/2, a
token Apple calls gone removed) to the devices the app registered (`app.devices`, `notify/devices.ts`).
Pushover is a second transport. A gateway with no transport forwards its own notifications to a member that
has one (`federation/notify.ts`), one hop at most.

## Delegation and remote agents

- **Local delegation:** the `delegate` tool creates a Durable conversation owned by the calling tool
  task for the target profile (pattern of Pi's `22-subagent-foreground`), configured with the target profile's
  model, instructions and tools, and records it as a `delegate` session of the target profile. The result
  returns to the caller as the tool result. `wait: false` uses a background task that posts the answer
  back into the caller's session as a follow-up (pattern `23-subagent-background`).
- **Mode A (remote execution):** a profile with `host: { ssh: ... }` runs its file and shell tools on that
  host through `pi-env`'s `RemoteExecutionEnv`; conversations, credentials and state stay central.
  Host keys are pinned in the gateway's own known-hosts file.
- **Mode B (a profile on another machine):** another `nhermes serve` in the network, with its own Durable
  database and profiles. No second protocol: this gateway talks to it over its client API (`/api/v1/ws`,
  `src/remote/peer.ts`, `src/remote/api-client.ts`) as any client does (`sessions.create`, `sessions.submit`
  with a `requestId` → the other side's Durable request id, `sessions.subscribe` after a dropped connection),
  over the members' TLS-PSK link. Local profiles reach its profiles with `delegate`, and its approval requests are
  relayed to the owner's chat here. Profiles listed by hand as `peer:` (another gateway's token in config.yaml)
  are gone: such an entry is skipped with a warning at load; join that machine to the network instead. `wait: false` works for profiles on other machines
  too: a background task (`nh.delegate-remote`) starts the chat there, records its id, submits under a
  fixed key and waits (reconnecting, for up to a day), then posts the answer into the caller's chat; a
  restart of either side resumes it without sending the task twice.
- **The owner's chats with a member's profile (`src/federation/chats.ts`):** on the client API, the chat is
  catalogued here under the id its conversation has on the member, and every call about it goes to the
  member over its `/api/v1/ws` socket, with the member's events coming back (profile ids made local). The
  member's approval requests are asked here and answered there. A dropped link sends the app
  `session.stale`, so it subscribes again.
- **Network of members (`src/federation/`, `docs/FEDERATION.md`):** gateways join one network of equals
  with `nhermes invite` / `join`; each pair shares a generated secret (`members`) that keys a TLS-PSK
  link on the encrypted port; it never travels. Members reach only `/federation/*` and the client API's
  socket (the operations marked for members), never its HTTP routes or `/admin/*`. Each member publishes its
  shareable profiles (`/federation/roster`); the others list them as `<profile>-<node>` (`remote_profiles`, kept while a
  member is offline) and delegate to them over that socket like a peer. On the owning gateway such a chat has source `member:<node id>`: a
  member's connection sees only those chats and shareable profiles and cannot change a chat's mode. The
  member sends the mode the work ran in there (`sessions.create` `mode`); here it runs in the stricter of that
  and this machine's profile's mode (`workMode` in `src/agent/extensions.ts`), with cards asked in the chat that
  started it. The work can use the gateway-wide tools or change settings only when this machine lets the
  others manage it, and each such change asks the owner.
- **Editing members' profiles (`src/federation/manage.ts`, `docs/REMOTE-PROFILE-EDITS.md`):** when a gateway's
  owner allows it ("Let my other machines manage this one", panel, Network; one switch for edits, sign-ins and
  keys), the other members' panels list its profiles, whoever can use them, with
  the same editor as local profiles. The panel calls `/federation/manage/*` on the owning gateway with the
  pair secret, which applies the edit through its own `Settings` and skills; host, workspace, keys and
  gateway settings stay editable only on that machine. The client API's profile settings for a `<profile>-<node>`
  follow the same path (`src/federation/manage-client.ts`), under the same switch. The same switch covers its MCP servers (`/federation/manage/mcp/*`); key values never travel. And its software: `src/federation/update-all.ts` updates every machine from one, with the run kept in `app.sqlite` because the machine that leads it restarts too;
  each machine backs itself up and updates itself (`src/core/safe-update.ts`) from its own checkout's remote, so a member can ask for an update but not say what is installed.
- **MCP servers belong to the machine that configures them**: only its profiles call them, and the calls go
  out from that machine. Another machine reaches them by delegating to such a profile, so the work runs
  there no looser than it did where it started, and its approvals come back to that chat; there is no second path.
- **Signing members in (`src/federation/logins.ts`, `docs/LOGINS.md`):** when a gateway's owner allows it
  (the same switch), other members' panels, their apps (`logins.*` with `node`) and `nhermes auth --machine`
  call `/federation/logins/*` over the pair secret. The login runs in that gateway's `core/logins.ts`; codes and prompts travel, credentials do not.
- **Who can use a profile (`audience`):** `network` (the default) shares it with this machine's profiles and the
  network's; `profiles` keeps it to this machine's profiles (it is left out of the roster members see); `me` also
  leaves it out of the other profiles' roster, and `delegate` answers as if it did not exist. Any profile can still
  delegate to others and is still listed on its own gateway. Older configs' `private: true` is `me`.
- **Privileges never escalate through delegation:** a delegated task runs under the strictest approval mode
  of its chat and every profile in the chain, on this machine or another (the mode travels with `sessions.create`).

## Group chats (`src/core/rooms.ts`)

A room of 2-6 profiles and its log (`rooms.*` on the client API). The log is authoritative. Its insert
transaction also updates thread counts, the newest pending user event per thread, open turns and per-member
watermarks (`src/store/room-history.ts`). The same transitions run over the old log once on upgrade.
The driver plans the earliest pending discussion using its terminals and the latest 24 committed thread
messages. This covers both the prompt window and every mention in the bounded discussion. The full replay
in `src/core/room-plan.ts` shares that decision and serves as a test oracle. Only one member runs at a time. Round 0 is the profiles the owner's message
@mentions (everyone when it mentions none); rounds 1-2 are profiles another profile @mentioned and that have not
answered since; a `(pass)` reply files nothing; a silent round settles the discussion, and 3 rounds or 10
profile messages bound it.

- **A turn:** `turn.started`, the prompt (the thread's messages since that profile last read, and the rules)
  submitted to the profile's own room session (kind `room`, one per room thread, configured like any session
  of that profile), then `message.member` + `turn.settled`, or `turn.failed`, in one transaction.
- **Restarts:** the submission uses the request id `room:<room>:<turn>` and is kept in `room_turns`; a
  restart waits for that submission instead of sending the turn again. A turn left open that a newer
  message has overtaken is still finished from its submission.
- **Approvals** are the guard's, unchanged: asked in the member's room session (listed in the chat list
  while it waits), with a `room.activity` line saying who waits. Jev reads the owner's words from
  the room log, since a turn's prompt also carries other profiles' words; later lines of a message are
  indented in prompts so a profile cannot write a line that reads as the owner's.
- **Notifications:** one when an exchange settles or is bounded with new profile replies.
- **Members' profiles** answer on their own machine: their room session is made there with `sessions.create
  {kind: "room"}` (as work this gateway started: it runs no looser there than here, and its approvals come back here),
  catalogued here under the same id so the app opens it through the member, and each turn runs with
  `runOnPeer` keyed by the turn. Its prompt is kept in `room_turns`, so a restart sends it again under the
  same key and the member drops the repeat. An offline member's turn fails at once.
- The room lives on the gateway it was created on. Every new log event is pushed to owner sockets
  (`room.event`), and `rooms.events` reads the log from any point. Its optional thread mode uses the display
  index and reads counts, open turns and the log watermark synchronously on the single writer.

## Persistent bots (`src/bots/`, `docs/PERSISTENT-BOTS.md`)

A bot is made from a profile and stores only what is its own (`app.bots`): role, focus, an optional model of its own, its
interval, a daily token budget, its sources and appearance, and its notes. The profile's model, thinking level,
instructions and memory are read live; editing a bot never writes config.yaml. What it saves with the Memory tools is its own
(`memories.owner` is `bot:<id>`) unless it names its profile's memory or a shared space; `memories.bot_id` says who saved an item,
which is what a bot may change (`src/memory/memory.ts`).

- **Two Durable conversations per bot**, both sessions with `bot_id`: its one ongoing chat with the owner (kind `bot`) and
  its background looks (kind `bot-work`, reset before each). They share the bot's notes and list, never their transcripts.
  `Sessions` asks `Bots.agent` instead of `agentFor` for their model and tools; the persona section is `identityPrompt`,
  and a second section, `bot-state`, carries what changes: focus, notes, the list, what the owner was last told, and which tools the bot does not have.
- **Heartbeat** (`bots.ts`): one timer in the gateway process (30 s) picks due, enabled bots, one look at a time. A due
  look waits while any chat runs (at most 15 minutes); a bot over its rolling-day budget sleeps until it frees.
- **What is new** (`sources.ts`): a `BotSource` lists what changed since its cursors, a line per chat and never the
  content, and resolves the refs evidence cites. No news, no review due, nothing the owner marked and no look the bot set itself (`look_again`, `bots.ahead`) means no model
  call and no cycle row. A bot with an MCP server looks every time, since the gateway cannot tell what is new there. The bot
  then reads what it wants with its tools, over the search index, however old. A new source is a new `BotSource` with its
  own read-only tools; the prompt stays the same size however much data there is.
- **Tools.** Its own (`tools.ts`): list, search and read the chats it may read, its own always among them, search its profile's memories, keep its list and
  notes (`notes.ts`: by the line, since writing them all takes a model most of a minute; all of them only in a look, when there
  are none or they grew too long); in a look `tell_owner`, `mention_later` and `mention_settled`, in the chat `bring_up`, `show_opportunity`, `suggest_handoff` and what every chat has
  (`wake_me`, `ask`, `show`). They are in no tool group, so no profile gets them. Everything else is the owner's choice from the
  same tool groups and MCP servers profiles have. Evidence must name a message the bot may read (in its own chat, one the owner wrote); a quote not in it is
  replaced by the message.
- **A bot is a profile to the rest of the gateway**: `Sessions.profileOf` answers a bot's conversation with `Bots.asProfile`, the
  profile it was made from under the bot's name and role, with the bot's tool groups and in Smart mode. Tools, approvals,
  Jev, wake-ups and prompts need to know nothing of bots.
- **What it may change is decided in one place** (`access.ts`): a call that changes something (`classify.ts` `changes`) needs the
  bot's switch, the server's or tool group's switch, and, in a look, the background switch. The guard asks it at every call
  (`Bots.refuse`), and then applies the approval rules every profile has. Loosening it is a switch, not a code change.
- **Writing first**: `tell_owner` posts a note into the bot's chat as a submission (`user.from` kind `bot`), and the bot
  answers there with that chat's context, so what the owner reads is one voice. For that one turn the chat has neither notes,
  list nor tools: the look is still going and may have noted already that the owner was told. `bot_messages` records it: once per look,
  at most 12 a day, not the same thing again within a day, and the bot is told how many are left and whether its last message was seen.
- **What can wait** (`bot_mentions`): a look keeps it with `mention_later`, also when the bot may not write first. The chat's prompt says
  only that something waits; `bring_up` hands it over and takes it off in one. It goes away after two weeks, or when the owner
  closes the item it was about.
- **What a look knows of the ones before** (`looks.ts`): how its last 12 ended, in their own closing words, and what it looked up in
  three or more looks of the last two days, which the gateway records at the guard (`bot_cycles.lookups`: the words searched for, or
  the site, never a result). The chat is told how the last 5 ended.
- **Reliability**: an occurrence key per look (`bot_cycles.occurrence`, unique); Durable carries on a look a restart cut
  off and the gateway follows it again; its cursors, kept with the cycle, move only when it finishes; pausing or deleting
  aborts it (`cancelled`); failures back off from 5 minutes to 6 hours and show as an error after three; provider error text
  is never stored, only a fixed category. The budget is checked at each step, where a look that ran out is told to finish.
- **Clients**: `bots.*`, `bot.updated`/`bot.deleted`, and the chat as an ordinary session (`docs/API.md` "Bots"). Bots are
  per gateway; members do not see them.

## Spaces (`src/spaces/`, `docs/SPACES.md`)

Disposable desktops on the gateway host. `src/spaces/` owns their lifecycle (open, close, limits, idle deletion, the
sweep of leftovers) and drives only the `cua` command line; nothing is persisted, `cua sb ls` is the record, and any
`nhermes-*` sandbox the running gateway does not hold is a leftover. Control of a space is pi-env's daemon, copied in and
run with `cua sb exec -i`, so a space is a `RemoteExecutionEnv` like a remote host's.

## Persistence and operations

`data/` holds `durable.sqlite` (Pi Durable), `app.sqlite` (ours, with a `schema_version` table and
forward-only migrations; it also keeps MCP servers' last tool lists), `workspaces/<profile>/`, `browser/<profile>/` (Playwright profiles), `ssh/known_hosts`;
logs go to stderr (journal / launchd log), with the last 500 lines kept in memory for `gateway.logs`. Files and pictures sent
from a client are written to the profile's workspace `uploads/` folder, never over another file, and recorded
with an id (`attachments`); a message names them by id, and `src/core/attachments.ts` expands only the
`@file:` references of the session's own uploads.
Secrets come from `secrets.env` (provider keys, Pushover, gateway token) or Pi's `auth.json`;
they are never in prompts, transcripts or logs (the logger redacts known secret values).
Provider sign-ins (`src/core/logins.ts`) run Pi's own login flows inside the gateway, which is the only writer of
`auth.json`; the sessions are in memory, the CLI, panel and client API only relay a flow's prompts and answers, and tokens never leave
the machine.

Backup: `nhermes backup` asks the running service (over its admin API) for consistent copies
(`VACUUM INTO` for both databases) plus config, skills, workspaces and browser profiles, in one tarball. Restore: stop the service, `nhermes
restore <file>`, start. Deployment: one systemd unit (or a rootless Podman quadlet). See `docs/OPERATIONS.md`.

## Why not more

No Postgres, Redis, broker or orchestrator: one owner, one process, two SQLite files. No vector store:
FTS5 is enough until a concrete recall failure shows otherwise. The web panel (`src/panel/`) is static
HTML, CSS and JavaScript with no framework or build step. No messaging-platform integrations: the nHermes app
for conversation and its notifications (straight from Apple, `src/notify/apns.ts`), Pushover as an optional
second channel. No agent daemon per bot: persistent bots share one timer in the gateway process and run only when something
is new.

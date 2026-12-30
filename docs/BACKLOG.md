# Backlog

Phases follow the brief. Each item lands as a tested commit; `docs/API.md` and `docs/STATUS.md`
are updated with it. Items before 12 describe the Hermes/Vory era as it was then.

## Findings that shaped the plan (Phase 0)

- Pi Durable 1.2.0 already provides: durable conversations and runs, idempotent submissions
  (`requestId`), tool tasks with replay rules, async `beforeTool` hooks that run before intent (so an
  approval wait survives a restart without the tool running), inbox follow-up/steer, abort, compaction,
  per-conversation agent config (model, thinking, extensions, tools, instructions, cwd), task-owned child
  conversations (delegation), `watchEvents` for live streaming, SQLite storage on `node:sqlite`.
- It does not provide: profiles/identities, session catalogue and titles, approvals UI/protocol, memory,
  scheduling, notifications, a network API. These are ours.
- Pi's `ModelRuntime` (coding-agent package) reads the same `auth.json`/`models.json` as the Pi CLI,
  including OAuth subscriptions (openai-codex, xai) and custom OpenAI-compatible providers (Neuralwatt,
  Synthetic, omlx); verified live on 2026-10-14. Shared use with a running Pi CLI is safe (file lock).
- `pi-env` provides SSH remote execution (Mode A) with host-key pinning and a self-deploying daemon.
- Vory's own E2E suite runs against any gateway URL + session token: it is our acceptance test.
- Vory needs `/api/config`, `/api/config/schema` (`approvals.mode`), `/api/tools/toolsets`, `/api/env`
  to be non-empty for its REST E2E test; we serve real values for those.

## Needs from the owner (remaining)

1. A second VM for `ops` to administer over SSH (currently loopback on the hermes VM).
2. Pushover user key and app token.
3. Optional: a dashboard token for the existing Hermes to capture real fixtures.

## Phases

Status per phase: see `docs/STATUS.md`.

- [x] **1. Vory connection**: config, app DB, engine boundary, profiles, sessions, events, Hermes REST + WS,
  approvals, CLI `serve`/`token`, Vory E2E suite green against a real model, restart recovery.
- [x] **2. Agents and remote execution**: second profile with its own model/skills/memory, SSH host (pi-env),
  `delegate` tool (local), peer agent mode + registration.
- [x] **3. Skills and memory**: SKILL.md loading per profile and per job, `skill` tool, memory tools + FTS5,
  shared spaces, pinned memory in the prompt.
- [x] **4. Scheduling and notifications**: scheduler, job sessions, run history, missed/overlap rules,
  Pushover, Hermes cron endpoints, `schedule_*` tools.
- [x] **5. Computer use**: Playwright browser tools + E2E; Linux desktop tools over SSH + E2E (now only in spaces).
- [x] **6. Reliability and polish**: backup/restore, systemd/Podman, upgrade/migrations, Vory UI pass,
  security review, docs.
- [x] **7. Federation and control panel**: private profiles, runtime config, membership (invite/join),
  roster sync, remote profiles in Vory, web control panel at `/panel`. Plan: `docs/FEDERATION.md`
  (open: Vory E2E and UI pass with a remote profile, a panel "recent errors" view, a browser smoke test).
- [x] **8. Secrets in the panel and Jev permission review**: write-only key management (panel, CLI),
  optional copy to members, Jev review in the approval guard with a wider ask list. Plan:
  `docs/SECRETS-AND-REVIEW.md`.
- [x] **9. Vory settings, notifications and remote profile edits**: Vory push relay notifications, Vory's
  settings and maintenance screens, per-profile skill toggles in the panel, editing members' profiles from any
  panel and from Vory. Plan: `docs/REMOTE-PROFILE-EDITS.md`.
- [x] **10. Group chats**: Vory's Bot Mode rooms (`groups.*`) with this gateway's profiles and members'
  profiles, Hermes' turn planning, member room sessions, approvals and notifications, restart recovery.
  `src/core/rooms.ts`.
- [x] **11. MCP servers**: Streamable HTTP MCP servers as tool groups `mcp:<server>`, availability per
  server with offline servers kept harmless, approvals for tools that are not read-only, the panel's MCP
  tab, `nhermes mcp`, Vory's MCP Servers screen, members' servers managed from any panel. Plan:
  `docs/MCP.md` (open: live checks against a real server and in the Vory app).
- [x] **12. nHermes's own client API**: `/api/v1` designed for the native app (turn-structured history
  with whole tool and MCP results, attachments with ids, approvals on every device, typed settings), the
  app's engine moved onto it, the Hermes layer and Vory removed, native push. Plan: `docs/CLIENT-API.md`
  (done 2026-10-23, live on the owner's gateways).
- [x] **13. A simpler permission model**: three modes (Ask, Smart, YOLO) per profile, chat and scheduled task;
  reading never asks; an always-ask list matched on the command; command-keyed "Allow all … in this chat"
  answers; delegation never loosening, across machines too; "Who can use this profile"; one network switch;
  configured peers removed; Jev measured on real history first. Plan: `docs/PERMISSIONS.md`, in plain words
  `docs/SECURITY.md` (done 2026-12-16; not yet on a deployed gateway).
- [x] **14. Persistent bots**: what was called a bot is a profile; a bot is now a persistent background
  assistant made from a profile that reads permitted chats on a heartbeat and keeps a registry of opportunities,
  read-only, with its own section in the app. Plan: `docs/PERSISTENT-BOTS.md` (done 2026-12-21: gateway, app and
  the three live gateways). Later: a Bots view in the panel, and the plan's "Later" list.

- [x] **Projects in the native app.** Organize a profile's existing chats across profiles and machines,
  share instructions, files and notes, and let profiles find and cite related conversations. See
  `docs/API.md` and `docs/SECURITY.md`.

- [ ] **Passwords a profile asks for without seeing them** (`docs/API.md` "Secret requests"): the gateway side is done (2026-12-30). Left: a
  live check with a real model, and the card for a login in a space (`use.type` `space`) in the app.

- [ ] **Updating every machine from one** (`docs/API.md` "Updating every machine"): gateway, panel and `nhermes update --all` done (2026-12-30). Left:
  the button in the app, and the first run on the live gateways. Later, if wanted: a switch for updating by itself overnight.

## Future

- **Provider logins from the panel, on any machine.** Sign a gateway into xAI, Codex, ChatGPT, Copilot,
  Kimi and other providers from the panel or `nhermes auth`, through Pi's own login flows, with no `pi`
  CLI. Do it for any member from one panel: the login runs on that machine and its tokens never leave it.
  Plan: `docs/LOGINS.md`.

- **MCP servers, later steps** (`docs/MCP.md`): OAuth sign-in for servers that need it (planned in
  `docs/MCP-OAUTH.md`, and one server shared by several machines in
  `docs/MCP-SHARED.md`), stdio servers the gateway starts, and MCP resources. (The stateless MCP 2026-07-28
  came with pi-mcp 1.10.0; it is not yet tried against a live server that speaks only it.)

- **For the app's ideas list** (nHermes app `docs/IDEAS.md`, 2026-11-08; not planned yet):
  - `web_search` tool against a SearXNG URL in the gateway settings, with a
    structured result the app draws as a Links card; today the `web-search` skill does it through a shell.
  - `sessions.rewind` (optionally into a new chat) for editing, regenerating and branching from a turn.
  - `sessions.search`: an FTS5 index of turn text, answering chats with the matching turn and a snippet.
  - `memory.list` / `update` / `delete` / `pin`, so the app can show and edit what profiles remember.

- **Quick chats** (`docs/API.md` "Quick chats"): the gateway side is done (2026-12-18): chats that are not kept
  (`ephemeral`), chats with memory off (`context: false`), Keep, the `source` list filter and the 24-hour sweep,
  also for chats with a member's profile. The app's panel, windows and shortcut are its own.

## Deferred

- **Uploaded binary files for profiles on an SSH host.** Files sent from Vory are saved on the gateway
  (`src/core/attachments.ts`). Pictures, PDF pages and text files reach any profile inside the prompt, but a
  zip or spreadsheet sent to a profile with `host: ssh:` stays where that profile's tools cannot reach it; the model
  is told so. Next step if needed: copy the upload to the host's working directory through its
  `ExecutionEnv` when it is attached.

- **Chat summaries for Recent chats.** Today a new chat sees each recent chat's title, last question and
  the start of the last answer (`src/tools/memory.ts`). Next step, if previews prove too thin: once a chat
  has been idle about 10 minutes, a cheap model writes 3-5 lines on it (what it was about, what was
  decided, what is still open), kept with the chat; Recent chats shows the summary when there is one.
  Needs a summarizer model setting and an idle trigger (a chat has no explicit end).

- **Per-profile "Bot Chat" (forever-chat).** Hermes keeps one session titled "Bot Chat" per profile and reports
  it as `canonical_session` in `profiles.list`; jobs and profile-to-profile messages can land there. Vory (d99369b)
  uses it only to open a "Messaged X" notice read-only, so it is deferred until a client relies on it. Today
  a pinned chat works as a forever thread: Pi Durable compacts automatically.

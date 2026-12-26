# Upstream pins

Reference clones live in `reference/` (git-ignored, read-only). Re-create them with
`scripts/fetch-upstream.sh`, which checks out exactly these commits.

| Project | Repository | Pinned commit | Commit date | Recorded | License |
|---|---|---|---|---|---|
| Pi (incl. Pi Durable) | https://github.com/earendil-works/pi | `145f6b3a1f9239e82e587ad60a17290227ae1b55` (tag `v1.12.0`) | 2026-12-25 | 2026-12-26 | MIT (Mario Zechner) |
| Hermes Agent (credit for ported code; not cloned) | https://github.com/NousResearch/hermes-agent | `300228d24c593f779055204753921fbe9a2163c5` | 2026-10-14 | 2026-10-14 | MIT (Nous Research) |

`src/core/review.ts` adapts the permission-review rules and Jev request handling of the owner's
OpenChamber plugin `opencode-auto-permissions` (0.2.15-openchamber.jev.3, local), itself based on
https://github.com/hueyexe/opencode-auto-permissions (MIT). Jev: TypeSafe AI's `~typesafe/jev-latest`
through OpenRouter's `/api/alpha/decisions`.

We pin the release tag because it is what npm publishes; reading `main` would describe code we do not run.

## npm packages (exact versions, no ranges)

| Package | Version | Why we use it |
|---|---|---|
| `@earendil-works/pi-durable` | 1.12.0 | Agent engine: durable conversations, generation/tool tasks, SQLite storage, conversation views, compaction, subagent ownership |
| `@earendil-works/pi-ai` | 1.12.0 | Model/provider layer used by Durable (`Models`) |
| `@earendil-works/chord` | 1.12.0 | `Context` / cancellation that every Durable call takes |
| `@earendil-works/pi-coding-agent` | 1.12.0 | `ModelRuntime` (reads Pi's `auth.json` + `models.json`, OAuth refresh under a file lock) and the SKILL.md loader |
| `@earendil-works/pi-env` | 1.12.0 | `RemoteExecutionEnv` over SSH (Mode A remote execution) |
| `@earendil-works/pi-mcp` | 1.12.0 | MCP client (`McpClient`, `StreamableHttpTransport`, `toLlmContent`) for MCP servers (`src/mcp/`) |

To move to a newer Pi: `npm run update-pi`. It pins the newest release all six packages have (here, in `package.json`
and in `scripts/fetch-upstream.sh`), installs it, moves `reference/pi` to it, and runs the type check, the contract
tests and the full suite. It leaves the change to look at; with `-- --push` it commits and pushes it. Gateways then
get the new Pi with their next software update, tested with the code that ships with it. The whole procedure, gateways
included, is in `AGENTS.md` ("Updating Pi").

All six come from the same Pi release and must be upgraded together. Tool parameter schemas are TypeBox, imported
from `typebox` itself (pinned to the version Pi's own packages use) since pi-ai 1.5 stopped re-exporting it.
`undici` (`src/mcp/certificate.ts`) is pinned to the version pi-coding-agent brings along; `update-pi` does not move it, and a
different one in a later Pi only means two copies.

Upgrading Pi Durable migrates `durable.sqlite` in place on first open (1.4.0: schema 2, 1.8.0: schema 3), and an
older release cannot open the migrated file. Going back past such an upgrade needs the backup taken before it. `test/upstream/` holds the
regression tests that pin the parts of their API we rely on; run them first after a bump.

## Contracts we implement or consume, by file (at the pinned commits)

### Pi Durable (`packages/durable/`)
- `README.md`, `docs/spec.md`: the normative behaviour (single process per storage, replay rules, inbox, abort).
- `src/harness/types.ts`: `HarnessOptions` (`models`, `registry`, `env`, `settings`, `conversationCreated`), `ToolHooks.beforeTool` (async, may block), `Conversation`.
- `src/harness/tool.ts`: `ToolTask` – `beforeTool` runs in the `call` phase **before intent is recorded**; after intent, a restart reruns a tool only when it is `replay: "safe"`, else the model gets an `interrupted` result.
- `src/harness/types.ts` `Harness.observeConversation()`: a synchronous observer advanced once per commit with the conversation view (`ConversationView`: an entry window, `pi.live`, `pi.inbox`, `pi.usage`) and its operations. `src/engine/events.ts` turns each commit into the few events `core/live.ts` reads, as the `watchEvents()` stream Durable removed in 1.5.0 did; `src/harness/live.ts` `LiveState` (run, generation partial, tool slots, compactions) is what it reads.
- `TaskRuntime.sleepUntil(until, checkpoint)`: a task sleeps between phases (1.4.0 removed `sleep()` inside a phase). A sleeping task runs no code until it is due, so `tools/wake.ts` lists pending wake-ups from `Harness.inspect()` at start.
- `src/storage/sqlite/node.ts`: `openNodeSqliteStorage()` on `node:sqlite` (WAL, `synchronous=NORMAL`).
- `src/tools/`: `read`, `write`, `edit`, `bash` and `CodingTools`.
- `test/examples/22-subagent-foreground.ts`, `23-subagent-background.ts`: the delegation pattern we follow.

### Pi MCP (`packages/mcp/`)
- `README.md` §Protocol versions: MCP `2025-11-25` with an `initialize` handshake (accepting 2025-06-18, 2025-03-26, 2024-11-05); a server that rejects `initialize` gets `server/discover` and, when it lists it, the stateless `2026-07-28` (`ping` becomes `server/discover` there). Both refused: `McpInitializeRejectedError`.
- `src/client.ts`: `McpClient` (request timeouts renewed by progress, `notifications/cancelled` on timeout or abort, `connectionState` stays `connected` after a failed request).
- `src/transports/streamable-http.ts`: a failed POST rejects only that request and never resends it; 401 → `McpAuthRequiredError`, 404 with a session → `McpSessionExpiredError`, other statuses → `McpHttpError`; a broken response stream becomes JSON-RPC `-32603` "MCP response stream failed: …".
- `test/upstream/mcp-contract.test.ts` pins these shapes, Durable re-installing an extension at runtime (`tool_unavailable` for a removed tool), and pi-ai validating plain JSON Schema arguments.

### Pi AI / coding agent / env
- `packages/ai/README.md` §Auth, §Custom Providers, §OpenAI Compatibility: credential store contract, `createProvider`, `compat` flags.
- `packages/ai/src/types.ts` `TextSignatureV1` and `src/api/openai-responses-shared.ts`: an OpenAI Responses message (also over the Codex sign-in) keeps its `phase` (`commentary` or `final_answer`) in its text block's `textSignature`, JSON `{v: 1, id, phase?}`, set when the message ends. `core/transcript.ts` `textPhase` reads it for the text item's `phase`.
- `packages/coding-agent/src/core/model-runtime.ts`: `ModelRuntime.create({ authPath, modelsPath })` implements pi-ai `Models`.
- `packages/coding-agent/src/core/auth-storage.ts`: `auth.json` with `proper-lockfile`; safe to share with a running Pi CLI.
- `packages/coding-agent/src/core/skills.ts`: `loadSkillsFromDir`, `formatSkillsForPrompt` (Agent Skills spec).
- `packages/env/README.md`: `connectSsh` / `sshConnection`, host-key pinning (`scanHostKey`, `acceptHostKey`), daemon deployment.

### Hermes Agent (ported logic, MIT)
nHermes once spoke the Hermes gateway protocol so the Vory app could drive it; that layer is gone, and so
is Vory's push relay (`docs/CLIENT-API.md`). What remains from Hermes is ported code, credited where it
lives:
- `gateway/hosted_room_discussion.py` `plan_next_task` → `src/core/room-plan.ts` (group chat turn planning).
- `agent/context_references.py` (`@file:` expansion, `format_reference_value`, the on-disk note) and
  `tui_gateway/prompt_attachments.py` (attachment lines) → `src/core/attachments.ts`.

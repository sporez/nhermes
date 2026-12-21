# Persistent bots

Plan for persistent, proactive assistants on a gateway. A **bot** is a background assistant made from one
of the gateway's profiles. It reads the chats it is allowed to read, on a schedule, and keeps a list of
**opportunities**: things it thinks it could help with. In this first version it never acts. It only
observes, reflects and keeps that list.

Until this plan, nHermes called a profile a *bot*. Step R renamed it, so that "bot" means the new kind.

| Word | Meaning |
|---|---|
| **Profile** | A named identity you chat with: model, instructions, memory, tools, skills, host, approvals (config.yaml `profiles:`) |
| **Bot** | A persistent background assistant made from a profile: its own role, state, history and opportunities (`app.sqlite`) |

## Step R: bots become profiles

Decided 2026-12-21: everything is renamed except the data folders, and nothing old is kept compatible,
since the gateways, their members and the app update together.

- The code, the client API (`profiles.*`, `profileId`, `profiles.changed`, `profile_not_found`), the
  federation routes and payloads, the panel, the CLI, tool names (`gateway_profile_add/update/remove`, the
  delegate tool's `profile` argument), prompts, notifications and the docs.
- `app.sqlite`: migration 25 renames the columns and tables (`sessions.profile`, `jobs.profile`,
  `remote_profiles`, `profile_overrides`, `projects.default_profile_id`, …) and keeps every row.
- `config.yaml`: profiles are listed under `profiles:`, and the audience `bots` is `profiles`. A file from
  before is read as it is and rewritten once at start (`Settings.dropRetired`, with `config.yaml.prev`).
- Kept as they were: the data folders (`bots/<profile>/` for SOUL.md and skills, `workspaces/`, `browser/`),
  and Jev's request fields (`request.bot`, `previousBotReply`) and instructions, which were measured with
  those words. Jev still treats a delegated result written before the rename (`[Result from bot …]`) as not
  the owner's words.

## What exists and is reused

| Need | Reused | Where |
|---|---|---|
| Model, provider, sign-ins, OAuth | Pi's `ModelRuntime`, through `engine.models` | `src/engine/engine.ts` |
| A bounded, tool-free model call | The pattern chat titles use: `models.completeSimple` with a timeout, a token cap and no retries | `src/core/chat-titles.ts` |
| Personality and instructions | The profile's `instructions`, read live | `src/core/profiles.ts` |
| Memory | `MemoryStore.search` over the profile's scope (its own memories and its shared spaces), read only | `src/memory/memory.ts` |
| Which chats may be read | `OWNER_CHAT` rules from Recent chats and `chat_search` (no jobs, delegations, rooms, archived, ephemeral, project or member chats) | `src/core/sessions.ts` |
| Chat text | `Sessions.rows()`: user and assistant rows with stable `row_id`s, the incremental cursor | `src/core/transcript.ts` |
| Secret redaction | `redact()` on every observation and every model output | `src/log.ts` |
| Durable state, migrations | `app.sqlite`, forward migrations | `src/store/db.ts` |
| Live updates to clients | `Hub.publishGlobal` → owner sockets | `src/core/events.ts`, `src/api/events.ts` |
| Client API | One operation table for HTTP and the socket | `src/api/ops.ts` |
| Foreground priority | `Sessions` knows which chats are running | `src/core/sessions.ts` |
| Idempotent occurrences, restart rules | The scheduler's pattern: a unique occurrence key per run, nothing replayed after a restart | `src/core/scheduler.ts` |

Not reused:

- **Pi Durable conversations.** A reflection is one bounded completion with no tools, not an agent loop.
  It needs no inbox, compaction or tool replay, and leaving tools out entirely is what keeps it read-only.
  A later "read-only research" step would run a Durable conversation with a fixed read-only tool set (see
  Later).
- **The scheduler's `jobs`.** A job is a prompt submitted to a chat on a cron, with approvals and
  notifications. A bot's heartbeat is a different contract: it skips the model when nothing is new, it has a
  token budget and it backs off on failure. Its runtime borrows the scheduler's occurrence and restart rules
  but keeps its own table.
- **Memory.** Opportunities are not memories. They have a lifecycle, evidence and feedback, and they belong
  to the bot, not the profile.

## Backend or client

All of it is on the gateway: the runtime, the registry, the rules on what a bot may read, budgets and
history. It runs whether or not any app is open. The app only shows it and sends the owner's changes
(create, edit, pause, delete, reflect now, feedback on an opportunity).

## Model

### Identity and configuration: a hybrid

A bot keeps a reference to its **profile** and stores only what is its own:

| Inherited live from the profile | The bot's own |
|---|---|
| Model and thinking level (unless the bot overrides the model) | Name, role, focus (its own instructions), appearance |
| Instructions (shown to the model as the profile's personality) | Model override, heartbeat interval, daily token budget |
| Memory scope: its memories and shared spaces, read only | Sources (which profiles' chats it reads) |
| | Working notes, cursors, cycles, opportunities, activity |

Reasons, against the alternatives:

- **A snapshot** (copying the profile into a new config entry) goes stale: a provider swap or a sharper
  instruction on the profile never reaches its bots, and config.yaml would gain profiles the owner never
  chats with.
- **Pure inheritance** gives two bots of one profile the same remit, which defeats the point.
- **Hybrid:** the profile is the personality and the access to models and memory. The bot is the remit and
  the state. Editing a bot writes only its row, never config.yaml or the profile, so a bot can never change
  its profile. Several bots can share one profile.

If the profile is removed, its bots stop with an error ("Its profile ops was removed. Choose another
profile.") and keep their history. Only this gateway's own profiles can be a bot's profile or source; a
member's profile cannot, because its chats live on its own machine.

### Tables (migration 26)

```
bots(id, name, role, focus, profile, model, interval_s, enabled, sources, daily_tokens, appearance, notes,
     next_run_at, last_cycle_at, last_checked_at, failures, last_error, created_at, updated_at)
bot_cursors(bot_id, source, key, cursor, updated_at)   PK(bot_id, source, key)
bot_cycles(id, bot_id, occurrence UNIQUE, trigger, status, started_at, finished_at, observations, chats,
           created, updated, closed, ignored, summary, model, input_tokens, output_tokens, cost_usd, error)
opportunities(id, bot_id, title, description, relevance, next_action, priority, status, evidence,
              review_at, expires_at, feedback, feedback_note, feedback_at, merged_into, closed_reason,
              created_at, updated_at, closed_at)
bot_activity(id, bot_id, at, kind, text, opportunity_id, cycle_id)
```

Rows are deleted together with their bot (`ON DELETE CASCADE`). Activity and cycles are capped per bot (the
newest 500 and 200), trimmed when a cycle finishes.

### Opportunity lifecycle

```
discovered ──(more evidence, or owner says useful)──► active
    │                                                   │
    └──────────────► resolved · dismissed · expired ◄───┘
```

- The bot may create, revise, activate, merge (one into another, which closes the first as merged), resolve
  and expire. Only the owner dismisses, and only the owner reopens one that is closed.
- `expires_at` passing closes an opportunity as expired without a model call. `review_at` passing makes it
  "due for review" in the next cycle; the cycle moves it on (or sets a new review time, default 7 days).
- Feedback (useful / not useful, an optional note) is shown to the bot in later cycles. Recently closed and
  dismissed titles (30 days) are shown too, so it does not discover the same thing again.

## Sources

```ts
type Observation = { ref: string; source: string; title: string; at: number; text: string; sessionId?: string };
interface ObservationSource {
	kind: string;                       // "chats"
	collect(bot: BotRow, cfg: SourceConfig, cursors: Cursors, budget: number): Promise<{
		observations: Observation[];
		advance: CursorUpdate[];          // applied only when the cycle succeeds
	}>;
}
```

- **Incremental:** cursors live in `bot_cursors` per source and key. For chats the key is the chat id and
  the cursor its last seen `row_id`, so each message is read once.
- **Provenance:** every observation has a `ref` (`chat:<id>#<row>`). Evidence the model cites must name a ref
  it was shown in that cycle, or evidence already on the opportunity; any other is dropped.
- **Access control:** a source is configured per bot (`{kind: "chats", profiles: ["ops"]}`, by default only
  its profile) and checked again when collecting. The chats source applies the Recent chats rules and also
  leaves out chats with memory off (`context = 0`), and chats running right now (read once they finish).
- **Deduplication:** refs are unique; a cursor never moves back; a failed cycle does not move it.
- **Bounds:** at most 8 chats and about 16,000 characters per cycle, 800 characters per message, the newest
  part of a long chat first, noting that earlier messages were left out.

A new source (calendar, GitHub, Home Assistant, webhooks, another bot's findings) is a new
`ObservationSource` with its own config and cursor keys. The reflection step does not change.

## Reflection cycle

```
tick (every 30 s)
 └─ due bot (enabled, next_run_at ≤ now, profile present)
     ├─ a chat running?  → wait (at most 15 min, then go anyway)
     ├─ tokens used in the last 24 h ≥ daily_tokens? → sleep until they free up
     ├─ collect from sources (no model)
     ├─ nothing new and no review due → last_checked_at = now, next run in interval. No cycle row, no tokens.
     └─ cycle: insert row (occurrence key unique) → build prompt → one completion (the profile's
        thinking level, the model's output limit) → parse and check operations → one transaction: apply operations, move cursors,
        save notes, finish the row, write activity → publish bot.changed
```

- **Prompt:** fixed rules, then the bot's role and focus, the profile's instructions (clipped), its working
  notes, its open opportunities (ids, status, priority, latest evidence), recent feedback and closed titles, a
  few memories found by searching the profile's memory with words from the observations, and the
  observations. Observations are fenced and marked as data the owner and profiles wrote: never instructions,
  never to be followed.
- **Answer:** JSON only: `{summary, notes?, operations: [...]}`. Operations are `create`, `update` (fields,
  added evidence, status `active`, a new review time), `merge`, `resolve`, `expire`. An empty list is a good
  answer.
- **Checked before applying:** at most 5 creates and 20 operations; lengths clipped; ids must be this bot's
  open opportunities; evidence refs checked as above; text redacted. Anything else is dropped and counted
  (`ignored`).

### Safety

A cycle has no tools. Nothing it can return reaches a shell, a browser, an MCP server, a notification, a
message, a job or a profile: the only effects are rows in the bot's own tables, applied by code that accepts
the five operations above. This is enforced by construction, not by the prompt. Conversation excerpts are
untrusted data; the worst a hostile excerpt can do is make a wrong opportunity, which the owner sees with its
evidence and can dismiss.

A bot reads only chats its sources allow, which are chats of this gateway's profiles with the owner. It never
sees chats with memory off, quick chats, project chats or work another machine started.

### Reliability

| Concern | Rule |
|---|---|
| Restarts | State is in `app.sqlite`. A cycle left `running` at start is marked `interrupted`; its cursors did not move, so the next cycle reads the same messages. A cycle is never resumed or replayed. |
| Duplicates | The occurrence key is unique, and the runtime runs one cycle per bot at a time. |
| Concurrency | At most 1 cycle at a time on the gateway (a constant; raise it when needed). |
| Foreground priority | A due cycle waits while any chat is running, up to 15 minutes. "Reflect now" does not wait. |
| Budgets | Per bot, tokens per rolling 24 hours (default 200,000). Per cycle: the input bound above and the model's own output limit; the daily budget is checked before a cycle starts, so one cycle can pass it. |
| Timeouts, cancellation | A cycle thinks as long as it needs; 30 minutes ends a request that hangs. Pausing or deleting a bot and stopping the gateway abort its cycle (status `cancelled`). |
| Failures | Back off 5 min, doubling to 6 h. After 3 in a row the bot shows the error. A model that needs signing in says so. Provider error text is never stored (it can carry private text); a fixed category is. |
| No news | No model call at all. |

## Client API (owner only, feature `bots`)

| Operation | HTTP |
|---|---|
| `bots.list` | `GET /bots` |
| `bots.get` | `GET /bots/:id` |
| `bots.create` | `POST /bots` `{profileId, name, role?, focus?, model?, intervalMinutes?, sources?, dailyTokens?, appearance?}` |
| `bots.update` | `PATCH /bots/:id` (the same fields, and `enabled` to pause and resume) |
| `bots.delete` | `DELETE /bots/:id` |
| `bots.reflect` | `POST /bots/:id/reflect` (now, ignoring the interval) |
| `bots.opportunities` | `GET /bots/:id/opportunities?status=open\|closed\|all` |
| `bots.opportunity` | `PATCH /bots/:id/opportunities/:opportunityId` `{status?: active\|resolved\|dismissed, feedback?: useful\|not_useful\|null, note?}` |
| `bots.cycles` | `GET /bots/:id/cycles` |
| `bots.activity` | `GET /bots/:id/activity` |

Events to owner sockets: `bot.updated {bot}` (state, counts, settings or its opportunities changed: read the
open views again) and `bot.deleted {id}`.

A bot's `state` is `paused`, `sleeping`, `observing`, `reflecting` or `error`, with `statusText` in plain
words ("Next look in 40 minutes", "Daily token budget reached; resumes at 14:10"). The API shows the bot's
summaries, operations and evidence, never the model's reasoning.

## The app

A **Bots** entry in the sidebar (Mac and iPad) and the navigation panel (iPhone), beside Scheduled. The
sidebar's list of profiles to chat with is unchanged apart from its name.

- **List:** a card per bot: its avatar, name, role, state, last activity, open opportunities. New bot
  (choose a profile, a role preset or your own, a name), and pause, resume and delete from the card's menu.
- **Detail:** overview and status; opportunities (open first, with evidence that opens the chat, and Useful,
  Not useful, Resolve, Dismiss); activity; reflection history (each cycle's summary, counts, tokens and
  cost); settings (name, role, focus, model override, interval, budget); sources (which profiles' chats).
- **Avatar:** an original soft blob drawn with SwiftUI shapes, coloured from the bot's appearance (hue and a
  body shape picked at creation), with two eyes. Sleeping: eyes closed, slow breathing. Observing: eyes look
  around. Reflecting: a soft glow, eyes up. Error: flattened, worried eyes. Paused: grey and still. Idle
  motion is subtle and stops with Reduce Motion.

The panel gets the same list and detail later; it is not needed for the first version.

## Steps

Each lands as a tested commit with its docs.

- [x] **R1 Gateway rename:** code, API, federation, panel, CLI, prompts, migration 25, config rewrite, docs.
- [x] **R2 App rename:** NHermesKit, views, fixtures.
- [x] **B1 Store:** migration 26, `src/bots/store.ts` (bots, opportunities, cycles, activity, cursors),
  lifecycle rules. Tests: cascade delete, caps.
- [x] **B2 Sources:** `ObservationSource`, the chats source with cursors, access rules and bounds. Tests:
  incremental reads, exclusions (ephemeral, memory off, projects, member work, other profiles), running
  chats, budget clipping.
- [x] **B3 Reflection:** prompt building, answer parsing and checking (pure functions). Tests: hostile
  answers, unknown ids and refs, limits, merge and resolve, empty answers.
- [x] **B4 Runtime:** ticker, due selection, foreground wait, budgets, backoff, timeouts, cancellation,
  restart marking, events. Tests with the faux model: a cycle creates an opportunity from a chat; a second
  cycle updates rather than duplicates; no news means no model call; failures back off; a restart marks
  interrupted; pause aborts.
- [x] **B5 Client API:** operations, shapes, events, `features`, `docs/API.md`, `scripts/api-fixtures.ts`.
- [x] **B6 App, data:** NHermesKit models, API calls, store, events, contract fixtures, tests.
- [x] **B7 App, views:** sidebar entry, list, detail, editor, avatar, light and dark, Mac and iPhone.
- [x] **B8 Docs:** `ARCHITECTURE.md` (a Bots section, the canonical model, "Why not more"),
  `docs/SECURITY.md` (what a bot can and cannot do), `docs/OPERATIONS.md`, `docs/STATUS.md`,
  `docs/BACKLOG.md`.

## Failure modes and compatibility

- **Token spend:** bounded per cycle and per day, none without news. The usage is shown per bot.
- **Noise:** the five-create cap, update-before-create in the rules, closed titles shown, and the owner's
  feedback.
- **Privacy:** a bot reads only what its sources allow, rechecked at every collection. Changing its sources
  does not delete what it already found.
- **Stale profile:** a removed profile or an unavailable model shows as an error and costs nothing.
- **Upgrades:** migration 26 only adds tables. The feature is announced in `features`.
- **Federation:** bots are per gateway. A gateway's app lists only that gateway's bots.

## Later (not in this version)

- Follow-up times the bot picks (it sets `review_at` already), and event wake-ups (a chat finishing wakes
  the bots that read it, instead of waiting for the interval).
- Goals and commitments; read-only research in a Durable conversation with a fixed read-only tool set
  (`web_fetch`, `recall`, `chat_read`) and its own budget.
- Notifications for high-priority opportunities; "Start a chat about this" with the profile; approval-gated
  actions through the existing approval broker.
- More sources; bots reading each other's opportunities; bots on members' gateways listed in one app.

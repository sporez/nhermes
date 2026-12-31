# Persistent bots

Persistent, proactive assistants on a gateway. A **bot** is made from one of the gateway's profiles. It reads
along in the chats it may read, keeps a list of **opportunities** (things it could help with), and talks with the
owner in one ongoing chat. The chat is the bot; what it finds is what it brings into the conversation when it
matters. It acts only where the owner lets it, and offers the rest to a profile.

How it is built is in `ARCHITECTURE.md` "Persistent bots", its limits in plain words in `docs/SECURITY.md` "Bots",
its API in `docs/API.md` "Bots". This page keeps the decisions and the steps.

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

## Decisions

- **Hybrid identity.** A bot refers to its profile and stores only what is its own. A snapshot of the profile would go
  stale; pure inheritance would give two bots of one profile the same remit.
- **Tools, not pasted chats** (2026-12-21, after a first version that pasted new messages into one tool-free completion).
  Pasting cannot scale: with more data a bot misses things or drowns in them, and every new source makes it worse. A look
  is now told what changed, in a list that stays short, and reads and searches as it needs. That took a search index over
  every message (`ARCHITECTURE.md` "Search index") and real agent runs, which Pi Durable owns.
- **One chat per bot, apart from its background work.** The owner talks to a bot in one long thread. Looks run in a
  conversation of their own, and the two share the bot's notes and list. When a look wants to tell the owner something, the
  bot says it in the thread, in the thread's context, so there is one voice and the thread holds only conversation.
- **The prompt is a routine, not advice.** A look starts from a blank context, so its prompt gives numbered steps, always the
  same, and the shape of the notes: what the owner wants, what is being watched and what would settle it, lasting facts, and
  what to leave alone. They are what one look hands to the next.
- **Notes are changed by the line** (2026-12-23). At first a bot could only write all its notes again, and did in every look and in
  most replies: 60% of all it ever wrote, 7 of 31 times refused for length and written once more, and 37 to 104 seconds for a
  reply that noted something against 2 to 19 for one that did not. They grew because the prompt had it follow each subject on its
  list and in its notes, copy what a server or chat still holds, and keep what was settled. Now `edit_notes` changes single lines;
  the chat has nothing else, and a look may write all of them (`save_notes`) only when there are none or they passed 5000
  characters, when it is asked to bring them to 3000. Each thing has one place: the list, or the notes.
  So an entry is in view in full, with why it matters, which is where the first clean-up (7,673 characters to 2,686) put the details.
- **Reading by default; changing is three switches** (2026-12-24). At first a bot could only read, with a fixed list of tools and a
  guard that refused the rest. That made bots of little use, so they now have the same tools as profiles, turned on one by one,
  and may make changes where the owner says so: for the bot, for each server or tool group, and, apart, for its background
  looks. The last is the safety valve: with it off, a bot does things while the owner guides it and only suggests them
  when it wakes by itself. A wait for something it started (`wake_me`) is part of that guided work, not the background. There are
  no switches per tool: a server's own marks say what reads. All of it is one check (`src/bots/access.ts`), so limits can go
  without being taken out of many places.
- **Its own memory, and a choice** (2026-12-28). At first a bot's Memory tools were its profile's, so it saved its working papers there,
  where every chat of the profile found them, and could change or delete what the profile knew. Now it saves to its own memory,
  and to the profile's only by naming it. Never letting it would leave the owner to repeat to the profile what a bot learned about
  their setup. That it chooses wrong now and then is cheap: it can change only what it saved, each item says which bot did, and
  the owner moves it with one tap. Notes stay what is in front of it; memory is for what is too long or too lasting for them.
- **Restraint is a rule and a limit.** The prompt asks for it; the gateway caps it (12 messages a day, no repeats within a
  day, the bot is told how many are left and whether its last message was seen). It was 4 until 2026-12-30: a watch the owner had
  asked for used them up in one evening, and its last alert was refused.
- **Between a buzz and silence** (2026-12-30). A look could only write to the owner or say nothing, and leaned to nothing: over nine
  days of one live bot, overdue reminders and loose ends were seen dozens of times and never brought up. Now it can keep something
  for the next time the owner writes (`mention_later`). The chat is told only that something waits, and gets it with `bring_up`,
  which hands it over and takes it off in one: a model that had it in view said it, and forgot to take it off.
- **A look knows the ones before it** (2026-12-30). Each starts blank, and its notes held only what it had thought worth noting, so
  the same bot searched for one thing in 18 looks and checked the weather in 32 of 41. Now a look is told how its last ones ended and
  what they keep looking up, counted by the gateway, not by the bot.
- **What it cannot see, it says** (2026-12-30). Asked to watch for something it had no tool for, a bot looked for the tool nine times
  and told nobody. Now its prompt lists what the gateway has that is not turned on for it.
  That list named `wake_me` under Scheduled Tasks, and a bot that has it in every chat stopped following its work and asked for
  the group to be turned on; since 2026-12-31 it does not, and says that a tool the bot was given works.
- **Words, not meaning.** The index matches words and their forms. If real searches miss too much, a local embedding model
  can be added beside it.

## Opportunity lifecycle

```
discovered ──(more evidence, or owner says useful)──► active
    │                                                   │
    └──────────────► resolved · dismissed · expired ◄───┘
```

The bot adds, revises, confirms, merges, resolves and expires. Only the owner dismisses, by hand or by saying so in the
chat, and only the owner reopens. An expiry date closes one without a model call, and the item
comes back to a look the day before; a review date brings it back to a look
(7 days when none is set), even without news. When its next step is to ask the owner, the bot is told to ask then, once.
Titles closed in the last 30 days are shown to the bot, so it does not add them again.

An item is one open question or thing to do, in one or two sentences (500 characters; longer is refused, not cut). Notes and
items point at messages instead of copying them, and what a profile already does for the owner is left to that profile.

The owner's marks teach it. Useful confirms an item; Not Useful closes it. Either one is news to the next look, which works
out what it says about what the owner wants beyond that item and keeps it as a line in the notes, marked "(from marks)", so
a later mark or the owner's own words can change it.

## The app

A bot opens into its chat, as a contact does: the conversation fills the view, the avatar shows its state, and a turn the
bot started has no message above it. Behind it, on demand: its list, activity, past looks, and settings. In the chat, an
opportunity card has its buttons, and a hand-off card opens a new chat with the profile with the message as a draft.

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
- [x] **T1 Search index:** every message of the owner's chats, for bots and the profiles' `chat_search`.
- [x] **T2 Looks with tools:** Durable runs, news lists, the bot's tools, the guard, budgets between steps, restarts.
- [x] **T3 The chat:** one thread per bot, its prompt, cards, hand-offs, notes from what the owner says.
- [x] **T4 Writing first:** `tell_owner`, limits, seen and unread, notifications in the bot's name.
- [x] **T5 App:** the chat as a bot's main view, the details behind it, cards, unread, notifications.
- [x] **T6 Projects:** a switch per project lets bots read its shared chats (off by default, private chats never).

## Later

- A chat finishing wakes the bots that read it, instead of waiting for the interval; follow-ups at an exact time.
- MCP servers the owner turns on for a bot, read-only: planned in `docs/BOT-MCP.md`.
- More sources, each with its read-only tools (GitHub, email, Home Assistant); bots reading each other's lists; bots on
  members' gateways listed in one app.
- Goals and commitments; approval-gated actions through the existing approval broker.
- A Bots view in the panel; search over all chats in the app, on the same index.

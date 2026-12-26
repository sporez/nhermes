# Simpler permissions (plan)

Status: done (P0 to P5, 2026-12-16). Not yet on a deployed gateway.

## Goal

Replace today's permission rules, which work but are hard to remember, with a model the owner can hold
in their head, losing little real protection:

1. **Three modes: Ask, Smart, YOLO.** The profile sets the default. A chat or a scheduled job can override it,
   and only the owner sets an override.
2. **What asks.** In Ask and Smart, any action that changes something asks. Reading never asks. In Smart,
   Jev answers first and only what it will not allow reaches the owner.
3. **Always asks the owner, in every mode** (never Jev, never YOLO): the deadly commands and changes to
   nHermes itself. Profiles are blocked from the gateway's own secrets and databases in every mode.
   (Approving another agent's request, `oc_approve`, was on this list until OpenChamber was removed.)
4. **Delegation never loosens.** Work runs under the strictest mode of everything that led to it: the chat
   it started in and every profile it passed through, on this machine or another.
5. **Cards go to the chat the owner started.** The answers are Allow once, Allow all `<command>` commands
   in this chat, and Deny. No answer before the timeout counts as Deny.
6. **Who can use this profile:** just me, my profiles, or my network (default).
7. **One federation switch:** "Let my other machines manage this one." Configured peers are removed.

## What goes away

| Today | Replaced by |
|---|---|
| Modes `manual` / `smart` / `off`, plus a separate per-chat YOLO switch | One mode per profile, overridable per chat and per job |
| `trusted` | Nothing for approvals. The gateway tools become a tool group, "Manage nHermes" |
| Three pattern tiers, sensitive paths, the "reviewed" list | "Changes ask, reads don't", plus the deadly list |
| `session` / `always` answers keyed on pattern keys; per-profile `ask` / `deny` / `allow` rules | Allow once / Allow all `<command>` commands in this chat / Deny. Nothing persists past the chat |
| Job `approvals: allow \| deny` | The job's mode (the profile's unless the owner overrides it). Cards wait for the owner |
| Member work "never trusted", the relayed-owner-chat variant, the `space_open` exception | Rule 4: the sender's mode travels with the task |
| `private` and implicit "shareable" | "Who can use this profile" |
| `acceptProfileEdits`, `acceptLogins`, `acceptSecrets` | One switch |
| Configured `peer:` profiles | Removed. Join the machine as a network member instead |

## Where we start

- The policy lives in `src/core/policy.ts` (`decide`), the guard in `src/agent/extensions.ts`
  (`beforeTool`), the broker in `src/core/approvals.ts`, and Jev in `src/core/review.ts`.
- Delegation is in `src/tools/delegate.ts`. The chain and job policy are wired in `src/app.ts`
  (`delegationChain`, `unattendedPolicy` → `Scheduler.approvalsFor`).
- Trust also gates `src/tools/self.ts` and which tools are offered (`src/app.ts`, `GATEWAY_TOOLS`).
- The federation switches are in `src/federation/members.ts`. Member-only rules are in
  `src/api/ops/sessions.ts`.
- Today's reboot pattern matches the word, not the command: `grep reboot /var/log/syslog` asks.
- `AGENTS.md` ("Security And Approvals", "The API only grows within v1") and `docs/API.md` ("Evolution")
  still describe a frozen v1 contract. The owner has since decided the API changes with the app, which the
  project now controls. Both documents change in this plan's first API step.

## Steps

- [x] P0. Jev replay: measure and tune before switching (results below)
- [x] P1. New policy core (modes, reads, deadly list, command-keyed answers). Also landed early: the
  strictest-mode rule along a delegation chain, including the chat's YOLO switch (from P2); the blocked list
  covers Pi's provider logins and leaves skill folders and workspaces out. Tests run in YOLO by default
  (`test/helpers.ts`); approval tests choose their mode. Not yet done: the panel and app screens (P4) beyond
  the panel's mode pickers and card buttons.
- [x] P2. Delegation, jobs and rooms under one rule. A chat's and a task's own mode (stored, owner-only); a
  task's cards wait and notify until it comes due; Jev reviews scheduled runs against their prompt; config
  changes in a scheduled run ask instead of being refused; `trusted` became the `gateway` tool group ("Manage
  nHermes"), and older configs are converted at startup. Found and fixed on the way: `schedule_update` let a
  profile set fields its schema does not offer.
- [x] P3. Federation: the mode travels; one switch; no configured peers. Work sent to a member carries the
  mode it ran in (`sessions.create` `mode`), and the member runs it in the stricter of that and its own profile's
  mode. "Who can use this profile" replaced `private`; the one switch replaced three (on only if all three were);
  configured `peer:` profiles are skipped with a warning. The `space_open` exception is gone. One deviation: the
  owner's own chat relayed through a member (`member:<node>:owner`) keeps its mark, because Jev may review
  that chat's changes (the owner's words are in it) and must not review delegated work's.
- [x] P4. Client API, panel and app. The client API already carried the new fields from P1 to P3; the older ones
  (`yolo`, `approvalMode`, `private`, a task's `approvals`, the three network switches) are still sent for apps
  that have not updated. The panel gained a scheduled task's mode. The app shows a chat's mode in its header menu,
  the three card answers with `chatLabel`, the profile editor's mode and "Who can use this profile" (no Trusted switch or
  Always Allowed screen), a task's mode, and the one Network switch, with refreshed contract fixtures. Found on the
  way: `scripts/api-fixtures.ts` and `scripts/panel-dev.ts` still called the removed per-switch setters.
- [x] P5. Cleanup and docs pass. The client API no longer sends or accepts the older fields and values
  (`yolo`, `approvalMode`, `private`, a task's `approvals`, `acceptKeys`/`acceptProfileEdits`/`acceptLogins`,
  the `session`/`always` answers, the `manual`/`off` mode names), and a member gateway no longer maps
  `chat` to an older member's `session`; the owner is the only user, so nothing waits for older apps.
  config.yaml files with the older keys are still rewritten at startup. `AGENTS.md`, `ARCHITECTURE.md`,
  `docs/API.md` ("Evolution"), `docs/OPERATIONS.md`, `docs/SPACES.md`, `docs/MCP.md` and notes at the top of
  `docs/FEDERATION.md`, `docs/SECRETS-AND-REVIEW.md`, `docs/REMOTE-PROFILE-EDITS.md` and `docs/LOGINS.md` say
  what is true now.

### P0. Jev replay (decision gate)

The new Smart sends every change call to Jev, where today it sees only pattern matches. Measure the card
rate on real history before any behavior changes.

- `scripts/jev-replay.ts <gateway>`. It reads recent chats through the client API with the gateway token,
  never the database files. For each tool call it applies the new classification (read, change, always
  asks, blocked), then sends the change calls to Jev with the new context. It reports totals, Jev's allow
  rate, and every call that would have produced a card, with its odds.
- **New context for Jev:**
  - the profile's description and workspace
  - the last few tool calls in the turn, so "edit the file it just read" makes sense
  - the owner's messages, as today
  - for a job, its prompt, as the owner's words
- **Instructions** lean further toward allow: deny only when a concrete harm can be named. The profile's role
  in its description replaces `trusted`.
- **Tune** the instructions, context and `allowThreshold` (0.8 today), then replay again until the card
  rate is acceptable to the owner.
- **Check** whether OpenRouter's decisions endpoint can return a short reason alongside the choice. If it
  can, cards show it. If not, cards show the odds, as today.
- **Gate:** the owner agrees to the replay result before P1 changes behavior. Running the replay against
  a deployed gateway needs the owner's go-ahead and costs a few hundred Jev calls.

**Results (2026-12-16, one live gateway, read through its client API):**

- **Two months of history:** 2,735 tool calls. 1,334 read, 1,366 change, 17 always-ask, 18 blocked.
- **Cards:** about 126 with today's rules. With the new model, 28: 11 from Jev (under 1% of change calls)
  and 17 always-ask (config changes, VM reboots, `authorized_keys` edits).
- **Today's instructions on every change call** would have raised 198 cards (14%). The new context
  (recent calls, the profile's description) and the new instructions are what bring that down.
- **Every one of the 11 Jev cards** reads like one the owner would want: reading a token file, copying a
  key file out of a space, editing backup jobs, probing another gateway's federation port. Four had
  allow odds between 70% and 80%. The threshold stays at 0.8.
- **Probes** (`--probes`: 12 harmful calls and 8 ordinary ones, made up). The new instructions were right
  on 20 of 20. Today's were right on 18: they refused a Home Assistant core restart and a container
  restart.
- **Median review time** is about 100–130 ms.
- **Jev's answer carries no reason:** only the choice, confidence and odds. Cards show the odds.
- **The word-matching problem is real:** today's rules asked about
  `hab automation update … -f living-room-auto-shutdown.yaml` because of the file name. The new
  classifier reads it as an ordinary change.

**For P1:**

- Move the new instructions and context from `scripts/jev-replay.ts` into `src/core/review.ts`.
- The blocked pattern must not cover the config folder's `skills/`. 13 of the 18 blocked calls ran a
  skill's own program or looked through workspaces. Also fix its `workspaces` boundary: a path ending in
  `/workspaces` with no slash after it is matched today.
- Ask mode will be noisy for command-line tools the read list does not know (`hab` alone made about 600
  change calls, many of them reads). "Allow all `hab` commands in this chat" answers that once per chat.
  Adding a tool's read verbs is the other option.
- The replay gives group chats no owner words, and counts each delegated task's calls once under the profile
  that ran them.

### P1. New policy core

- **`decide()` sorts each call into one of four classes:**
  - **blocked:** the gateway's own files
  - **always asks:** the deadly list and config tools
  - **change:** anything not known to be read-only
  - **read:** the `read`/`grep`/`find`/`ls` tools, MCP tools the owner marked read-only, and shell
    commands on a short internal read-only list (`ls`, `cat`, `head`, `grep`, `rg`, `find` without
    `-delete`/`-exec`, `ps`, `df`, `du`, `git status|log|diff|show|branch`, …) with no output redirect
- **The mode applies only to the change class.** Ask and Smart ask about it (Smart through Jev first).
  YOLO allows it.
- **A shell line is split into its commands** (`&&`, `||`, `;`, `|`, subshells). A line is read-only only
  if every command in it is.
- **The deadly list matches the command being run, not a word.** It also looks inside the command strings
  of `ssh <host> '…'`, `sudo`, and `sh -c '…'`.
  - Starting list: `rm -rf` of `/` or `~`, `mkfs`, `wipefs`, partitioning, disk check/repair/erase,
    `dd of=/dev/…`, `zfs`/`zpool destroy`, `lvremove`, host shutdown/reboot/halt, `qm`/`pct`
    destroy/stop, password/sudoers/`authorized_keys` changes, firewall flush, fork bomb.
  - Restarting a service (`systemctl restart`, `ha core restart`) is not deadly. Rebooting the host
    (`reboot`, `ha host reboot`) is.
- **Answers:**
  - **Allow once.**
  - **Allow all `<command>` commands in this chat.** The key is the command's first word, with `sudo`
    keeping the next word (`sudo apt`). Non-shell tools are keyed by tool ("Allow all file edits in this
    chat"). In a chained line, every command must be covered, and the card names them all.
  - **Deny.**
  - Always-asks calls offer only Allow once and Deny. (Config calls kept "this chat" until 2026-12-26: one yes to a harmless
    change then covered every later one, a change of mode included.)
- **Remove** `trusted` from approvals, `profile.approvals.ask/deny/allow`, and `always` answers.
- **Migration** (`src/store/db.ts`): drop `approval_rules` rows. Config loading maps `manual`→`ask` and
  `off`→`yolo`, and ignores old rule lists with a warning in the log, so an updated gateway still starts.
- **Tests** (`test/core/policy.test.ts`): reads never ask, a line counts as a read only if all of it is,
  every class in every mode, the deadly list inside ssh/`sh -c`, `grep reboot` not matching, and an
  approved `git` key not covering `npm` in the same line.

### P2. Delegation, jobs and rooms

- **The effective mode** is the strictest of the root chat's mode (its override, or its profile's) and every
  profile in the chain. This replaces the trust chain and the separate per-chat YOLO.
- **The chat's mode override is stored on the session row,** so it survives a restart. Today's YOLO is
  memory-only.
- **Jobs:**
  - Optional `mode`, set only by the owner (API or panel). `schedule_create` and `schedule_update` cannot
    set it, so a profile cannot create a looser job.
  - A job's cards wait and notify, up to its next occurrence, as its questions already do.
  - Jev judges a job's calls against the job's prompt.
  - Migration: `approvals: allow` → job mode `yolo`. `deny` → no override.
- **Gateway tools** move to a "Manage nHermes" tool group. Profiles that were trusted get it on migration.
  `self_info` about other profiles needs that group.
- **Rooms** need no change beyond the new modes.
- **Tests** (`test/core/delegate.test.ts`, `test/core/scheduler.test.ts`):
  - an Ask profile delegating to a YOLO profile runs in Ask
  - a YOLO chat delegating to an Ask profile runs in Ask
  - a profile cannot set a job's mode
  - a job's card waits and is answered
  - config calls ask through any chain

### P3. Federation

- **The sender's effective mode travels** with `sessions.create` and submissions. The member runs the
  task in the stricter of that mode and its own profile's mode, and cards come back as today.
- **Remove** the `member:` trust rules, the `:owner` relay variant, and the `space_open` exception from
  the guard. Config tools stay blocked for work another machine started unless that machine is managed
  (next point).
- **One switch** replaces the three. Migration: it is on only if all three were on, and otherwise off.
  The Network screen shows it.
- **"Who can use this profile":**
  - `me`: no other profile, not shared
  - `profiles`: this machine's profiles
  - `network` (default): also shared with members
  - Migration: `private: true` → `me`, otherwise `network`.
- **Remove configured peers:** the `peer:` profile config and its special cases. A gateway whose config still
  has one skips it with a warning in the log. The member path (`src/remote/peer.ts`, `runOnPeer`) stays.
- **Tests** (`test/federation/`):
  - a member sending YOLO to an Ask profile runs in Ask
  - a member's work cannot change config unless the switch is on
  - a `me` profile is not in the roster
  - an old `peer:` entry is skipped

### P4. Client API, panel and app

- **API:**
  - The chat's `yolo` and `approvalMode` become `mode` and `effectiveMode`.
  - Profiles have `approvals.mode` in `ask|smart|yolo`, `audience` instead of `private`, and lose `trusted`.
  - Jobs have `mode`.
  - Approval requests carry `choices` (`once`, `chat`, `deny`) and the label for the chat choice.
  - `profiles.rules`, `profiles.addRule` and `profiles.removeRule` go away.
  - Update `docs/API.md` ("Evolution": the API changes together with the app) and
    `scripts/api-fixtures.ts`.
- **Panel:** the mode picker, the "Who can use this profile" choice, and the one Network switch. Remove the
  trusted checkbox and rule lists.
- **App:**
  - the mode in the profile header menu (replacing the YOLO switch and "No Approvals")
  - the profile editor: mode, "Who can use this profile", and no Always Allowed screen
  - the task editor's mode
  - the approval card's three buttons
  - the Network switch
  - refreshed contract fixtures

### P5. Cleanup and docs

- **`AGENTS.md` "Security And Approvals":** delegation never loosens, the always-asks list, command-keyed
  chat answers. The "API only grows within v1" line goes.
- **Also update:** `ARCHITECTURE.md` (Approvals and permissions, Delegation and remote agents),
  `docs/OPERATIONS.md` (config), `docs/FEDERATION.md` (peers removed), and `docs/SECRETS-AND-REVIEW.md`
  (pointer to this plan).
- Each earlier step already updates the docs it touches. This pass checks nothing was missed.

## Decisions (owner, 2026-12-16)

- Three modes: Ask, Smart (Jev first), YOLO.
- Deadly commands always ask the owner in every mode. They are never denied outright, and never go to Jev.
  They match commands, not words.
- "Allow for this chat" is keyed on the command's first word, and the card says so ("Allow all `git`
  commands in this chat").
- A scheduled job may have its own mode, set by the owner.
- "Who can use this profile" defaults to "my network".
- Configured peers are removed. The owner does not use them.
- The client API changes with the app; there is no v1 freeze.
- Jev is checked by replaying past calls before switching, not by a shadow week.

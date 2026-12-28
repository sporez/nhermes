# AGENTS.md

Guidance for coding agents working on nHermes.

## Project Intent

nHermes is a small, self-hosted personal agent platform. Pi Durable runs the agents; this project adds
what Pi Durable leaves to its host (profiles, sessions, approvals, memory, schedules, notifications, remote
hosts, federation, the web panel) and its own client API (`docs/API.md`), which the nHermes app for Mac,
iPhone and iPad speaks.

Keep it small. `ARCHITECTURE.md` ends with "Why not more"; read it before adding a subsystem.

## References

- Design and trade-offs: `ARCHITECTURE.md`. Read the relevant section before cross-layer work.
- Profile permissions in plain terms (the model being built): `docs/SECURITY.md`.
- Install, service, connecting the app, backup, upgrade: `docs/OPERATIONS.md`.
- The client API (the contract clients build on): `docs/API.md`; how it came to replace the Hermes layer:
  `docs/CLIENT-API.md`.
- What is verified, and how: `docs/STATUS.md`. Phases and what is next: `docs/BACKLOG.md`.
- Feature plans: `docs/FEDERATION.md`, `docs/REMOTE-PROFILE-EDITS.md`, `docs/SECRETS-AND-REVIEW.md`, `docs/SPACES.md`,
  `docs/PERMISSIONS.md`, `docs/PERSISTENT-BOTS.md`.
- Upstream pins and the contracts we consume: `UPSTREAM.md`. Read-only upstream clones live in
  `reference/` (gitignored; recreate them with `scripts/fetch-upstream.sh`). Read them instead of guessing
  how Pi Durable behaves. Never edit them.
- Optional maintainer guidance: a gitignored `CLAUDE.local.md` / `AGENTS.local.md` may supplement this
  file. Machine names, deployment paths and personal workflow belong there, not here. A missing overlay
  must not block an ordinary task.

## Scope And Authorization

- Apply the task's explicit scope first. A read-only audit or planning request does not authorize
  implementation. Do not commit, push, deploy or do unrelated cleanup unless the task asks for it.
- **The repository is public, and `main` is the release channel.** Deployed gateways update from GitHub
  `main` (panel "Update now", `nhermes update`). A push to `main` ships to every machine that updates.
  Push only when asked.
- Deployed gateways run from their own checkouts with their own config and data, not from this
  development checkout. Do not restart, update, or run live scripts against a deployed gateway without
  asking.
- Preserve existing working-tree changes. Inspect the actual files and diff; do not assume HEAD holds all
  local work.
- Report contradictions among the task, these docs, the code and observed behavior. Do not quietly pick
  the reading that allows more work or easier validation.

## Phased Plans And Worker Delegation

- Delegate bounded, self-contained work: codebase research, test inventories, targeted review, and
  implementation. The main agent owns the plan, design decisions, ordering, integration and user
  communication.
- Give each worker a precise scope, foreseeable edge cases, constraints, deliverables and the
  verification commands it may run. Require it to report files changed, checks run, failures and
  decisions needed.
- Inspect worker diffs before integrating or starting a dependent step.
- Do small or tightly coupled changes directly when delegation costs more than it saves.
- Workers editing in parallel must not share one gateway data directory or port. `test/helpers.ts`
  gives each test a temp dir and port 0; follow that for any ad hoc gateway.

## Architecture Rules

- **Pi Durable is the engine.** Never run a model loop here. Generation, tool calls, retries, compaction,
  the inbox, abort and restart recovery are Pi Durable's. `src/engine/` is the only owner of the
  Harness.
- **One process owns each Durable database.** `nhermes serve` opens `data/durable.sqlite`; the CLI and
  scripts never open it. They use the running service's admin API.
- **The client API only translates.** `src/api/` maps operations onto `core/` calls and canonical events
  onto its own events, from one operation table for HTTP and the socket. No agent state lives there beyond
  per-socket bookkeeping. The same goes for `src/panel/` and `src/federation/` routes: put behavior in
  `core/` and call it. The API changes together with the app (`docs/API.md` "Evolution").
- **Upstream before custom.** Providers, OAuth and `models.json` come from Pi's `ModelRuntime`; SKILL.md
  discovery from Pi's skills loader; SSH from `pi-env`; file and shell tools from `pi-durable/tools`;
  browser control from Playwright. Check `reference/` before writing something Pi already has.
- A profile is separate from its sessions. Resetting, compacting, archiving or deleting a session never
  touches the profile, its memory or its jobs.
- `app.sqlite` is ours. Schema changes are forward migrations under `schema_version` in
  `src/store/db.ts`; a running gateway upgrades in place, so never break existing rows.
- Before adding a type, helper, formatter or state machine, search with `rg` for an existing one. Put the
  behavior at its owning seam from the start; do not add it to the nearest file and promise a cleanup.

## Security And Approvals

This software runs shell commands, controls browsers and desktops, and reaches other machines. Treat
changes to these areas as security-relevant:

- Approvals are enforced on the server (`src/core/approvals.ts`, `policy.ts`, `review.ts`), never only
  in a client. A client can only answer a request the server raised.
- The model is in `docs/SECURITY.md`: three modes (Ask, Smart, YOLO), set per profile and overridable per chat
  and per scheduled task by the owner only. Reading never asks. The always-ask list (disks, reboots, SSH
  access, firewalls, changes to nHermes, the owner's Mac app data outside MacBridge) asks the owner in every mode, never Jev; the gateway's own config,
  secrets and databases are refused in every mode.
- Delegation never loosens. Work runs in the strictest mode of the chat it started in and every profile it
  passed through, and that mode travels to other machines. A denied action must not succeed by routing it
  through another profile, a member gateway, a job or a room.
- Every command in a shell line must be allowed on its own. A chat's "Allow all `<command>` commands in
  this chat" answer is keyed on the command's first word, covers only that chat, is kept nowhere else, and
  is never offered for the always-ask list.
- Profile shells get a scrubbed environment. Known secret values are redacted from tool output, transcripts
  and events. Keep it that way when adding a tool, event or log line.
- Secrets are write-only in the panel and CLI. Never log, return or echo a token, key or PSK.
- Federation traffic between members uses the TLS-PSK port. Do not add an unauthenticated member route.
- When a security fix comes from a real finding, add a regression test and a line under "Security
  findings" in `docs/STATUS.md`.

## Privacy And Test Data

- Never commit `secrets.env`, `.env`, `data/`, SQLite files, tokens, API keys, PSKs, invite codes or
  real chat content.
- Test data and examples never name a real machine. Use `example.com`-style names and documentation
  addresses (`192.0.2.x`, `198.51.100.x`, `2001:db8::`); use `10.0.0.x` when a private address is
  needed. Tests never reach the network. They use the faux model provider, fake servers and recording
  transports.
- Comments, docs and commit messages carry no local paths, hostnames, IP addresses, device ids or
  gitignored file references. Cite tracked files or public upstream sources.

## Code Style

- TypeScript run directly by Node 24 type stripping: `erasableSyntaxOnly` means no `enum`, no
  `namespace`, no constructor parameter properties. Imports use the `.ts` extension. Tabs for
  indentation. Match the surrounding file.
- `strict` and `noUncheckedIndexedAccess` are on. Narrow properly; use `!` only where the invariant is
  local and obvious.
- Dependencies are exact versions, no ranges. Prefer Node built-ins (`node:sqlite`, `node:test`,
  `fetch`) before adding a package. The six `@earendil-works/*` packages come from one Pi release and
  are upgraded together, only with `npm run update-pi` (see "Updating Pi").
- A file opens with a short comment saying what it owns and any invariant that is not obvious. Other
  comments explain a real invariant, compatibility fact or upstream behavior, briefly. Do not present an
  unconfirmed diagnosis as an invariant.
- User-facing text (panel, API error messages, notifications, tool descriptions, errors) is plain and
  concrete: say what happened and what to do, without internal terms.
- The panel (`src/panel/static/`) is plain HTML, CSS and JS with no build step. It runs in embedded
  browsers and Safari: no `window.confirm`/`alert`/`prompt`; ask in the page.

## File Size And Structure

- File size is a signal, not a quota. At 800 lines, decide whether the file holds more than one
  responsibility before adding to it, and say so in the handoff. A cohesive file may stay large; a split
  follows a real seam, never a line count.
- Do not add net-new production code to a file at or above 1,000 lines without first extracting a
  responsibility, unless the user approves an exception.
- If a gate needs a broader refactor than the task authorizes, report the smallest compliant approach
  and ask.
- Keep one authoritative copy of each piece of state. Delete identity wrappers, pure forwarders and dead
  branches within the approved scope. Never delete a valid regression test to make a run pass.

## Testing

- `npm run typecheck`: under a second. Run it after every meaningful edit.
- `npm test`: the whole suite, about 600 tests in two to three minutes, faux model, no network. Run it before
  handing off any code change. A single file: `node --test test/core/schedule.test.ts`.
- `npm run test:upstream`: the Pi Durable contract tests. Run them after any Pi bump or engine change.
- Tests live under `test/<area>/` and mirror `src/`. Shared setup is `test/helpers.ts`; the client API's test
  client is `test/api/client.ts`. A new behavior, state transition or security rule gets a test in
  the matching area.
- A test never harms the machine it runs on, not even when approvals are broken: the suite also runs on live gateways.
  No `sudo`, `rm -r`, `curl | sh` or anything outside the test's own folders. `test/safety.ts` lets only a short list of
  commands reach a shell and fails the file that tries another; do not widen it to get a test through. For a command
  that is only judged, name a program that is not there (`./missing/reboot`).
- Wait for real events (`waitEvent`, completions, fakes' own signals). Do not add sleeps or polling loops
  to make a test pass, and do not weaken assertions or raise timeouts to get green.
- Live checks are opt-in and cost real model calls: `scripts/smoke.ts`, `scripts/approval-smoke.ts`. Run
  them only when asked, against a gateway the user names.
- A live check never notifies the owner. Every reply that finishes in a chat is pushed to all their devices, also in a chat
  that is not kept or is deleted right after. So a live script, one-off ones included, opens the socket and names its chats
  in `presence.set` before it sends the first message (`docs/API.md` "Presence"), and keeps that socket open until the last
  reply has finished. Approvals and questions are pushed all the same: tell the owner before a check that raises one.
- Panel work: `node scripts/panel-dev.ts` starts two throwaway local gateways with a fake model. Open
  the panel and look at the change, light and dark, before handing off a UI change.
- Reuse a passing result when its inputs have not changed. Documentation-only edits need no test run.

## Updating Pi

A new Pi goes into this checkout, is tested here, and reaches the gateways as an ordinary software update. This is the only
way to update it. Do not start a Pi update on a gateway that updates from this repository (the Pi button in the app or
panel, `piUpdate` in the client API), do not run `npm install` in a gateway's checkout, and do not edit the pinned versions
by hand: each leaves gateways and code on different releases, or the pins out of step.

1. **Update here.** On `main`, with nothing uncommitted and level with its remote: `npm run update-pi`. It takes about four
   minutes, so give the command enough time. It pins the newest release (`package.json`, the lockfile, `UPSTREAM.md`,
   `scripts/fetch-upstream.sh`), refreshes the list of models with fast mode (`src/models/fast-models.json`), installs it, moves `reference/pi` to it, and runs the type check, the contract tests and
   the full suite. "Pi is up to date" means there is nothing to do.
2. **If a check fails,** the new release stays in the working tree and nothing is committed. Find the cause: a change in Pi
   (the script prints the command that shows its changelogs) or a bug of ours. Fix it here, then run `npm run typecheck`,
   `npm run test:upstream` and `npm test` yourself, because the script does not start with uncommitted changes. To give up
   the update, use the command it prints for going back.
3. **Read what changed in Pi** with the changelog command it prints. For each breaking change, check whether `src/` uses it,
   and correct what `UPSTREAM.md` says about it.
4. **Commit** the pin files as `build(engine): Pi <version>`, with a "Pi <version>" entry in `docs/STATUS.md`. A fix that
   stands on its own is its own commit. Push only when asked. `npm run update-pi -- --push` commits and pushes as soon as
   the checks pass, along with any commits not pushed yet and without steps 3 and 4: only when the owner asks for that.
5. **Update the gateways** only when asked, one after the other. On each: `nhermes status` says `"running": 0`; take a
   backup (`nhermes backup --secrets --out <file>`), because a software update does not copy the chat store aside and an
   older Pi may not open it again; `nhermes update`; then read its log since the restart, and check that `nhermes members`
   reaches the others. The machines are in the local overlay.

## Docs With Every Change

Each change lands as a tested commit, with its docs updated in the same commit:

- `docs/API.md` when an operation, event, field or error code changes (the API changes together with the
  app; see its "Evolution"), and `scripts/api-fixtures.ts` when a client's contract tests should see it.
- `docs/STATUS.md` when something is newly verified, automated or live. Say which, and against what.
- `docs/BACKLOG.md` when a phase item finishes or new work is deferred.
- `docs/OPERATIONS.md` when install, config, CLI or panel use changes.
- `ARCHITECTURE.md` when a boundary, data owner or principle changes.
- A feature plan's own progress section when working from one.

When review turns up work that should be deferred, report it and ask before adding it to the backlog.

## App Parity

The nHermes app for Mac, iPhone and iPad is the main client. It lives in its own repository, and the gateway
and the app ship together: a feature a user can see or use here is not finished until the app has it too.

- When a change adds or changes something a user can do or see through the client API (an operation, event,
  field, error code or setting, or a new profile capability the app should show), make the matching app change in
  the same task. Follow the app repository's own agent guide. Land the gateway side first, then build the app
  against a gateway from that source.
- Changes with no client-visible effect (refactors, engine fixes, tests, admin that lives only in the panel or
  CLI) need no app change. When unsure, check what the app shows today.
- When `scripts/api-fixtures.ts` changes, refresh the app's contract fixtures from it.
- If the app repository is not available here, or the task is explicitly gateway-only, say so in the handoff
  and list the app work left (screens, fields, events), so it can be scheduled. A gateway feature never ships
  without either its app change or that list.
- The app repository's location is in the local overlay. The same commit and push rules apply there.

## Commits

Conventional Commits with a scope, one logical change each:

```text
fix(api): a chat deleted on another device leaves every client's list at once
feat(federation): members with no notification transport forward to one that has it
docs(spaces): space_copy verified on a live desktop
```

- Scopes name the area: `api`, `panel`, `federation`, `rooms`, `sessions`, `spaces`,
  `scheduler`, `memory`, `skills`, `tools`, `engine`, `models`, `install`, and so on.
- The subject says what is now true for the user, in plain words, not the mechanism. Put mechanism and
  reasoning in the body when it helps.
- Lowercase after the scope, no trailing period.

## Handoff

Before handing off a code change:

- Typecheck and the full suite pass, or say exactly what failed or did not run.
- Read the whole diff. Check touched files against the size and ownership rules, and look for duplicated
  helpers or parallel state.
- For security-relevant changes, confirm the approval, privilege and redaction rules above still hold,
  and name the test that shows it.
- Docs updated as listed above.
- App parity: the app change is made, or the handoff lists the app work left (see "App Parity").
- Report what was verified, how (automated, panel-dev, live), what was not, and any decision left for the
  user.

Implemented, verified, committed, pushed and deployed are separate states. Say which one the work is in.

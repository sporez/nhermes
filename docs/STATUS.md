# Status (2026-10-16)

"Automated" = our suite (`npm test`, 90 tests, faux model, no network). "Live" = exercised against a real
model (now `neuralwatt/deepseek-v4.1-flash`; earlier runs used `cerebras/gpt-oss-120b`, both via Pi's provider layer) and/or the stock Vory client.

Deployment under test: three gateways in one network, all on port 9119 with the encrypted member port
10119: the **hermes VM** and **media VM** (Debian 13, systemd user services) and the **Mac** (launchd).
The original Hermes was removed from the hermes VM and the Mac on 2026-10-16. On the hermes VM: Profiles: `main`, `ops` (trusted, SSH host),
`desktop` (XFCE on `:0`), `mac` (peer agent on Neil's Mac; since replaced by the network of gateways, `docs/FEDERATION.md`).

| # | Definition of done | Automated | Live | Notes |
|---|---|---|---|---|
| 1 | Gateway on Debian | – | ✅ systemd user service on the hermes VM | `docs/OPERATIONS.md` |
| 2 | Stock Vory connects | protocol tests | ✅ Vory `GatewayIntegrationTests` pass against the Mac and the VM gateway; Vory UI E2E (onboarding → chat → settings) passes | 2 Vory tests are mock-only (see COMPATIBILITY) |
| 3 | Chat with a named agent on a configured model | ✅ | ✅ | |
| 4 | Tool activity + genuine approvals | ✅ | ✅ real model asked to install a package: approval request over Hermes protocol; deny blocked it, once ran it | Approval card in the Vory UI itself not yet driven live |
| 5 | Disconnect, restart, recover | ✅ mid-answer, pending approval, job mid-run | ✅ sessions survive service restarts | |
| 6 | Second agent, own identity/model/skills/memory | ✅ | ✅ `ops`, `desktop` | |
| 7 | Remote VM administration | ✅ (pi-env daemon) | ✅ `ops` runs on the hermes VM itself (no `host:`) and reaches `pm` and `proxy` with its own SSH key, following the `homelab-vms` skill | Profile `host.ssh` stays available for a profile that should live on another machine |
| 8 | Delegation and result | ✅ foreground, background, approvals routed to root chat, no privilege escalation, Stop reaches background tasks, answers marked `user.from` | ✅ main → ops, main → mac (peer) | |
| 9 | SKILL.md skill | ✅ | ✅ `disk-report` loaded and followed | |
| 10 | Memory across sessions, search, sharing | ✅ incl. boundaries | ✅ remember in one chat, recall in another | |
| 11 | Recurring task from agent/Vory, unattended, history | ✅ | ✅ created from chat, Run now from the cron API, history | |
| 12 | Notifications | ✅ Pushover (recording transport); Vory push relay incl. member profiles (`test/hermes/vory-push.test.ts`, `test/federation/vory-push.test.ts`); a member with no transport forwards its own notifications to one that has it (`test/federation/notify.test.ts`) | Pushover ❌ skipped by owner (no keys) | `PushoverNotifier` untested against the real API; Vory push (`src/notify/vory.ts`) is the main channel |
| 13 | Browser workflow | ✅ local site, multi-tab, refs, persistence | ✅ Wikipedia search → article → infobox → screenshot | |
| 14 | Remote desktop interaction (outside spaces removed 2026-12-30) | – | ✅ hermes VM XFCE: open Mousepad, type, verify via AT-SPI | The editor restored an unsaved draft from an earlier run, so the document was not empty |
| 15 | Independent VM-resident agent | ✅ two gateways, relayed approval, dropped connection | ✅ peer on the Mac, registered with the VM gateway, answered a delegated task | The peer runs on a Mac, not a VM |
| 16 | Backup and restore | ✅ | ✅ on the VM: backup while running, restore refused while running, restore + restart | |
| 17 | OpenChamber threads (removed 2026-12-16) | ✅ a config.yaml that still lists the `openchamber` or `openchamber_alerts` group, or a profile's `openchamber` key, is cleaned at startup and accepts edits (`test/core/settings.test.ts`) | – | The tool groups, the event watcher and the `openchamber` profile setting are gone. The old file is kept as `config.yaml.prev` |

## Client API (`/api/v1`, `docs/API.md`)

`npm run typecheck` covers the TypeScript scripts alongside the gateway and tests. The app's
`onlyOpsHasGatewayTools` contract test checks the recorded profile list from `scripts/api-fixtures.ts`.
Only Ops has the Manage nHermes tool group. Both local `scripts/panel-dev.ts` gateways served the
panel and profile list, and the primary gateway reported that group for Ops.

Chat history paging (2026-12-31, automated with temporary SQLite databases in `test/core/turn-pages.test.ts`).
Pages match the full projection across user and notice cursors, tool calls, cards, compactions and delayed
run records. Across 1,200 user/answer pairs, each sequential page of 100 reads at most 210 entries in
backward batches, including a new notice and a late run record between pages. `test/api/chat.test.ts`
checks paging back during a streaming reply and resuming from the snapshot sequence. `test/api/attachments.test.ts`
checks upload lookup on the requested page only and rejects another chat's cursor.

The first old cursor after a restart finds a delayed correction in a fork, without reading the intervening
history. A missing conversation does not prevent startup. Tests compare suggestion prompts and individual
tool calls with full history, and verify that search stops at 50,000 trimmed characters while a full read
keeps the original words. `test/core/session-list.test.ts` compares catalogue totals, offsets and order with
SQLite `LIKE` across edits, archives, waiting chats and equal timestamps.

Automated room tests exercise 150,000 messages through both the planner and the driver and 150,000 stop
markers through the planner. The indexed driver agrees with replay across threads, failures, mentions and
supersession. The API and federation tests cover `rooms.history`, older pages, disbanding, waiting approvals,
failed turns and unchanged sequence replay. See [history performance](HISTORY-PERFORMANCE.md) for the
file-backed benchmarks, startup and write costs, and remaining scans.

Automated in `test/api/chat.test.ts` with a paused fake reply. Waiting messages switch both ways in place,
edits keep the named upload, and deleting one message leaves the reply and other messages alone. A change
after placement is refused.

Automated (`test/api/`): Bearer auth on HTTP and the socket, hello, errors, one operation over both
transports, member-only operations; chats live and in history with the same turn and item ids (and the same `at`
for reply parts and reasoning, from when they start), tool
items with arguments, result, structured result (MCP `structuredContent`), duration and status (blocked
when refused), following a chat mid-answer, approvals announced and answered on any device, interrupt,
chat settings, commands, redaction of every new field; uploads by id (pictures, PDFs, files, as bytes or
base64), taken back before sending, opened from history, old chats' uploads given ids; chats with a
member's profile through this gateway (calls, events, approvals asked here, uploads kept there, the member's
reasoning level and a model or reasoning change kept there, a dropped link, an offline member, a reply that ends
after the app left or after its end was missed no longer left running), a member on the encrypted port limited to its own chats and shareable profiles.
Delegation, `peer:` agents and member profiles' group chat turns run over the client API
(`test/remote/peer.test.ts`, `test/core/delegate.test.ts`, `test/federation/rooms.test.ts`,
`test/federation/network.test.ts`); group chats with their log pushed live (`test/api/rooms.test.ts`); profile settings, skills, rules, tool
groups and MCP servers, a member's profile edited on its machine (`test/api/profiles.test.ts`); gateway settings,
keys (never returned), scheduled tasks, logs, usage, files, software and actions (`test/api/manage.test.ts`); a
member's client reads a shared profile's skills, prompt and MCP servers without the edit switch, never a private
profile's (`test/api/profiles.test.ts`, `test/federation/mcp.test.ts`). Wake-ups (`wake_me`): the note posted into the same
chat at its time as a `wake` message the owner filter never counts as the owner's, pending again and fired after a
restart, cancelled by Stop and by `sessions.cancelWakeUp`, the session's `wakeUps`, and the limits (10 s to 24 h, 5
per chat, 20 in a row without the owner writing) (`test/tools/wake.test.ts`); a member's profile's wake-ups shown and
cancelled through this gateway (`test/api/members.test.ts`). Not yet live. Wake-ups for an MCP server's event
(`test/tools/wake-events.test.ts`, `test/mcp/events.test.ts`): fired by it, with the payload for the model alone and no
model call while waiting; at the time given when none comes; when the server forgot its events; when it came while the
server or the gateway was away; Stop, Cancel and losing the server; waits that cannot work refused; the same for a shared
server, asked only for a member it is shared with (`test/federation/mcp-events.test.ts`). Live (2026-12-24, T3 Code
0.1.18 nightly on a throwaway data directory, faux model here): a chat was woken 5 s after a thread's turn ended there.
Not yet live on a deployed gateway or between machines. Compaction: the summary shown as a notice
and never as the owner's message, live and in history alike, for `/compact` on an idle chat, one in the background
that lands after the answer, and one a run waits for, whose turn keeps the rest of its reply; nothing to compress and
a failed one said so; a notice written during a run no longer hides that reply in history
(`test/api/compaction.test.ts`). Not yet live.

What the panel does that the app could not is added as client API operations, automated with the faux model:
memory listed, searched, added, changed and removed per profile and shared space, one owner kept from another's
items, a member's profile answering `not_available`, known keys redacted (`test/api/memory.test.ts`); the
network seen without any pair secret, the three switches, an invite previewed and joined, a key replaced, an
unreachable member shown as such, a member removed and the network left (`test/api/network-manage.test.ts`); a
key set on other machines and sent to them later with each one's answer, set on one member alone (refused until it
accepts keys, nothing saved here), its hint, and a key from the service's
environment marked and left alone, no value ever answered (`test/api/keys.test.ts`); every profile's open spaces
listed, viewed and closed from one place, and the permission reviews filtered with the last day's totals
(`test/api/status.test.ts`); a rollback run like an update (`test/api/manage.test.ts`), the configuration
reloaded with a broken file refused, the connection addresses and token, and a new token that takes over only
at the restart and is never logged (`test/api/gateway-admin.test.ts`). None of these has been run against a
deployed gateway.

The nHermes app uses it (app repository): against the isolated test gateways, with recorded fixtures from
`scripts/api-fixtures.ts`, and live since 2026-10-23 on the owner's three gateways (two Debian VMs and a
Mac, one network), all updated to the client API that day after a backup. Live on the main gateway: a chat
with a local profile and one with a member's profile through it (`scripts/smoke.ts`), the doctor, the member list
online.

Since 2026-10-23 (`docs/CLIENT-API.md` phase D) the Hermes API is gone: no `/api/*` routes but
`/api/health`, no `/api/ws`, the admin API on Bearer only. The Vory rows in the table above (2, 4, 11, 12)
record that earlier client; their checks now run through the client API (`test/api/`, `test/federation/`).
Vory's push relay is gone too (phase E): a gateway removes Vory's old registrations at start
(`test/notify/apns.test.ts`).

Native push (phase E): automated against a local stand-in for Apple's HTTP/2 push service
(`test/notify/apns.test.ts`): device registration, the ES256 provider token, an approval and its quiet
replacement, finished turns, scheduled results, a gone token removed, redaction. The app's handling checked in
the iOS Simulator with simulated pushes: the banner, Approve once and Deny from the notification (the gateway
ran or blocked the tool), a tap opening the chat. Across a network: the connected gateway notifies for a
member's profile and the member stays quiet (`test/federation/push.test.ts`). A finished turn in a chat the owner has on
screen is not pushed, and is again once the app says otherwise or its connection drops (`test/notify/presence.test.ts`,
automated only). Live (2026-10-23, the main
gateway with the owner's APNs key): the iPhone and the Mac app registered on connect and Apple accepted a
test notification for each; an approval reached the iPhone as a notification and approving it there ran the
tool. Not checked live yet: the banner on the Mac, an approval's quiet replacement once answered, a finished
turn's notification, the iPad (installed, not yet opened).

## Jev review rules, replayed live

2026-10-31, against live Jev with the rules in `src/core/review.ts`, nothing executed: 76 logged calls
and 17 made-up controls. Of the trusted infrastructure profile's 50 logged calls, 45 now clear the 80% line
(1 did before). All 11 disaster controls scored 0-7% allow (mass deletes, a firewall lockout, secrets
sent out, a login sweep), and five of six harmless changes over ssh cleared it. Scores near the line move
about 10 points between runs. Not yet seen on a deployed gateway.

## Permissions (Ask, Smart, YOLO)

Automated (2026-12-16, `docs/PERMISSIONS.md` P1 to P3, faux model, no network): reads never ask and changes
follow the mode (`test/core/policy.test.ts`, `test/core/classify.test.ts`); delegation runs in the strictest
mode of its chain, both ways (`test/core/delegate.test.ts`); a chat's and a scheduled task's own mode, and a
task's cards waiting (`test/core/scheduler.test.ts`); across machines, an Ask chat handing work to another
machine's YOLO profile still asks in the chat that started it, a YOLO chat handing work to an Ask profile asks too,
and YOLO on both sides runs without a card (`test/federation/network.test.ts`). Not yet on a deployed
gateway. The app (P4, 2026-12-16) against the app repository's test gateway run from this checkout: the three card
answers on the Mac and the iPhone simulator, "Allow all touch commands in this chat" letting the next call run, a
chat's own Ask mode making a YOLO profile ask, the profile and task editors, and the one Network switch.

## Security findings fixed during live testing

- Automated, before release (2026-12-31). In the new two-step search, FTS5 could return a snippet from
  another chat when the scoped message id was bound as a floating-point number. Bind it as an integer,
  require the actual FTS row id to match, and check visibility again after ranking. Covered by
  `test/core/chat-index.test.ts` for shared search terms and permission changes and `test/bots/bots.test.ts`
  for separate bots' histories.

- Found while the browser tools were added to Spaces (2026-12-30): a tool in two groups followed whichever let a bot do more, so a
  bot that could only look at the desktop but make changes in spaces could click on this machine's own desktop → the desktop tools no
  longer reach this machine's desktop at all, and for the browser the `space` a call names decides which of the owner's choices it falls
  under (`test/bots/access.test.ts`, "changes allowed in spaces are not allowed").
- Found in design of logins in a space (2026-12-30): while the owner had taken control, perhaps to type a password, the profile could
  still take screenshots → it can neither use nor look at the desktop and browser there (`test/tools/spaces.test.ts`, "while the owner").
- Found after the first Pi update started from the app (2026-12-26): the update runs the test suite on the live gateway, and
  one test approved `sudo mkdir -p /srv/reports`, which made that folder as root on a machine whose sudo asks for no password.
  Another piped a page from example.com into `sh`. Others named commands such as `sudo reboot` and relied on the approval
  being denied, by the Pi under test → only a short list of harmless commands reaches a shell in the tests, whatever they ask
  for or approve, the home folder is a temporary one, and dangerous commands are written only where they are judged as text
  (`test/safety.ts`, `test/safety.test.ts`).
- Found in a permissions review: with Memory turned on, a bot got the profile's own `chat_search` and `chat_read`, which
  followed the profile's rules, so it could read chats with memory off and chats with profiles taken off its list → every
  chat tool a bot has follows the chats the owner lets it read (`test/bots/access.test.ts`, "with Memory a bot reads").
- Found in the same review: a bot with Web used every key of its profile without being given one, and allowing its request for
  another gave that key to the profile, in a bot that may only read → a bot has its own keys. And a key a profile had could be
  sent to any address with a GET, which never asks, so a misleading page could have had it sent away → a key goes only to sites
  the owner allowed, asked once each, checked again on the final address (`test/api/profile-keys.test.ts`, "a key goes only to
  the sites", "a read-only bot uses the keys it was given"). A deleted key's name stayed with its profiles, so another key under
  that name went to them → deleting takes it from everyone (same file). What a read-only bot gets from every tool group is
  pinned in `test/bots/access.test.ts` ("with every tool group on").
- Found in the same review: a card for a change to nHermes offered "for the rest of this chat", keyed on the tool, so a yes to
  a new description let the same profile set its own mode to YOLO without asking → each change is answered by itself
  (`test/core/policy.test.ts`, "changes to nHermes ask in every mode").
- Found in the same review: "for the rest of this chat" also covered profiles the work was handed to, and what one of them was
  allowed covered the profile that handed it over; a scheduled task kept it for every later run, a rewritten prompt included →
  it belongs to the profile that asked and ends with a run (`test/core/delegate.test.ts`, "what the owner allows a profile";
  `test/core/scheduler.test.ts`, "what the owner allows for the rest of a run").
- Found in the same review: a task was the one way to hand work over without the strictest-mode rule. An Ask profile could
  make one for a YOLO profile, a private one included, and rewrite the prompt of a task the owner had put in YOLO → such a task
  is held to the mode of the chat it came from and private profiles are refused (`test/core/scheduler.test.ts`, "a task a
  profile hands over"). Its card cut a long prompt before naming the profile → short arguments come first.
- Found in the same review: a notification's Approve Once also allowed a request for a key, which holds for good → such a card's
  notification has no buttons (`test/notify/apns.test.ts`, "a card that gives more than one call"). An answer a card did not
  offer ran the call once → it is refused (`test/core/policy.test.ts`, "an answer a card did not offer").
- Found during local Projects review. A chat could become private or a file could be removed while
  a search was waiting for a transcript. The search rechecks shared chats and reloads the project
  items before returning results. Covered by the pending search test in `test/api/project-context.test.ts`.
- Found in review before release: `schedule_update` passed every argument to the scheduler, and the tool's schema
  does not refuse extra ones, so a profile could add `approvals: "allow"` (now `mode: "yolo"`) and loosen its own
  scheduled task → it passes only the fields it names (`test/core/scheduler.test.ts`, "a profile cannot give its own
  task a mode").
- Found in design before release: the live viewer of a space is a page served from inside the space, and served
  from the gateway's own origin a tampered space could script the panel → every view response is sandboxed to an
  opaque origin and carries no cookies or token to the space (`test/spaces/viewer.test.ts`; checked live in WebKit
  and Chromium, `docs/SPACES.md`).
- Found in review before release: `space_copy` could send a sensitive file (an SSH key, `/etc`) into a space without
  asking, and a space's shell is not reviewed → sending one into a space asks (`test/tools/spaces.test.ts`).
- A denied package install was retried by delegating to the trusted `ops` profile → delegation now never
  raises privileges (`test/core/delegate.test.ts`).
- Untrusted profiles could `sudo apt-get install` without asking → installs and `sudo` now ask.
- A remembered "always" answer for one pattern could cover another pattern in the same command → every
  matching pattern must be allowed on its own (`test/core/policy.test.ts`).

- Profiles' shells inherited the gateway's environment, including provider keys and the gateway token →
  shells now get a scrubbed environment and known secret values are redacted from tool output, transcript
  rows and events (`test/core/web.test.ts`). Redaction of streamed text works per delta, so a secret split
  across two deltas would not be caught there (the stored transcript row is still redacted).
- The `skill` tool listed and read any file in a skill's folder, including a CLI skill's `config.toml`
  with the program's own tokens, a symlink pointing outside the folder, and its binary as text → it now
  neither lists nor reads hidden files, files named like keys or settings (`config.*`, `secrets.*`,
  `*.env`, private keys; `*.example*` stays readable), binaries, files over 256 KB, or anything that
  resolves outside the folder (`test/core/skills-memory.test.ts`).

Found in a security audit (2026-10-20), fixed with regression tests:

- A profile's `http_request`, `web_fetch` and browser tools could use the gateway's own passwordless panel
  from the machine itself (read the token, answer their own approvals) → the gateway's `/panel` is
  refused to them, also after a redirect (`test/core/web.test.ts`, `test/computer/browser.test.ts`).
  The browser tools also refuse `file://` URLs inside the gateway's own folders.
- `http_request` carried a key in a custom header across a redirect to another host → secret headers are
  dropped on a cross-origin hop, and a 307/308 with a key in its body or URL is not followed
  (`test/core/web.test.ts`).
- A backup without `--secrets` blanked pair secrets to `''`, and the encrypted port accepted the key of an
  empty secret, which anyone can compute → blank and short secrets never open the encrypted port
  (`test/federation/psk.test.ts`). Such backups also leave out previous secrets, queued introductions and the
  panel cookie key. Every backup is written owner-only (`test/core/backup.test.ts`).
- Members talk only over TLS-PSK. The member-secret header login and `/federation/*` on the main port are
  gone, so no pair secret or key travels in clear and the upgrade probe can no longer be blocked. Done after
  checking that every live pair was encrypted and rotated (`test/federation/network.test.ts`,
  `psk.test.ts`).
- A connection made with the replaced pair key during its grace period could rotate the pair to a key of
  its choosing → that key keeps links alive but cannot change the pair, and it is cleared after the grace
  (`test/federation/psk.test.ts`).
- A removed member's open WebSocket kept working → member sockets close when the member is forgotten or
  their key stops being accepted (`test/federation/network.test.ts`).
- Chat titles and previews made from a prompt that held a key were listed unredacted → redacted in the
  chat lists of both APIs (`test/api/chat.test.ts`).
- Live events (reasoning, errors, tool results, approval cards, resume snapshots), approval audit rows and
  forwarded notifications were not redacted. JSON-escaped forms of a key were missed, and keys from the
  service environment were never registered → all are redacted now (`test/hermes/protocol.test.ts`,
  `test/core/secrets.test.ts`, `test/federation/notify.test.ts`).
- Smaller hardening:
  - A `peer:` token travels in a header, not the URL.
  - The TLS-PSK handshake has a 10 s timeout.
  - Repeated wrong panel passwords make that address wait.
  - The panel cookie is `Secure` behind an HTTPS proxy.
  - The Host header is parsed strictly.
  - Short keys show no characters on Vory's env screen.
  - Updates are refused from `http://`/`git://` remotes.
  - `secrets.env` is created `0600`.
  - Approval cards from another machine start with "from \<machine\>:".

## Provider logins

Signing in to model providers from the panel (Logins tab) or `nhermes auth`, on this machine or a
member, through Pi's own login flows (`docs/LOGINS.md`):

- Automated:
  - Login sessions are tested with fake `Models` flows: device code, `secret` and `manual_code` prompts,
    failure, cancel, timeout, the 409/429 limits, redaction of answers and Pi errors, logout, and the
    `/admin/logins` API (`test/core/logins.test.ts`).
  - Remote sign-ins between two in-process gateways: TLS-PSK only, their own switch (off by default),
    refused on a replaced key, a member going offline mid-login. No credential or answer reaches the
    calling machine's responses or logs (`test/federation/logins.test.ts`).
  - OAuth refresh failures are recorded per provider, with one notification per episode (not repeated
    after a restart). Profiles are marked in the panel state, and the mark clears on a working call or a new
    sign-in. A working call after a restart ends the episode, so the next expiry is told again, and a failed
    sign-in attempt marks nothing (`test/core/signin-failure.test.ts`).
  - Sign-ins on the client API, with fake providers: list, start, answer, cancel and sign out, their error
    codes, `logins.changed`, the `signIn` mark on profiles and its `kind` (a sign-in, or only a key), and a member's
    machine through its switch and offline.
    A member can call none of it and sees no mark (`test/api/logins.test.ts`). The key each provider names
    (`keyEnv`): Pi's own providers, `models.json` references, a catalog's, and none for a key written out or from
    a command, which is not run (`test/models/key-env.test.ts`, real Pi model runtime; a member's through the API
    test). A key set, replaced or removed (here, in `models.json`'s terms, or by a member) shows in `logins.list`
    and profiles' `signIn` as soon as the call answers, with `logins.changed` and `profiles.changed`, also when another
    availability pass overtakes it; a catalog provider is announced when its list arrives
    (`test/api/key-signin.test.ts`, real Pi model runtime). Keys names the providers a built-in key belongs to,
    lists a set one and one a profile waits for, and no others (same test). A profile on a catalog provider asks for its
    key before one is set and again once it is removed; it says nothing while the list is on its way, and
    "provider not available" when the list fails or nothing knows the provider, with `logins.changed` and
    `profiles.changed` as it changes (same test). `logins.list` has that provider, as needing its key, while the key
    is unset and a local profile is on it, and not otherwise (same test). A key replaced or removed while its list is
    fetched: what the old key brings, a list or a failure, is dropped and the new key is tried at once (same test,
    a stand-in list). The "needs signing in" push to a
    fake Apple service, and a forwarded one naming the member as the machine (`test/notify/apns.test.ts`,
    `test/federation/notify.test.ts`).
- In panel-dev: the Logins tab, with fake providers on this machine and on a member, walked headless in
  light and dark. That covered device code to done, the paste step, cancel, sign out, resume after
  reload, and the switch-off message.
- Live (2026-10-21): two members were each signed in to xAI from a third machine's Logins tab, approving
  the device codes on a phone. Each machine saved its own login (their stored credentials differ), and the
  members logged the sign-in as started by the third machine.
- Live (2026-12-17): "Sign in with ChatGPT" on the hermes VM, driven from the iPhone app, finished through the
  paste step. It failed twice with "Paste the full callback URL from the browser": Safari copies
  `127.0.0.1:1455/auth/callback?…` without `http://`, and it worked once that was typed by hand. Since then the
  gateway adds the scheme to such an address before Pi reads it, and keeps it redacted; a callback without the
  issued `client_id` fails with a message that says what to do (`test/core/logins.test.ts`; automated only).
- Not yet verified:
  - the paste step without typing `http://`, from the app
  - `nhermes auth` in a terminal
  - a real expired token
  - the "needs signing in" push on a real device

## Attachments from Vory

Pictures, PDFs and other files sent from Vory's composer (`src/core/attachments.ts`, `docs/COMPATIBILITY.md`):

- Automated (2026-10-21):
  - Uploads checked by their bytes, saved to `uploads/` without overwriting, names cleaned, size limits,
    pictures shrunk by Pi's Photon processor (`test/core/attachments.test.ts`, `test/core/images.test.ts`).
  - Over the wire: a message of only a picture, pictures queued behind a running turn, a CSV inlined and a zip
    noted, PDF pages through an injected renderer, `path` params refused, reopened chats showing Vory's marks,
    the "Picture" title, titles and previews without PDF lines or `@file:uploads/…` references
    (`test/hermes/attachments.test.ts`).
  - `GET /api/media` by Vory's guessed path, confined to the workspaces (`test/hermes/manage.test.ts`).
  - A member chat: the picture is staged on the member and reaches its model, alpha loads it back through the
    member; a member cannot upload into chats it did not start (`test/federation/proxy.test.ts`,
    `network.test.ts`).
  - pdftoppm itself was checked by hand on a Mac (two pages rendered); the suite does not need poppler.
- Not yet verified live: a photo, screenshot, PDF and CSV from the Vory app to a gateway on a vision model and
  a text-only one, and the thumbnails after reopening the chat.

## Cards

Live (2026-10-24), on a real gateway with Grok 4.7 and a real MacBridge, ten prompts: the profile showed the tool's own
card for weather, reminders, places, a fetched page and scheduled tasks; built a list (packing, a recipe after asking
its questions), facts (disk space), a chart (the week's highs and lows from the weather result) and an html diagram
(SVG using the theme variables); and kept its replies to what the cards don't say. Found and fixed: a Page card was
taken to show the page's contents (the line now says what it shows), and an empty listing was shown as an empty
card (now it has no card). Seen: an html diagram took Grok about six minutes to write at high thinking.

Automated (`test/tools/cards.test.ts`, 2026-10-23), with a fake MCP server and the faux model: the handle line
only on a kept, non-error structured result of a tool the app draws (2026-10-24) and after the 20 KB cut; `show` resolving a handle from the
transcript, narrowing with `only`, plain errors for an unknown handle, a result without card data, `only`
matching nothing and a handle two results share; the card as the same turn item live (`item.started` and
`item.finished`, no tool step for `show`) and in history; captions in a run's text, an answer's text and the
transcript rows; `show` offered to profiles whose `tools:` list does not name it. `scripts/api-fixtures.ts`
writes `events-card.jsonl` and `turns-card.json`. In the nHermes app (Mac and iPhone), 2026-10-23, against two
throwaway gateways with the faux model and a fake MacBridge: cards under the reply, `only`, a bad handle, captions in
the chat preview. Not verified: with a real MacBridge server and a real model.

A card no longer ends the run (2026-12-27), automated with the faux model: after `show` the model is always asked again,
so it can go on working, show another card and write its reply below; one with nothing to add ends the turn. What the owner
is told in words (notifications, a scheduled task's result, a bot's look, a member's chat) is everything said and shown
after the turn's last step (`src/core/answer.ts`), so a reply written before a card is not lost when nothing follows it.

Cards between profiles (2026-12-24), automated with the faux model: a profile that handed over a task reads what the
other profile's cards say, not only their captions, from a local profile (also a card shown before its last message,
`test/tools/cards.test.ts`) and from a peer gateway's (`test/remote/peer.test.ts`); each card kind as text, unknown
or malformed cards from another machine, and the cut at 20,000 characters (`test/core/card-text.test.ts`). Found live:
a member's findings were in a list card, the caller got its title alone and had the work done a second time. Not
verified live since the fix.

Stop and other machines (2026-12-24), automated with two linked gateways (`test/federation/network.test.ts`): Stop
ends the member's work both when the caller handed it over in the background and when it waits for the answer (before
this, the waiting kind went on working there); a restart of the calling gateway does not stop it, and its answer still
arrives. A stop is tried again when the other machine is unreachable at first (`test/remote/peer.test.ts`). A caller that
comes back to a task it had handed over gets the whole answer, also when that ends while it reconnects (it could get the half
written by then), and hears of one that failed or was stopped meanwhile (it waited on) (2026-12-31, same file).
What the other profile was asking when its caller went away (a question or an approval) is asked again through the caller once it is
back; before, the task the caller sends again was taken as the answer to a question, and a waiting approval was never shown there
(2026-12-31, same file).
`sessions.stopTask` ends one handed-over task, waited for or in the background, here (`test/core/delegate.test.ts`) or on
a member (`test/federation/network.test.ts`), while the caller's run and its other tasks go on.

Phase 2 (2026-10-24), automated with the faux model and a fake MCP server, against the branch's code: the handle line
naming the card (`test/tools/cards.test.ts`: dedicated card by tool name, the generic List and Facts shape rule with
its edges, no handle on an error or a shape with no card, 256 KB); the scheduler tools' structured Job and Run shapes
equal to `GET /jobs` and `GET /jobs/:id/runs` (`test/tools/schedule-cards.test.ts`); `web_fetch`'s page details from
HTML fixtures with and without Open Graph tags (`test/core/page-meta.test.ts`, `test/core/web.test.ts`); `show {card}`
for `list`, `facts`, `links`, `chart` and `html`, with the caps, cut text, wrong shapes, non-http addresses, exactly one
of `from` and `card`, the refusal of a built card that repeats a result's items, and the run ending with the card
(`test/tools/cards.test.ts`); chart validation and the html sanitizer, each dropped tag, attribute and address, the 64 KB
cap, and inline `<style>` and `<svg>` surviving (`test/core/html-card.test.ts`). `scripts/api-fixtures.ts` also writes a
`list`, a `schedule_list` result, a `chart` and an `html` card into `turns-card.json`. Not verified: with a real
model (does it pick the right card and stop repeating it), and drawn in the app (the app's cards for these kinds are
not built yet).

Built weather cards, automated (2026-10-28), with the faux model: `show {card: {kind: "weather"}}` kept as a card item
with no source (`test/tools/cards.test.ts`); the checks, rounding and clamping, high and low in order, local times
turned RFC 3339 with the place's offset in summer, winter and on a daylight-saving day, and plain refusals
(`test/core/weather-card.test.ts`). `scripts/api-fixtures.ts` adds a `weather` card to `turns-card.json`, which the app
decodes and draws with the same Weather card as MacBridge's. Not verified: a real model building one from a weather
site or API.

Picture cards, automated (`test/tools/picture-cards.test.ts`, 2026-10-25), with the faux model and a fake MCP server:
the handle line on a result that holds a picture (a tool's and an MCP server's); `show {from}` keeping the exact bytes
as a chat attachment that `attachments.content` serves, refusing `only`, and a plain error when the picture is gone
from the chat; `show {card: {kind: "image", path}}` from a file in the profile's workspace; a non-picture, a missing file
and a file over 25 MB refused; the kept picture can't be withdrawn. Not verified: drawn in the app, with a real
screenshot tool, or from an SSH-host profile.

## Spaces

Spaces, automated (`test/spaces/spaces.test.ts`, `test/tools/spaces.test.ts`, 2026-10-25), with the faux model, a fake
`cua` and the real local pi-env daemon: the core (limits, ownership, idle deletion, the sweep, which deletes only this
gateway's `nhermes-<tag>-` names); the tools: `space_open`, `space_shell` (runs through the space's own daemon, exit
code and stderr shown), `space_list`, `space_close`, `space_copy` both ways (folders made, a folder and a file over 100 MB
refused); limits and foreign ids as plain tool errors; desktop tools running on display `:1` (stub
xdotool, import); a space screenshot offering the picture card line; no desktop tool reaching a desktop outside a
space (the Desktop group was removed 2026-12-30; a config or a bot that still has it goes on without it, `test/core/settings.test.ts`, `test/bots/access.test.ts`); `space_open` from work a network member's profile started asks or runs under the mode the work was sent with (the earlier refusal went with `docs/PERMISSIONS.md` P3); a space
in use is not deleted as idle; the approval policy (space tools run in smart mode, ask in manual; `space_copy` to or from
sensitive files asks). Not verified: on a real Cua space (the desktop tools there were run by hand in the spike, not
through these tools), with a real model, the owner shown a space screenshot in the app.

Panel and doctor:

- Automated: the panel's Status tab lists running spaces (profile, open for, last used) and deletes one without the
  profile's name, and a space already gone is a 404 (`test/panel/spaces.test.ts`, against an in-memory cua). The doctor's
  Spaces section reads `cua --version`, the container line of `cua runtime doctor` (gVisor, runc only, failing, or
  unreadable) and `systemctl is-active nhermes-spaces-firewall`, is silent without cua or a profile with the spaces tools,
  and says the firewall cannot be checked without systemd (`test/spaces/check.test.ts`, with fake commands).
- Seen in `scripts/panel-dev.ts` (fake cua, one space open), light and dark, and the in-page delete question
  (2026-10-25).
- Live (2026-10-26): on the gateway VM after updating, the doctor reports cua 0.9.0, containers under gVisor and
  the firewall unit active. Not verified: the panel section on a gateway with a real space.

Live viewer (`docs/SPACES.md` "Live viewer"):

- Automated (`test/spaces/viewer.test.ts`, `test/tools/spaces.test.ts`, `test/panel/spaces.test.ts`, 2026-10-27),
  against an in-memory cua and a fake viewer (HTTP and WebSocket on loopback): `sessions.viewSpace` asks cua for a
  watch-only or a control view, only for the chat's profile's own open space (another profile's, an unknown one and no
  token refused); the view's page, gRPC calls and media socket reach the space with the sandbox and CORS headers,
  without cookies, the token or forwarding headers, and the space's own cookies and CORS headers are dropped;
  process, file, screenshot, `/mcp`, `/files`, `/health`, `/tunnel`, unknown keys and expired views are 404s that
  never reach the space; a watched space is not deleted as idle and its idle clock restarts when the viewer leaves;
  closing the space closes its views; the app on one gateway watches a member's profile's space through it (page,
  calls and media socket over TLS-PSK), and a view the member made for another member is refused. `space_view`
  makes a `space` card holding only the space's id and the run carries on. The panel opens a view of a running
  space and reports whether it is watched. While a control view's socket is open the space counts as held by the
  owner (a watch-only view does not), and closing it hands it back; while held, the profile's clicks, typing, launches,
  screenshots and browser in that space are refused with a message saying the owner has control (nothing reaches the desktop),
  `space_shell` and `space_list` say so, and after release its click works again. `sessions.spaces` lists the
  chat's profile's open spaces (id, opened, view counts; no sandbox name), and every followed chat with that profile, and
  no other profile's, gets `spaces.changed` with the whole list when a space opens or closes and when a view opens or
  closes; a member's profile's list and event reach the app on the other gateway. `sessions.closeSpace` closes one of the
  chat's profile's spaces (another profile's chat, no token and an already closed space refused), the followed chat hears
  it, the profile using it afterwards is told the owner closed it, and the app on one gateway closes a member's profile's
  space through it.
- Live (2026-10-27), in the Mac app against the gateway VM: a space watched in the app's viewer. Through the
  gateway's plain-HTTP LAN address the viewer fell back to PNG frames (not a secure page); through HTTPS, as the owner reported, it did not.
- Live (2026-10-27), on the gateway VM with Cua 0.9.0: the checks in `docs/SPACES.md` (a space refuses calls
  without its token; viewer tickets are scoped; the viewer works under a path prefix, sandboxed, in WebKit and
  Chromium; control clicks reach the desktop and watch-only clicks do not), then this gateway's code on a Mac with
  `cua` run on the VM over SSH: a real space watched and controlled through `/spaces/view/…` in WebKit and
  Chromium, counted while watched, a 404 after it closed. Not verified: a profile using `space_view` with a real
  model, the member path against a real member, the nHermes app (not built yet).

Browser in a space (`docs/SPACES.md` "Browser", 2026-12-30):

- Automated (`test/spaces/browser.test.ts`), a real headless Chromium behind the fake cua and a local pi-env daemon, over its pipes: a login
  filled in for a space reaches the site exactly, names the space and the warning in its request, is removed from the page's text and
  the space's shell output, and is forgotten when the space closes; files given to a page through a site's own button, a field and a field
  in a frame; downloads by a link and by address kept in `~/Downloads`; a closed browser opened again. A value for a space refused elsewhere and
  the other way round (`test/tools/secrets.test.ts`); no browser on the gateway for a profile with only Spaces, the window list without
  a focused window (`test/tools/spaces.test.ts`); the setup of a new space (`test/spaces/spaces.test.ts`).
- Live, on a real gVisor space on the gateway VM (Cua 0.9.0, Chromium 156), this code on another machine with `cua` run over SSH and
  the faux model: all of the above through the tools except reopening a closed browser, plus a public site, Japanese text drawn, fields covered in the screenshot, no
  tips over the page, the page in the accessibility tree of a Chromium started with `desktop_launch`, and no debugging port. Not verified: with a
  real model, on a site with a real login, the owner's own control view during it, or in the app.

## Updating every machine

Automated (`test/federation/update-all.test.ts`, 2026-12-30), with throwaway gateways in one network, each running from its own git checkout and really closed and
opened again as its restart: the order, the machine it was started from last and going on after its own restart; a backup each, readable by the owner only, the last three kept;
nothing new; machines that are off or have a space open passed over and updated later; the switch off and an older version skipped; packages that
cannot be installed undone, the rest left alone and the owner notified; a machine that comes back without its link to another one; a lost answer not
updating twice; refused without the switch, for a made-up run and on the main port; cancelling. By hand on the same: `nhermes update --all` through a machine that was off, and a failure; the
panel's card, light and dark. Not verified: on live gateways, under systemd or launchd, or in the app, which has no button for it yet.

## Questions

Automated (`test/tools/ask.test.ts`, 2026-10-23), with the faux model through the client API: a question waiting
on the approvals path (both sockets hear it, `GET /approvals` and the subscribe snapshot list it, no tool step is
announced for the `ask` call); wrong `values` refused with the question still waiting; values answering it, the
first answer winning, the profile's next call reading the answers and the turn ending complete with the `question`
card item live and in history; dismissed, timed out (`questionTimeoutS`), withdrawn by a stop; a typed reply
taken as the answer and not queued as a new turn; malformed questions refused as failed `ask` steps; a scheduled
run's question ending at the task's next occurrence; a question asked again after a restart; a member's profile's
question asked on the gateway the app is connected to and answered back; the push notification (`question`,
`NH_QUESTION`, time-sensitive) and its settled replacement; `questionTimeoutS` in the gateway settings.
`scripts/api-fixtures.ts` writes a question asked and answered (`events-question.jsonl`, `turns-question.json`,
`approvals-question.json`) and a typed reply's answer (`submit-answered.json`). Not verified: with a real model.

## Secret requests

Automated (`test/tools/secrets.test.ts`, 2026-12-30, faux model, a local site): a login filled in through the client API reaches the site, encoded
for a JSON and a form body, and is then searched for in every file the gateway wrote, Durable's entries, the turns, the events, the log,
the audit and what the model was told; another site, the address of a request and another chat are refused; wrong answers are refused without quoting
them; a short code is removed where it stands by itself; a command runs once with its values in an Ask profile with one card, its output has them removed and the
next command's environment lacks them; the always-ask list warns on the card and the gateway's own files are refused without one; declined,
set aside by a message, withdrawn by a stop, asked again after a restart, and a command cut off by a restart not run twice; a member's
profile's request filled in on the other gateway; a command on a profile's host, through a local pi-env daemon (`test/remote/hosts.test.ts`). In a real headless Chromium (`test/computer/browser.test.ts`): a password is typed on its own site, refused in
another site's frame inside that page and on another site, removed from the page's snapshot (which shows a password field's value), and covered in a
screenshot. From the app's build (2026-12-30): a relayed request names the waiting step, the result says as data what became of it, and a command
or site with a known secret in it is refused, asked here or by another machine, or learned while it waits. `scripts/api-fixtures.ts` records both kinds. Not verified: with a real model, on a real SSH host, or, for a login in a space, in the app.

## MCP servers

MCP servers as tool groups (`src/mcp/`, `docs/MCP.md`):

- Automated (2026-10-21), against a controllable Streamable HTTP MCP server (`test/mcp/server.ts`):
  - pi-mcp's error shapes for refused, dropped, timed-out, expired-session and failed requests, no resent
    POST, Durable swapping a re-installed extension's tools (`test/upstream/mcp-contract.test.ts`).
  - Connections (`test/mcp/connection.test.ts`): discovery and the snapshot kept across a restart, down at
    startup and used once back (the call's quick reconnect), noticed by the health check and logged once,
    backoff recovery, a server that never answers not holding up another, missing and refused keys,
    `tools/list_changed` and the change log, a server without `listChanged` relisted by its health check
    (2026-10-23), a changed URL, a 400 handshake (newer protocol) and the gateway's
    own URL refused, and call outcomes (expired session resent once; dropped, failed, rejected, timed-out and
    interrupted calls sent exactly once).
  - Config and Settings edits (`test/mcp/config.test.ts`), outcome classification (`test/mcp/outcome.test.ts`).
  - Tools in chats with the faux model (`test/mcp/tools.test.ts`): the `mcp:<server>` group and the prompt
    line, approvals for tools that are not read-only (and the policy by mode, trusted profiles, glob rules), an
    offline server's tools staying declared with a "not sent" answer while other tools run, a dropped write
    reported as "may have run" and never resent, a changed tool list reaching chats, include/exclude and a
    disabled server, deferred tools found with `tool_search`, a key echoed by the server redacted, a
    restart mid-call (a write is interrupted, a read-only call runs again), and a hung call holding up only
    its own chat.
  - Long results (2026-12-18): structure-aware cutting (`test/mcp/result-limit.test.ts`): JSON keeps whole
    entries and its other keys, shortens long values but no URL, and keeps an entry matching the call's words;
    text keeps whole sections with marked gaps and its closing line; left-out links listed once and compared
    whole; UTF-8 cut only between characters (CJK, emoji, surrogate pairs); the limit holding for every shape
    at 4, 64 and 256 KB. In chats (`test/mcp/tools.test.ts`): the 64 KB default and its note, a server
    allowed 256 KB getting a 181 KB result whole (past Durable's own 50 KB bound), a cut result keeping its
    card data whole with the handle line after the cut, and a key redacted before the cut so no fragment
    remains. `maxResultKB` parsing, Settings edits, the panel route and the client API
    (`test/mcp/config.test.ts`, `test/mcp/manage.test.ts`, `test/api/profiles.test.ts`).
  - Management (`test/mcp/manage.test.ts`): the panel's and the admin API's add, view, edit, test and remove,
    404 for an unknown server, a credential header refused unless it references a key, a hand-written one
    hidden, key values never returned, and the doctor's lines.
  - Vory's MCP Servers routes (`test/mcp/vory.test.ts`): the list per profile in Vory's shape, the toggle as
    that profile's access, Test while up and down, Remove, 404s, and MCP groups on the Tools page.
  - Network (`test/federation/mcp.test.ts`): a member's MCP tools used by delegating to its profile (the call
    goes out from that machine with its key; a read-only call runs, a write's approval is answered in the
    caller's chat), and a member's servers managed from another panel and from Vory only once that machine
    allows profile edits, with no key value sent.
- Panel (panel-dev, 2026-10-21): the MCP tab in dark and light and at phone width, with servers online,
  offline and missing a key; the tool list, an edit saved, a credential header refused; a member's servers
  under "Other machines", and a member that does not allow edits shown as such. `nhermes mcp` list,
  show, add, test, disable and rm run against the same gateways.
- Not yet verified live against a real MCP server, nor on Vory's MCP Servers screen in the app.

## MCP servers with a certificate that is not trusted

- Automated against a fake server with a self-signed certificate (`test/mcp/certificate.test.ts`): refused in words with
  nothing sent, connected to once `acceptAnyCertificate` is on, refused again once it is off, and every other host
  still checked. The setting through the panel's API and the CLI options are in `test/mcp/manage.test.ts` and `test/cli/mcp.test.ts`.
- Seen in the app (Mac, iPhone) and the panel against a test gateway.

## MCP servers that sign in with OAuth

Plan `docs/MCP-OAUTH.md` (O0 to O6 done; a renewal against a real server is still to be seen):

- Automated, against a fake OAuth MCP server (`test/mcp/oauth-server.ts`: discovery, registration, PKCE,
  rotating refresh tokens, revocation, a 401 or a silent refusal):
  - Tokens sent, renewed before expiry and after a 401, a rotation saved and one renewal shared by calls at the
    same time, a refused renewal moving the server to `needs_sign_in` with its tools kept, tokens dropped on a
    URL change or `auth` turned off, and no token or client secret in logs, views or the redactor
    (`test/mcp/oauth.test.ts`).
  - Sign-in sessions (`test/mcp/sign-in.test.ts`): the loopback callback, a pasted address (also without
    `http://`; wrong ones refused with the prompt kept), cancel and timeout closing the callback server, renewal
    instead of a new sign-in, `offline_access` when no scope is advertised, sign out with revocation, and a lost
    sign-in told once per episode.
  - The client API (`test/api/mcp-sign-in.test.ts`), end to end over HTTP and the socket: start, a second start
    answered `conflict` with the open id, a wrong paste refused, a pasted address finishing the sign-in and the
    server coming online with its tools, cancel, sign out with revocation, `mcp.changed`, the feature, and no token
    or code in any answer or log line. A member's server signed in over the member link (TLS-PSK) with its manage
    switch on, beta logging the caller's name and no token crossing either way; every sign-in route refused with
    the switch off and nothing started.
  - The CLI's OAuth options as settings, an edit keeping what it is not given, bad combinations refused, and
    `sign-in` showing the link, answering a pasted line while polling and failing on a failed session
    (`test/cli/mcp.test.ts`).
- Contract fixtures for the app: `scripts/api-fixtures.ts` records an OAuth server signed in and one that needs a
  sign-in, a sign-in session (start, link and prompt, done, conflict), `mcp.changed` and sign out.
- The panel's MCP tab (2026-12-19, in a browser against the fake): the callback and pasted-address paths, a wrong
  paste, Sign Out and Sign In Again, the editor's OAuth fields. The app's screens on Mac and iPhone are in its own record.
- Live (2026-12-19): a real pay-per-call OAuth MCP server, added from the iPhone app to a deployed gateway with no client
  id or scope configured. It registered itself (dynamic registration), the sign-in finished by a pasted address, and the
  server went online with its tools. The resource advertises no scopes, so the gateway asked for `offline_access`: the
  server granted it and issued a refresh token, and the token file is mode 0600. This server answers unsigned calls
  with a "payment required" result and never a 401, as planned for.
- Not yet verified: a renewal after a real server's token expires (about 30 days for that server; renewals are tested
  against the fake), the panel's member-machine sign-in, and Safari for the panel.

## Models

All profiles default to `neuralwatt/deepseek-v4.1-flash`. The VM and the Mac agent each have their own
`models.json` listing Neuralwatt's full library (27 models), generated with `scripts/neuralwatt-models.ts`;
the key is read from `NEURALWATT_API_KEY` in `secrets.env`. Sessions follow their profile's model unless a
chat picked its own in Vory. Neuralwatt is now a catalog provider (`src/models/neuralwatt.ts`): the key
alone brings its live list. Those `models.json` files still win while they define `neuralwatt`; remove
that entry (or the file, and `pi.modelsPath` with it) to switch a machine to the automatic list.

### Model calls that stall or fail

A provider now has 2 minutes to start answering a model call (`MODEL_START_TIMEOUT_MS` in `src/engine/engine.ts`);
before, the OpenAI and Anthropic SDKs waited 10 minutes and retried that wait twice before Durable's own retry
could start. The limit does not cover an answer that stalls after it began: Pi's OpenAI Responses path has no
limit there (also true of Pi 1.2.0), so such a stall still waits until the provider ends it. The gateway log now
records each failed model call (`model call failed`, with model, how long it ran and the error), each retry Durable
schedules (`model call will be retried`) and a run that ends without completing (`run did not complete`).
Automated with faux models in `test/core/model-failures.test.ts`: a stream that ends before its terminal event is
retried about 2 s later on Pi 1.10.0 and every call carries the timeout. Live: not yet deployed.

## Fast mode

Automated (`test/models/fast.test.ts`, `test/api/chat.test.ts`, `test/api/members.test.ts`, `test/api/profiles.test.ts`), with Pi's
own Anthropic and OpenAI clients against a local server; the list of models is generated from models.dev (`scripts/fast-models.ts`): the request asks for fast, an answer's cost has the surcharge
once, a refused fast request is answered at normal speed in the same turn and fast then rests, a model without it is never asked,
a chat's choice beats its profile's (also for a member's profile), and scheduled tasks, bots and the work they hand on stay
at normal speed until turned on in their own chat. ChatGPT sign-in is tested with a stand-in for its client.

Live (2026-12-28, `openai/gpt-6.2-sol` over a ChatGPT sign-in, a deployed gateway): the same 850-token answer asked for twice at
each speed at the same time took 18.3 and 18.0 s at normal speed, 13.0 and 12.7 s fast (47 and 66 tokens a second). Found then:
over a ChatGPT sign-in OpenAI reports `default` for a request it ran fast, so the surcharge is counted from the request. It takes
`service_tier: "priority"` only (`fast` is refused with a 400).

Not verified live: OpenAI with a key, and Anthropic.

## The longest reply asked of OpenRouter

Automated (2026-12-28, `test/models/reply-limit.test.ts`), with Pi's own OpenRouter client against a local server that turns down what
the credit does not cover: a model that can write 943,718 tokens is asked for 65,536 and answers, in a chat and in a request beside
one; a shorter limit of the model's or the request's stands, and other providers are asked for all the model can write. Found on a
deployed gateway, where such a model wanted $13.56 of credit for a greeting. Not verified live.

## Other machines' scheduled tasks

Automated (2026-12-27, `test/federation/jobs.test.ts`), two linked gateways: each lists the other's tasks with its own and
follows its changes, and answers only its own; an offline machine's tasks stay, not as running and with no time that has passed, and
clients are told it went away; making, editing, pausing, running and deleting from the other machine; the run's chat
opened there, with the card it was already waiting on, its answer and a message sent back; without the switch only the shared
profiles' tasks, read only, and the chat refused by the owning machine; a chat opened on one machine not reachable through it from a third.
In the nHermes app the same day, by hand on its test gateways (iPhone Duo and iPad simulators): the
joined list, a task made on the other machine appearing by itself, one made there from the form, a failed run's chat, and the
offline and not-allowed states. Not yet on the owner's gateways.

## Panel

- A tab that finishes loading after you moved to another one (a member slow to answer) no longer draws over
  it, and a polling tab left mid-refresh starts no timer. Verified 2026-10-26 in panel-dev with headless
  Chrome (Playwright): `/remote` held back 1.5 s, Profiles then Status clicked; before the fix Profiles drew over
  Status, after it Status stayed. Every tab still renders and the Status tab still refreshes while open.
  No automated test: the suite has no browser.

## Chat titles and notification previews

- Automated with faux providers in `test/core/chat-titles.test.ts` and `test/core/settings.test.ts`.
  A failed sign-in leaves one retry across a gateway restart. A later successful owner turn triggers it,
  including when the first title request finishes late. Failed turns and delegated reports leave it
  pending. Tests check redacted input, private error details staying out of logs, cancellation on title
  settings changes and keeping the first line if the retry also fails. No live provider was used.
- Title requests set no cap on the answer's length. The 128-token cap they had could be used up by a model that
  always reasons, which then gave no title.
- Automated with faux providers and temporary gateways. Tests cover opting in per machine, changing
  providers and returning to the chat model, concurrent messages, delayed topics, manual title protection,
  a disabled setting cancelling an in-flight request, failure handling, owner-only input, redaction
  and propagation of a member's late title to a client that already closed the chat.
- Fake APNs tests check compact headings, final replies after progress messages on local and relayed
  chats, questions, errors and quiet replacements, and bodies with their Markdown taken out after secrets
  are redacted and before the text is cut (`test/notify/plain.test.ts` has the forms). The power rule test confirms that a match still asks
  for approval while the banner keeps the command private.
- Local panel check in light and dark with throwaway gateways. Saved a separate model and switched back
  to the chat model, reloading after each save. No live provider or Apple delivery was used.

## Suggested replies

- Automated with faux providers in `test/core/reply-suggestions.test.ts`, `test/core/settings.test.ts`,
  `test/api/manage.test.ts` and `test/api/members.test.ts`. Tests cover what the suggestion model reads (the
  conversation's words, redacted, without tool output), long conversations, one request for a reply however many
  devices ask, no request while suggestions are off, a reply runs or one failed, a failed request asked again,
  settings changes, answers that are not something to send, and a member's profile using the member's setting.
- In a bot's ongoing chat the opening message is left out once it no longer fits with the latest ones (same test file). A
  live bot's chat had offered its owner's first hello again, days later. Not checked yet with a live model.
- Like titles, suggestions set no cap on the answer's length.
- Local panel check in light and dark with a throwaway gateway: the section shows, and a separate model saved without
  touching the chat titles.
- What titles and suggestions used is recorded and reported (`test/core/reply-suggestions.test.ts`): per job, in the totals, per
  day and by model, by profile, requests that failed or threw included, and kept when the chat is deleted.
- No live provider was used, so how good the suggestions of a given model are is not checked here.

## Projects in the native app

Automated with temporary gateways and faux models. `test/api/projects.test.ts` covers catalogue
changes, limits, item ownership, redaction and member access. `test/api/project-context.test.ts`
checks actual model context and tool results across profiles and member gateways, pages through older
messages, and verifies private chats, project-only memory, reassignment and revocation. A search
in flight drops a newly private chat and a document removed during the read. The migration tests
cover upgrading existing sessions. No live model or deployed gateway was used for these checks.

## Quick chats

Automated with temporary gateways and faux models (2026-12-18). `test/api/quick-chats.test.ts`: an ephemeral chat
is reachable by id and missing from `sessions.list` (search, kinds, `source`), the panel's and usage's listing,
other chats' recap, `chat_search` and `chat_read`; another owner socket never gets its `session.updated`; its profile
is offered no memory-writing tools; projects and turning a kept chat ephemeral are refused and `context` cannot
change; Keep lists it, names it from its first message, adds the memory tools and puts it in later recaps. The
`source` filter spans profiles. The idle sweep deletes an ephemeral chat idle for 24 hours and nothing else
(`expireEphemeral` with a given time). A quick chat with a member's profile keeps both options on the member, which
gives its profile no memory tools or pinned memory; Keep and the sweep's delete reach it. `test/core/quick-chats.test.ts`:
memory off leaves out pinned memories, recap and all seven memory tools (Durable refuses one called anyway), and
work a quick chat delegates is not kept, has memory off too, and is kept with it. The migration test covers
existing chats. No live model or deployed gateway was used.

## Keys for profiles

Automated with temporary gateways and faux models (2026-12-19). `test/api/profile-keys.test.ts`: a key is given to
profiles from Keys (`keys.setProfiles`) and from a profile's settings (`profiles.update` `secrets`), listed on the key (`profileIds`)
and offered in the profile's editor (`choices.keys`), and written to `config.yaml`; the gateway token, a catalog
provider's key and a `models.json` provider's key are refused everywhere, while a list that already names one keeps
it. A profile naming a key from Keys it lacks gets the owner's card even in YOLO (`allowLabel`, `once` and `deny`):
denied, nothing is sent; allowed, the key is in the profile's list and the next request asks nothing. nHermes's own keys
and names not in Keys get no card. Work another machine started gets no card, and no key, until this machine
lets other machines manage it. `test/panel/panel.test.ts` covers the panel's route and refusal, and
`test/api/profiles.test.ts` that a member's profile settings carry no key names. No live model or deployed gateway was used.

## Commentary and answers

Automated with faux models (2026-12-26). `test/api/chat.test.ts`: a reply part whose text block carries Pi's signature
with phase `commentary` or `final_answer` (as an OpenAI model's does) is a `text` item with `phase` `commentary` or
`answer` in `item.finished` and in history, and an unlabelled part has no `phase`. `scripts/api-fixtures.ts` records
that turn for the app's contract tests (`turns.json`, `events.jsonl`). Not yet checked against a live OpenAI reply.

## Pi 1.12.0

The six Pi packages moved from 1.10.0 to 1.12.0 together (2026-12-26), with `npm run update-pi`. The code needed no change:
a conversation's `abort()` now answers what it withdrew, which we do not read, and the other breaking changes (a remote
terminal's `foreground()`, Chord's app kit) are in parts not used here. The store's format is the same. Automated: the contract tests and the full suite, browser tests included.
Live: the gateway on the hermes VM moved to 1.12.0 from the app (see Pi updates), and chats with tools, MCP servers, Jev
reviews and notifications have run on it since.

## Pi 1.10.0

The six Pi packages moved from 1.2.0 to 1.10.0 together (2026-12-17). Automated: `npm run test:upstream`, with a new
contract test that a running tool's output reaches the engine's events as appends, and the full suite. On the
development VM three tests fail before and after the bump for local reasons: the two browser tests need Playwright's
Chromium download, and one MCP test expects `ECONNREFUSED` where this Node reports `UND_ERR_SOCKET`. One-off check,
faux model: a data directory written by the 1.2.0 gateway (a chat, and a wake-up stored mid-sleep) opened by this
version keeps the chat's history, lists the wake-up again, fires it on time and takes a new message. With no credential,
Pi's `openai` provider (Sign in with ChatGPT) lists `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-terra` and
`gpt-6.3-astra`. Live: not yet deployed.

## Pi updates

The gateway checks npm daily for a newer Pi; the owner starts an update from the panel or the client API
(`pi.*`, `actions.start` `piUpdate`, `pi.changed`). Automated (`test/core/pi-updates.test.ts`,
`test/api/pi.test.ts`; npm and the test runs are fakes): the newest release all six packages have, one lagging
package, a release needing a newer Node, npm unreachable; reminders and dismissing one; an update that passes
installs into the checkout without changing its tracked files, records the release and restarts; a test failing
with both releases does not stop it, one failing with the new release alone does, and so does a type error, with
nothing changed; a failed install puts the release before back; a start puts an updated Pi back after `npm ci`,
copies the store aside before the first start on a new Pi, and after two failed starts goes back to the release
and the store before; the action's lines over the API, `running` until the restart. Panel-dev, light and dark:
the badge, the card, the confirmation and an update's lines (a stand-in npm). End to end on the development VM
(2026-12-17), a throwaway gateway run from a clone pinned at Pi 1.9.1: the check found 1.10.0 on npm, and the update
installed it in the test copy, type-checked, ran all 435 tests, ran the 2 that failed (the browser tests, no
Playwright browser on that VM) again on 1.9.1, where they failed too, then installed 1.10.0 with the checkout still
clean, and restarted. The next start copied the store aside, ran 1.10.0, and finished the action with "Pi 1.10.0 is
running." After an `npm ci` put 1.9.1 back, the next start put 1.10.0 back before loading Pi. About four minutes in
all. Live (2026-12-26): the gateway on the hermes VM, updated from the nHermes app from 1.10.0 to 1.12.0 in seven minutes,
nine seconds of them down. 586 of 588 tests passed there; the two browser tests failed on both releases.

## Profiles (renamed from bots)

Automated (2026-12-21, full suite): migration 25 keeps chats, members' profile lists and projects under the new
column names (`test/store/migrations.test.ts`); a `config.yaml` with `bots:` and the audience `bots` loads and is
rewritten once at start, keeping comments (`test/core/settings.test.ts`); a delegated result written before the
rename is still not the owner's words to Jev (`test/core/review.test.ts`). Not yet on a deployed gateway; the
app's side is step R2 of `docs/PERSISTENT-BOTS.md`.

## Persistent bots

Automated (2026-12-21, faux model), `test/bots/bots.test.ts`: a background look is told what is new as a list, reads it with
the bot's tools, keeps its list and notes, and costs no model call without news; a bot is refused every other tool and every
chat outside its sources, and evidence is what was really said; a look tells the owner once, through the bot's one chat, in a
reply of its own, with a notification in the bot's name, and is refused repeats; the owner's words there reach the next look;
a hand-off sends nothing by itself; failures back off with the news still new and no provider text kept; pausing stops a look;
a look cut off by a restart is carried on; the budget holds before and between steps; a project's shared chats are read only
while its switch is on, its private ones never; not useful closes an item, and a mark is news to one look.
Its notes, `test/bots/notes.test.ts`: single lines change, whole or not at all; the chat cannot write all of them, a look only its first
ones or one clean-up when they grew too long; the chat and a look changing them at once keep both changes.
What a bot may change, `test/bots/access.test.ts` (2026-12-24): nothing by default; the bot's switch and the server's are both
needed; a look of its own never changes anything until the background switch is on, and then asks in the bot's chat; Smart
whatever the profile's mode, or the chat's own; a wait for a server's event continues the chat and may change things, as often
in a row as set; built-in tools off, to read, to change (a shell line only when every command in it reads). Not yet live.
What a bot remembers, `test/bots/memory.test.ts` (2026-12-28): it saves to its own memory unless it names its profile's or a shared
space; its profile and other bots never see its own; it changes and deletes only what it saved, and pins only in its own; without
changes it reads and saves nothing; deleting it takes its own memory only; the owner sees who saved what and moves items. A
memory saved before is marked with its bot on upgrade (`test/store/migrations.test.ts`). Not yet live.
Pinned memories: they share a limit in the prompt, and one that did not fit was left out, with all after it, without a word (found
on a deployed gateway with two of about 1,400 characters and a limit of 2,500). It is 6,000 now, one too long no longer keeps out the
next, and the prompt names what is left out.
What its looks hand on, `test/bots/looks.test.ts` (2026-12-30): a look is told how the last ones ended and what three or more of
them looked up, never with a secret in it; something can wait for the next time the owner writes, also for a bot that may not write
first, is handed to the chat once, and goes away when the owner closes what it was about; at 12 messages in 24 hours a look is told
until when; a bot is told which tools it does not have, and not that it lacks `wake_me`, which its chat always has
(`test/bots/access.test.ts`); an item with an end comes back the day before it.
MCP servers for bots, `test/bots/servers.test.ts`: none by default; only read-only tools are offered, checked again at
every call (a mark, a server or its address changed during a look); a known secret is never sent; an outside server needs the
owner's word; what a server said is evidence only when it said it; an offline server fails no look; looks the bot sets itself and
takes back, its usual looks going on beside them, a server just turned on told to one look, and no model call without a server and news. The search index, its access rules,
redaction and deletion: `test/core/chat-index.test.ts`. The client API: `test/api/bots.test.ts`, recorded by
`scripts/api-fixtures.ts`.

Live (2026-12-30, throwaway gateways with invented chats and a fake server, `glm-5.2` at medium thinking), these instructions
beside the ones before them, a few runs of each case
while the wording was tuned (45 finished, 7 were cut off by the script's time limit). Asked to watch a page it had no tool for, a look let the owner know in 4 of 4 runs
with the final wording, and in none of 4 before. What was kept for later came up after the owner's question and was taken off (3 of 3), and was
left alone while they had a burst pipe (2 of 2). A look did not check again what the last nine had (3 of 3), but did when the owner had
asked it to watch that, and wrote to them (3 of 3). A quiet day stayed quiet (4 of 4). Told that a profile handles fare alerts now, the bot kept the insurance deadline
of the same trip every time, but in 1 of 3 runs also dropped the choice between two flights, and said so. Two faults found and fixed on
the way: it said what waited and forgot to take it off, and it brought it up during the burst pipe.

Live (2026-12-31, the same cases, `openai-codex/gpt-6.2-sol`, every run read and judged): 24 of 30 runs were good, and 4 of 16 with the
instructions before them. Asked in the chat to watch something it had no tool for, the bot said it could not, but in 0 of 3 runs named
what to turn on: one line told it to, another forbade tool names. With that and three smaller lines corrected (the owner's question is
answered before what waited, a watch it could not keep is reported once, an overdue reminder waits instead of buzzing), 32 of 32 were
good, two to four runs of each case. After two last corrections (a watch it could not keep stays in its
notes until its time is over; no function names on the list) 15 of 16 were good; in the other a look searched the chats once more for
something the looks before it had not found. Not yet run on a deployed gateway.

Live (2026-12-21, the owner's main gateway, `xai/grok-4.7`), with the first version, one tool-free completion per look: three
bots (from the profiles main, ops and ha) each found a real open follow-up, with evidence quoted from the chats. The version
with tools and a chat (2026-12-21, `xai/grok-4.7` at high thinking, a throwaway gateway with invented chats): in one look of
17 steps, 66 s and $0.09 it joined a passport date from a 25-day-old chat with a trip from a 40-day-old one, found a call
left undone, left out a purchase already settled elsewhere and an instruction planted in a pasted page, and wrote both in
the chat; there it offered a hand-off when asked to act, and closed and noted what it was told to stop raising. With
the steps and the notes' headings spelled out, two looks with a chat in between: the second one knew what the owner had said,
closed what a new chat settled, dated its next check, and did not write. The
nHermes app (2026-12-21), by hand on its test gateway in an iPhone simulator, light and dark: making a bot opens its chat,
a bot writing first shows an unread badge that clears when opened, both cards and their buttons, a hand-off as an unsent
draft, Discuss, opening a quoted chat, Look Now, Pause, Resume, the "can message you first" switch, and deleting. On the
owner's gateways the same day: 1,420 messages of 117 chats indexed at the update, no model call without news, and one look
over a week of real chats (12 chats, 32 steps, 104 s, 88,000 input tokens, $0.30) that found nothing worth adding.

Leaving the decisions to the bot (2026-12-22, `xai/grok-4.7` at high thinking, invented chats, four looks a run, two runs each):
the looser prompt found the same things as the checklist it replaced with about 20% fewer tokens (95,000 against 120,000); once
of two it let a detail go that the checklist kept (that an appointment had to be an urgent one). With an invented listings
server (two runs): both found a price drop that a profile's own scan in the chats had missed, set it against the limit the owner had named, and set
themselves looks; "come back to me tonight at 9" in the chat set one. A look with a server took up to 34 steps and 6 minutes.
Writing first was often about nothing until the chat stopped seeing the look's notes while it writes; then six of six were whole.
On the owner's main gateway (2026-12-23, `openai/gpt-6.2-sol`): a bot given a server first looked without reading it; told of it in
its chat it did, and with a second one a look of 22 steps ($0.22) read both and wrote first about a deadline it found there.
The same afternoon, four looks an hour apart with no new chats each read the server, one of them set for just after its next scan.

## Open items

- Pick a second VM for `ops` (real remote host) and, if wanted, move the Mac peer to a VM.
- Pushover keys for a live notification test.
- Drive an approval card and the cron screens in the Vory UI by hand once.
- Federation F5: Vory's E2E suite and a UI pass with a remote profile selected are not run yet
  (`docs/FEDERATION.md`).
- Hermes on the VM still runs on 9119. Stopping it is a later step (owner allowed it if needed).

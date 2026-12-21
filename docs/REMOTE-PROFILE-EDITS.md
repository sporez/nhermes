# Editing members' profiles from any panel (plan)

Status: implemented.

Since then (2026-12-16, `docs/PERMISSIONS.md`): the edit switch (`acceptProfileEdits`) is part of the one switch "Let
my other machines manage this one"; `trusted` and `private` became the "Manage nHermes" tool group and
`audience`; `profiles.rules` and configured peers are gone. The sections below keep their history.

## Goal

Any gateway's panel manages every profile in the network. The Profiles screen keeps its local list and adds a
**Remote profiles** section, one group per member, with the same editor local profiles have: display name,
description, model and thinking, tool groups, approval mode, private, trusted, default, shared memory
spaces, instructions, skills, the system prompt view, create and remove. One panel is enough for all profile
management.

## Where we start

- The panel lists members' profiles read-only from the roster (`remoteProfiles` in `/panel/api/state`,
  `src/panel/panel.ts`); every profile route refuses a remote profile with 409.
- All edits already go through the owning gateway's services: `Settings.editProfile/addProfile/removeProfile`
  (`src/core/settings.ts`), `Skills.catalog/setEnabled`, `personaParts` for the prompt view, and
  `configView` (`src/admin.ts`) for the editor's data.
- Members already talk TLS-PSK keyed by the pair secret (`Members.call`) and reach only `/federation/*`. The owner-controlled precedent is
  `federation.acceptSecrets`: off until the owner turns it on in that machine's panel (Network).
- The roster only carries shareable profiles (not private), with a short public view; it is the wrong channel
  for config.

## Decisions

1. **The owning gateway applies every edit.** A member never writes another machine's files. The panel
   on A calls `/panel/api/remote/<node>/…`; A forwards to B's `/federation/manage/…` with the pair
   secret; B runs the same `Settings`/`Skills` calls its own panel would.
2. **Opt-in per gateway, off by default**, like keys: "Let other machines edit this machine's profiles" in
   each panel's Network screen (`federation.acceptProfileEdits` in `settings`). A profile edit can make a profile
   trusted or change its instructions, so the owner turns it on knowingly. When off, the remote section
   shows that member's profiles read-only with a note saying where to turn it on.
3. **All of the member's own profiles are manageable when edits are allowed, private ones included.** A
   member that may flip `private` gains nothing by not seeing private profiles, and the panel would otherwise
   lose a profile the moment it is made private. Peer entries (`peer:`) and B's own remote profiles are not
   listed: only B's real local profiles.
4. **The same fields the panel editor sends, nothing more.** `displayName`, `description`, `model`,
   `thinking`, `tools`, `skills`, `sharedMemory`, `recentChats`, `approvals`, `trusted`, `private`, `default`,
   `instructions`. Settings that point at the owning machine's files, hosts or credentials (`host`,
   `peer`, `workspace`, `soulFile`, `secrets`, `browser`, `desktop`) answer 400 from a member. Gateway
   settings (ground rules, defaults) stay on each machine's own panel; the prompt view is read-only for a
   remote profile.
5. **Choices come from the owner of the profile.** Model list, tool groups and skills are B's, fetched with
   the profile list, so the editor offers what B can actually run.
6. **Errors stay honest.** An offline member shows its profiles from the roster as offline. A member's 401
   (it no longer accepts this machine) is passed on as 502 so the panel does not ask the user to sign in;
   only unreachable/401 answers mark the member unreachable (a 400/403/409 from B is an answer, not an
   outage).
7. **Logged on the owner.** Every member edit logs the profile, the fields and the member's name on B.

## Steps

- [x] Members: `acceptsProfileEdits()` / `setAcceptsProfileEdits()`; `call()` records `last_error` only for
  reachability failures.
- [x] Shared views (`src/panel/views.ts`): profile editor data (`configView` entries for local profiles), the
  model list the panel offers, a profile's skills, a profile's prompt parts, used by both the panel and the
  federation routes.
- [x] Federation routes on the owning gateway (`src/federation/manage.ts`): `GET /federation/manage`,
  `POST /federation/manage/profiles`, `PATCH|DELETE /federation/manage/profiles/:name`,
  `GET /federation/manage/profiles/:name/skills|prompt`, `PUT /federation/manage/profiles/:name/skills/:skill`;
  403 unless allowed, field whitelist, local profiles only.
- [x] Panel proxy routes `/panel/api/remote/:node/…` and the Network setting.
- [x] Panel UI: Remote profiles section in the Profiles screen (grouped by member, offline/not-allowed states),
  the editor, skills and prompt cards parameterised by where the profile lives, the Network toggle.
- [x] Tests: two in-process gateways; refused while off, list/edit/create/remove/skills/prompt while on,
  whitelist, private profiles listed, remote profiles and peers not editable, offline member, member errors do
  not mark it unreachable, panel 401 mapping.
- [x] Docs: `docs/FEDERATION.md` (follow-up done), `ARCHITECTURE.md`, `docs/STATUS.md`.

## The nHermes app

The app connects to one gateway. When the profile is a member's (`kind: "member"` in `profiles.list`), that gateway
forwards the app's profile-settings operations (`docs/API.md`, "Profile settings") to the owning machine over the member
link, in `src/api/ops/profiles.ts`:

- `profiles.update`, `profiles.delete`, `profiles.setSkill` and `profiles.settings` go to `/federation/manage/*` and need the
  "Let other machines edit this machine's profiles" switch there. Only the fields in decision 4 are accepted;
  others answer 400. Changes are logged on the owning machine with the member's name.
- `profiles.skills` and `profiles.prompt` go to `/federation/read/profiles/:name/*`. They need no switch for a shared profile
  (a private one is readable only when edits are allowed).
- `profiles.rules` answers `not_available` for a member's profile: its "always allowed" rules are kept on its machine.
- The `mcp.*` operations with a member's `profileId` follow the same split (`## MCP servers` below).

This replaced Vory's forwarding (`POST /federation/manage/vory/:profile`, `src/federation/vory.ts`), which is gone.

## MCP servers

The same switch lets other members' panels and the app (`mcp.create`, `mcp.update`, `mcp.delete`, `mcp.setForProfile` with a member's `profileId`) manage this machine's MCP servers (`/federation/manage/mcp/*`,
the MCP tab's "Other machines"; `docs/MCP.md`): list them with their state and tools, add, edit, turn on or
off, test, refresh and remove. The server's URL may be set from there; its headers name keys as
`{{secret:NAME}}`, and the key values are set on this machine (or copied with the Keys tab's "Send to", under
its own switch). A credential typed into a header is refused, and key values are never sent to a member.
Listing and reading a member's servers and testing one (`mcp.list`, `mcp.get`, `mcp.action` with `test`) go to
`/federation/read/mcp/*` and need no switch.

## Not in scope

- Remote memory and sessions in the panel (the Sessions screen already lists remote chats; memory stays
  per machine).
- Editing another machine's gateway settings.

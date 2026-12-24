# One MCP server, used by several machines (plan)

Status: built and tested against fake servers (S0–S5); S6, the live check, needs a push and the owner. Follows `docs/MCP.md` (decision 8, "Network: per machine") and `docs/MCP-OAUTH.md`, whose last
section proposed it.

## Steps

- [x] S0. Sharing on the home machine: `share` on a server, and what a member is told about the servers shared with it (600cff2)
- [x] S1. The shared list on each member: fetched with the roster, kept while the home machine is away, nudged on change (b04b4b9)
- [x] S2. Calls over the member link: `/federation/mcp/call`, outcomes, cancellation, timeouts, logs on both sides (8a1cdcb)
- [x] S3. Shared servers' tools on a member: tool groups, names, the prompt, approvals, read-only (3110607)
- [x] S4. Client API, panel and CLI: share with machines, shared servers in a member's list, profiles on or off (07c0bbe, 57fbfe9, 4609be3)
- [x] S5. The nHermes app (Mac, iPhone, iPad) (app: 2fe667b, 76fb60f, c58903a)
- [ ] S6. Live: a server shared from one deployed machine to the others

## Goal

The owner adds an MCP server once, on the machine that should run it (its **home**), signs in there once if it
needs a sign-in, and ticks the other machines that may use it. Profiles on those machines get it like a local server:
the owner turns it on for a profile, the profile calls its tools, and the call is made by the home machine. Nothing is
configured twice, no key or token leaves the home machine, and a server only one machine can reach (a service on a
laptop's `127.0.0.1`, such as MacBridge) is usable from every machine it is shared with.

## Where we start

- **A server belongs to one gateway** (`docs/MCP.md`, decision 8): only that gateway connects, only its profiles get
  `mcp:<server>`. Another machine reaches it only by delegating to one of those profiles: a whole extra model turn,
  and the profile on the home machine must have the server.
- **Members already share their profiles** (`docs/FEDERATION.md`, F4): `GET /federation/roster` publishes the shareable
  profiles, every member fetches every other's list on a timer and after membership changes (`src/federation/roster.ts`),
  keeps the last list in `app.sqlite` (`remote_profiles`) so an offline member's profiles stay listed, and names them
  `<profile>-<node>`. Text from another machine that reaches prompts is cleaned and capped.
- **Member calls** go over the TLS-PSK port (`Members.call`, 10 s default timeout, no abort signal today).
  `/federation/manage/…` routes run behind the home machine's "Let my other machines manage this one" switch.
- **MCP tools** (`src/tools/mcp.ts`): one Durable tool per exposed tool of each server, group `mcp:<server>`, named
  `mcp__<server>__<tool>`, `replay: "safe"` only when read-only. The prompt names a profile's servers and the owner's
  descriptions. `lookup(name)` tells the policy whether a tool is read-only. Results are redacted, then cut to the
  server's `maxResultKB`, and may carry structured data for cards.
- **Approvals** are decided on the machine where the work runs, under the strictest mode of the chat and every
  profile it passed through (`docs/PERMISSIONS.md`). Reading never asks.
- **Sign-ins** stay on the machine that uses them (`docs/MCP-OAUTH.md`), and the app can already sign in to a
  member's server.

## Decisions

1. **A server has one home; sharing is the home owner's choice, per server.** On the home machine, a server gets
   `share`: a list of member names, or `all` (every member, including ones that join later). Without `share`, the
   server is local, as today. Changing a member's `share` from another machine is a managed change (the home's
   switch), like any other edit of its servers. Nothing is needed on the receiving machine: it gets the server's
   tools, and no profile has them until the owner turns them on for it.
2. **A shared server appears on a member as `<server>-<home>`** (group `mcp:glim-hermes`, tools
   `mcp__glim_hermes__<tool>`), as remote profiles are named. That keeps names unique across machines, says in every
   prompt and approval card where the call runs, and lets a member have a local server with the same name. A
   remote name that collides with a local one is skipped and reported, as for profiles.
3. **The home publishes, members fetch.** `GET /federation/mcp/shared` answers the servers shared with the calling
   member: name, the owner's description, state (online, offline, needs a sign-in, …), the last tool list (names,
   descriptions, schemas, read-only, deferred), `maxResultKB`, `timeoutS`, `maxTimeoutS`. Never URLs, headers, keys or tokens.
   Members fetch it with the roster (same timer, same rounds) and keep the last answer in `app.sqlite`
   (`remote_mcp`), so a server whose home is offline keeps its tools declared, as a local server that went offline
   does (`docs/MCP.md`, "Down servers"). The home nudges the members it shares with (`POST /federation/mcp/changed`,
   no body) when a shared server's tools, state or `share` change, so a change arrives in seconds, not minutes.
   Tool text from another machine is cleaned and capped like remote profile descriptions.
4. **A call is made by the home machine.** The member's tool sends `POST /federation/mcp/call` (`server`, `tool`,
   `args`) over the PSK link. The home checks that the server is shared with that member and the tool is exposed,
   then calls it through its own connection (`McpServers.call`), exactly as for its own profiles, and answers the raw
   MCP result (bounded: 1 MiB) or the outcome. The member then redacts, cuts to the published `maxResultKB` and
   builds cards as for a local result.
   - **Outcomes keep their meaning across the hop.** Home unreachable before sending: "not sent" ("hermes is
     offline; nothing was sent"). The link breaks after the request left: "may have run". The home's own outcomes
     (offline server, needs a sign-in, timeout, tool error) pass through unchanged.
   - **Cancellation:** `Members.call` gains an abort signal. Closing the request makes the home cancel the MCP call
     (`notifications/cancelled`), which still means "may have run".
   - **Timeouts:** the home's call timeout (`timeoutS`) is renewed by the server's progress messages up to
     `maxTimeoutS`, so the member waits the published `maxTimeoutS` plus a margin, never only `timeoutS`: it must
     not give up on a call the home is still running. Progress messages are not forwarded in the first version
     (they would need a streamed answer); on the member a long call shows as running until it ends.
   - **Logs:** the home logs every shared call with the member's name (`mcp call … for media`), never arguments;
     the member logs its side as for a local call.
   - **Events** (`docs/MCP.md`, "Events") go the same way: the published view lists the kinds of event the server
     reports, and a waiting member asks with `POST /federation/mcp/events` (`server`, `event`, `args`, `cursor`), under
     the same checks. The home keeps nothing about who waits; the position is the member's.
5. **Approvals are decided where the call starts, and only there.** The calling machine's profile and chat decide,
   with the read-only flags the home published (which come from the home owner's `tools.readOnly` and
   `trustReadOnlyHint`). The home does not ask again: sharing the server with that machine was the owner's
   decision. Delegation still never loosens: a call from a delegated chain runs under that chain's mode on the
   calling machine. Calls a member makes are subject to the home's server limits like any other.
6. **Sign-ins, keys and tokens stay on the home.** A shared server that needs a sign-in shows that on every member,
   with a link to sign in on its home (the app and panel already sign in to a member's server). A member never
   sees the server's URL, headers, keys or tokens.
7. **Who owns what in the UI.** The home's server editor and detail get **Share with**: a switch per member and
   "All my machines". A member's MCP list shows shared servers under their home ("From hermes"): state, tools,
   the profiles on this machine that have them (toggled here, since that is this machine's setting), and Sign In,
   Test and Edit going to the home. Removing a shared server is done on its home.
8. **Local servers are unchanged.** Sharing is opt-in per server; a gateway with no `share` behaves exactly as
   today. Delegating to a profile on the home machine still works for everything else.

## Phases

### S0. Sharing on the home

Test budget: +3 (the config's `share` checks; what a member is answered, only its shared servers and never a URL,
header or key; the nudge sent on a change to the right members only).

`config.ts` (`share`, validated against member names at load with a warning for unknown ones, `all`),
`src/mcp/shared.ts` (the home's side: which servers a member may use, the published view, the nudge), the
`/federation/mcp/shared` and `/federation/mcp/changed` routes (member-authenticated, PSK port only).

### S1. The shared list on each member

Test budget: +3 (fetched with the roster and kept while the home is offline; a nudge refreshes it; a name that
collides with a local server is skipped and reported).

`src/federation/mcp-roster.ts` beside `roster.ts`, a forward migration for `remote_mcp`, the nudge route.

### S2. Calls over the member link

Test budget: +4 (a call end to end through two gateways and a fake MCP server; not shared → refused, and nothing
reaches the server; home offline → "not sent", link broken after sending → "may have run"; cancellation reaches
the home's server).

`Members.call` with an abort signal, `/federation/mcp/call` on the home, the member's caller in `src/mcp/remote.ts`.

### S3. Tools on a member

Test budget: +3 (groups and names from the shared list, a profile gets them only when turned on; the policy uses the
published read-only flags, so a write asks and a read doesn't; the prompt says where the server runs).

`McpTools` gains shared servers as a second source (same registration code, a different `call`), `lookup` covers
them, the prompt part says "runs on hermes", `toolGroups` lists `mcp:<server>-<home>`.

### S4. Client API, panel and CLI

Test budget: +2 (`mcp.list` on a member lists shared servers with `home`; `mcp.update` with `share` on the home,
and from another machine only under its switch).

API: `MCPServer.share` (home) and `home` (a member's view of a shared server); `mcp.setForProfile` works for shared
servers; `mcp.changed` when the shared list changes. Panel: Share with on the home's editor and detail, "From
<home>" on members. CLI: `nhermes mcp share <name> <member…|all>`, `nhermes mcp unshare <name> <member…>`.

### S5. The app

Test budget: +3 in NHermesKit (decoding `share` and `home`, the share update, the shared rows' actions going to the
home).

Settings ▸ MCP: Share with on the home's server, shared servers listed under each member with their home named,
profiles toggled locally, Sign In / Test / Edit routed to the home. Checked on Mac and iPhone, light and dark.

### S6. Live

Share a server from the machine that runs it to the others (for example a pay-per-call server from the always-on
machine, or MacBridge from a Mac), turn it on for a profile on another machine, call a tool, take the home offline and
see the "not sent" answer, bring it back. Record it in `docs/STATUS.md`.

## Risks

- **The home is a single point.** While it is offline, every machine's calls to its servers fail with "not sent".
  That is the trade for one sign-in and one account; an always-on machine is the natural home for remote servers.
- **Two hops of latency.** One extra request on the LAN per call, small next to the server's own time.
- **No progress across the hop** in the first version. A streamed answer can add it later if long calls need it.
- **Trust between machines.** A member the owner shared a server with can call every exposed tool of it, with
  approvals decided on that member. This is the same owner's machines, on the encrypted link, and only for
  servers the owner shared.

## Not in this plan

- Servers that every machine reaches directly, each connecting and signing in on its own. Shared servers cover the
  cases that motivated this; per-machine copies remain possible as separate local servers.
- Moving a server's home to another machine. Remove and add it again on the new home.

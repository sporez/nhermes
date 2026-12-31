# nHermes client API (v1)

The API the nHermes app (and any other client) uses to drive a gateway. It lives under `/api/v1` on the
gateway's main port: HTTP for every operation, and one WebSocket at `/api/v1/ws` for live events and, when
latency matters, the same operations. The implementation is `src/api/`; the plan that introduces it is
`docs/CLIENT-API.md`.

This page is the contract. A section marked *(planned)* describes what a later step of the plan adds.

## Conventions

- **JSON** with camelCase field names. Times are Unix milliseconds (`createdAt: 1761139200000`).
- **Ids** are opaque strings. Clients compare and store them, never parse them. A network member's profile has
  an id like `nasbot-beta`, but its machine comes from the profile's `node` field, not from the id.
- **Lists** answer `{items, nextCursor}`; pass `cursor` to get the next page. `nextCursor` is `null` on the
  last page.
- **Changes** use `PATCH` with only the fields that change and answer with the whole object.
- **Authentication:** `Authorization: Bearer <gateway token>` on every HTTP request and on the WebSocket
  upgrade. Nothing else is accepted (no token in the URL). A wrong or missing token gets HTTP 401, or the
  socket is closed with code 4401.
- **Network members** reach the API only over the WebSocket on the encrypted port, identified by their pair
  secret, and only the operations marked for members. They see only the chats they started and this
  machine's shareable profiles.
- `GET /api/health` (no version, no token) answers `{ok: true}` for installers and service checks.

## Evolution

The gateway and the nHermes app ship together, so the API changes with the app when a feature needs it,
including removing or renaming something; such a change lands in both in the same task, and this document
records it. For clients that lag a release:

- New operations, fields, event types, item types, content block types, error codes and enum values may be
  added at any time.
- Clients **must** ignore fields they do not know, skip events, items and blocks of types they do not know,
  and decode every enum with a fallback for values they do not know.
- The gateway ignores request fields it does not know.
- A capability a client may lack is announced in `features` (see Hello); a client shows it only when its name
  is there.

Changes that removed or renamed something: what was called a bot is a profile (`docs/PERSISTENT-BOTS.md`,
2026-12-21): `bots.*` operations became `profiles.*` (under `/profiles`), every `botId` field `profileId` (`botIds` `profileIds`,
`defaultBotId` `defaultProfileId`), `bots.changed` `profiles.changed`, `bot_not_found` `profile_not_found`,
`keys.setBots` `keys.setProfiles`, `mcp.setForBot` `mcp.setForProfile`, the feature `keys.bots` `keys.profiles`, and the audience `bots` `profiles`.
The simpler permission model (`docs/SECURITY.md`, 2026-12-16)
renamed the approval modes to `ask`, `smart` and `yolo` (the older `manual` and `off` are refused), replaced
the `session` and `always` answers with `chat`, replaced an approval's `patternKey` with `keys` and
`chatLabel`, and removed `bots.rules`, `bots.addRule` and `bots.removeRule`. A chat's and a task's own `mode`
replaced a chat's `yolo` and `approvalMode` and a task's `approvals`. Three network switches (`acceptKeys`,
`acceptProfileEdits`, `acceptLogins`) became one, `managed`. A profile's `private` became `audience`, and its
`trusted` is gone: the `gateway` tool group ("Manage nHermes") gives the gateway-wide tools.

## Errors

A failed call answers with an HTTP status and

```json
{"error": {"code": "session_not_found", "message": "No chat with id 20261022_101500_ab12cd.", "details": {}}}
```

Over the WebSocket the reply is `{"id": …, "error": {…}}` with the same object. `message` is plain words a
person can read; `details` is optional. Codes, with their HTTP status:

| Code | Status | Meaning |
|---|---|---|
| `invalid_params` | 400 | A parameter is missing or has the wrong type or value |
| `unauthorized` | 401 | No token, or the wrong one |
| `not_allowed` | 403 | The caller may not do this (for example a member switching approvals off) |
| `not_found` | 404 | Nothing at that path, or the thing named does not exist |
| `unknown_op` | 404 | No operation of that name (or none the caller may call) |
| `profile_not_found` | 404 | No profile with that id |
| `session_not_found` | 404 | No chat with that id |
| `approval_not_found` | 404 | No pending approval with that id |
| `method_not_allowed` | 405 | The path exists, the HTTP method does not |
| `conflict` | 409 | The current state does not allow it (a run already going, a disbanded group chat) |
| `too_large` | 413 | A body or upload over its limit |
| `unsupported_media` | 415 | An upload of a kind the gateway cannot use |
| `internal` | 500 | A bug; the gateway's log has the details |
| `member_offline` | 502 | The member machine that owns the profile or chat cannot be reached |
| `not_available` | 503 | Not possible on this gateway right now (a missing tool, nothing to restart it) |

## Hello

`GET /api/v1` (operation `gateway.hello`), and the first frame of every socket:

```json
{
  "api": 1,
  "gateway": {"id": "4f0c…", "name": "studio", "version": "0.1.0", "commit": "c67d427"},
  "bootId": "9b2e…",
  "features": ["events.replay", "cards", "questions", "secret.requests", "spaces.view", "spaces.list", "spaces.close", "logins", "memory", "network", "keys.send", "spaces.all", "reviews", "gateway.upkeep", "wakeups", "sessions.updateWaiting", "projects", "pi.updates", "sessions.quick", "mcp.oauth", "mcp.shared", "keys.profiles", "sessions.suggestReply", "sessions.stopTask", "rooms.history"],
  "limits": {"toolResultChars": 65536, "imageBytes": 26214400, "fileBytes": 41943040},
  "caller": {"kind": "owner"}
}
```

- `bootId` changes when the gateway restarts; a client that sees a new one after reconnecting knows that
  anything it kept in memory about live state is stale.
- `caller` is `{"kind": "owner"}` or, for a network member, `{"kind": "member", "node": {"id", "name"}}`.
- `features` lists optional capabilities by name: `events.replay` (see Following a chat), `cards` (see
  Cards), `questions` (see Questions), `secret.requests` (see Secret requests), `spaces.view`, `spaces.list` and `spaces.close` (see Watching a space), `logins` (see
  Provider sign-ins), `memory` (see Memory), `network` (see Network), `network.softwareUpdate` (see Updating every machine), `keys.send` (see Keys), `spaces.all` (see
  Every profile's spaces), `reviews` (see Permission reviews), `gateway.upkeep` (see Gateway upkeep), `wakeups` (see
  Sessions), `sessions.updateWaiting` (see Chat operations), `projects` (see Projects), `pi.updates` (see Pi updates), `push.apns` (see Push notifications),
  `sessions.quick` (see Quick chats), `mcp.oauth` (see MCP server sign-ins), `mcp.shared` (see Shared MCP servers), `keys.profiles` (see Keys for profiles and bots), `sessions.suggestReply` and `sessions.stopTask` (see Chat operations), and `rooms.history` (see Group chats).

`GET /api/v1/ping` (operation `ping`) answers `{pong: true, at}`.

## WebSocket

`/api/v1/ws`. Each frame is one JSON object.

- **Call:** `{"id": 7, "op": "sessions.submit", "params": {…}}`. `id` is the client's (a number or string).
- **Reply:** `{"id": 7, "result": {…}}` or `{"id": 7, "error": {…}}`. A frame the gateway cannot read is
  answered with `{"id": null, "error": {"code": "invalid_params", …}}`.
- **Event:** `{"event": "turn.started", "sessionId": "…", "seq": 41, "at": 1761139200000, "data": {…}}`.
  `sessionId` and `seq` are present on a chat's events only.
- The gateway pings at the protocol level every 30 s and closes a socket that misses two. A client may also
  call `ping` to check the gateway from its side.
- There are no requests from the gateway to the client: everything the gateway needs answered (approvals)
  arrives as an event and is answered with an ordinary call, from any device.

## Operations

Every operation has a name and, unless it needs a socket, an HTTP route. Over HTTP, path parameters, query
parameters and a JSON body are merged into one parameter object; over the socket it is `params`.

| Operation | HTTP | Members | Notes |
|---|---|---|---|
| `gateway.hello` | `GET /` | yes | See Hello |
| `ping` | `GET /ping` | yes | |
| `profiles.list` | `GET /profiles` | yes | `{items: [Profile]}`. A member gets this machine's shareable profiles |
| `profiles.get` | `GET /profiles/:id` | yes | `{profile}` |
| `sessions.list` | `GET /sessions` | | `profileId?`, `projectId?` (intersects the other filters), `source?` (only chats started with that `source`, across all profiles unless `profileId` is given; feature `sessions.quick`), `archived?` (`exclude` default, `only`, `include`; `include` when `q` is given), `order?` (`recent` default: pinned first, then last active; `created`), `kinds?`, `q?` (title and preview), `limit?` (50, at most 200), `cursor?`. `{items: [Session], total, nextCursor}`. Without `kinds`, group-chat and delegated sessions are left out, except one with an approval waiting. An ephemeral chat is never listed (see Quick chats) |
| `sessions.get` | `GET /sessions/:id` | yes | `{session}` |
| `sessions.create` | `POST /sessions` | yes | `profileId?` (the default profile), `title?`, `source?`, `projectId?`, `projectPrivate?`, `mode?` (`ask`, `smart` or `yolo`: the chat's own mode, as in `sessions.update`), `ephemeral?` (default `false`), `context?` (default `true`; both under Quick chats). `{session}`. A member may pass `kind: "room"` and `relay`, and passes `mode` as the mode the work ran in on its side; the work runs in the stricter of that and this machine's profile's mode |
| `sessions.update` | `PATCH /sessions/:id` | yes | Any of `title`, `pinned`, `archived`, `projectId` (null to detach), `projectPrivate`, `model` (`"provider/id"` or `{provider, id}`), `thinking`, `fast` (true or false, see Fast mode), `mode` (`ask`, `smart`, `yolo`, or `null` for the profile's), `ephemeral: false` (Keep, see Quick chats). `{session}`. A member may change title, model, thinking and fast, keep the chat, or enable project relay on its own relayed owner chat (see Projects) |
| `sessions.delete` | `DELETE /sessions/:id` | yes | `{deleted: true}`. The profile, its memory and its jobs are untouched |
| `sessions.turns` | `GET /sessions/:id/turns` | yes | `limit?` (50, at most 500), `cursor?`. `{items: [Turn], nextCursor}`: the newest turns, oldest first; `nextCursor` names the page before |
| `sessions.subscribe` | socket only | yes | `id`, `limit?`, `afterSeq?`. See Following a chat |
| `sessions.unsubscribe` | socket only | yes | `id` |
| `sessions.submit` | `POST /sessions/:id/submit` | yes | `text`, or `content`: blocks `{type: "text", text}` and `{type: "attachment", id}`; `requestId?`, `steer?` (boolean). `{status: "started" \| "queued" \| "steered", submission}`. A chat that is answering queues the message, unless `steer` is true: then it is placed after the running reply's current tool round (or at its end, if the reply finishes first) and the status is `steered`; `started` when nothing was running. Attachments and `requestId` work as without `steer`, and the steered turn names the `requestId` in `user.requestId`. **Queued to steer:** `steer: true` with the `requestId` of a message that is still `queued` withdraws that message and places the content of this call as a steer, so it runs now and once; its turn still names the original `requestId`. If that message was placed meanwhile, nothing is sent again and the status is `started` (`submission` is `placed` or `done`). Resend the same words and attachment ids. The same `requestId` is the same message, never sent twice; `submission` is `done` when a retry finds it already answered. While a profile's question waits in the chat, words without attachments answer it instead: `{status: "answered", approvalId}` (see Questions). A `requestId` the chat is still working on or holds queued is that message sent again, never an answer |
| `sessions.updateWaiting` | `POST /sessions/:id/waiting` | yes | `requestId`, `action` (`queue`, `steer`, `edit` or `delete`). Changes a single waiting owner message in place. Edit accepts the complete replacement `text` or `content` as for submit, including the upload ids to keep. It preserves the mode and never answers a question. Mode changes preserve the content. The id and position stay the same. Delete withdraws just this input. Returns `{status: "queued" \| "steered" \| "deleted"}`. A missing or already started message returns `conflict` and nothing is submitted. Feature `sessions.updateWaiting` |
| `sessions.steer` | `POST /sessions/:id/steer` | yes | `text`. Placed after the current tool round. `{status: "steered" \| "started"}` |
| `sessions.interrupt` | `POST /sessions/:id/interrupt` | yes | Stops the run and withdraws its approvals. It also stops the tasks the chat's profile handed to other profiles, those it is waiting for and those in the background, on this machine or another (one that cannot be reached is tried again for about half a minute), so their answers never arrive and start another run; the chat gets a notice for each background one (`call` names it). It also cancels the chat's wake-ups (`wakeUps`). It also withdraws every message still queued behind the run: those never run, and their `requestId`s never get a turn, so clients should show them as not sent. `{interrupted}` |
| `sessions.stopTask` | `POST /sessions/:id/tasks/:call/stop` | yes | Stops one task the chat's profile handed to another profile, on this machine or another; `call` is the `delegate` call's tool item id. Nothing else in the chat stops. The chat gets a notice with that `call`. A task the profile was waiting for ends its call as failed, saying the owner stopped it, and the run goes on; one in the background never posts its answer. `{stopped: true}`; `not_found` when it is not being worked on (it finished, or was stopped). Feature `sessions.stopTask` |
| `sessions.cancelWakeUp` | `DELETE /sessions/:id/wakeups/:wakeId` | yes | Cancels one of the chat's pending wake-ups (an `id` from its `wakeUps`), so it never posts its note. `{cancelled: true}`; `not_found` when it is no longer pending (it fired, or was cancelled). Feature `wakeups` |
| `sessions.compact` | `POST /sessions/:id/compact` | yes | `instructions?`. `{started: true}`; how it went arrives as events, see Compaction |
| `sessions.usage` | `GET /sessions/:id/usage` | yes | `{usage}` |
| `sessions.context` | `GET /sessions/:id/context` | yes | `{parts: [{id, label, tokens}], used, max, percent, estimated, model}` |
| `sessions.suggestReply` | `POST /sessions/:id/suggestion` | yes | `{suggestion: {turnId, text} \| null}`: what the owner might send next, for the message box, after the reply that ended turn `turnId`. It answers once the model has (up to 45 s), so ask when the owner has the chat in front of them and drop the answer if the chat has moved on. The same turn gives every client the same suggestion, from one request. `null`: suggestions are off on the machine running the profile (`replySuggestions` in Gateway settings), the chat has no finished reply, something runs or waits for an answer in it, or the model has nothing to suggest or could not be asked. Only words: the owner sends them or does not. Feature `sessions.suggestReply` |
| `sessions.commands` | `GET /sessions/:id/commands` | yes | `{items: [{name, description, kind: "builtin" \| "skill", takesText, usage?, origin?}]}`. `new` is the client's own |
| `sessions.command` | `POST /sessions/:id/commands` | yes | `name`, `args?`. `{kind: "output", text}`, or `{kind: "prompt", text}` for a skill: send `text` as the next message |
| `sessions.toolResult` | `GET /sessions/:id/items/:itemId/result` | yes | A tool call's whole result: `{text, json?}` |
| `sessions.attach` | `POST /sessions/:id/attachments` | yes | The bytes as the body; `X-Filename` (URL-encoded) or `name`, and `kind?` (`image`, `pdf`, `file`; by default what the bytes are). Over the socket: `name`, `kind?`, `data` (base64). `{attachment}` |
| `sessions.detach` | `DELETE /sessions/:id/attachments/:attachmentId` | yes | Takes back an upload that has not gone with a message (its file is removed). `{withdrawn: true}`; `conflict` once sent |
| `sessions.spaces` | `GET /sessions/:id/spaces` | yes | `{spaces: [space]}`: the chat's profile's open spaces, oldest first. See Watching a space |
| `sessions.closeSpace` | `DELETE /sessions/:id/spaces/:space` | yes | `{}`: closes one of the chat's profile's spaces. See Watching a space |
| `sessions.viewSpace` | `POST /sessions/:id/spaces/:space/view` | yes | `control?` (boolean, default false). `{view: {path, expiresAt}}`. See Watching a space |
| `spaces.list` | `GET /spaces` | | `{spaces: [space & {profileId, lastUsedAt}], idleMinutes}`: every open space of this gateway's profiles, oldest first. See Every profile's spaces |
| `spaces.close` | `DELETE /spaces/:id` | | `{}` |
| `spaces.view` | `POST /spaces/:id/view` | | `control?`. `{view: {path, expiresAt}}`, as `sessions.viewSpace` |
| `reviews.list` | `GET /reviews` | | `outcome?`, `limit?` (100, at most 500). `{items: [Review], lastDay, active}`. See Permission reviews |
| `attachments.content` | `GET /sessions/:id/attachments/:attachmentId/content` | yes | The file's bytes with its type. Over the socket: `{name, mime, data}` (base64) |
| `rooms.list` | `GET /rooms` | | `includeDisbanded?`, `limit?`, `cursor?`. `{items: [Room], nextCursor}`, most recently active first |
| `rooms.create` | `POST /rooms` | | `name`, `members: [{profileId, handle?, displayName?, id?}]` (2-6 profiles, this gateway's or members'), `id?` (the same id again is the same room). `{room}` |
| `rooms.get` | `GET /rooms/:id` | | `{room}` |
| `rooms.send` | `POST /rooms/:id/messages` | | `text`, `threadId?` (`main`), `eventId?` (the same id again is the same message). `{event}` |
| `rooms.events` | `GET /rooms/:id/events` | | `afterSeq?` (0) or, with `rooms.history`, `threadId` and `beforeSeq?`. `limit?` (100, at most 500). `{items: [RoomEvent], latestSeq, hasMore}` plus `threads` and `active` on the initial thread page. See Group chats. |
| `rooms.disband` | `DELETE /rooms/:id` | | Stops the turn going and closes the room for good; its log and sessions stay. `{room}` |
| `bots.list` | `GET /bots` | | `{items: [Bot]}`, oldest first. See Bots (feature `bots`) |
| `bots.get` | `GET /bots/:id` | | `{bot}` |
| `bots.create` | `POST /bots` | | `profileId`, `name`, `role?`, `focus?`, `model?` (`"provider/id"`; null follows the profile), `intervalMinutes?` (60; 5 to 10080), `sources?` (default: the profile's own chats), `dailyTokens?` (5000000 when its model's provider is signed in to, 1000000 when it takes a key), `appearance?`, `reachOut?` (true), `mcpServers?`, `builtinTools?`, `canWrite?` (false), `backgroundWrite?` (false), `wakeLimit?` (5), `enabled?`. `{bot}`. Its first look is at once |
| `bots.update` | `PATCH /bots/:id` | | The same fields; `enabled: false` pauses (stopping a cycle going) and `true` resumes. `{bot}` |
| `bots.servers` | `GET /bot-servers` | | What a bot can be given: the MCP servers, `items: [{name, description, home, state, outside, toolCount, readable: [{name, description}], writable: [{name, description}]}]`, and the gateway's own tool groups, `builtin: [{name, label, description, changes, outside, readable: [name], writable: [name]}]` (features `bots.mcp`, `bots.write`; see Bots) |
| `bots.chat` | `POST /bots/:id/chat` | | The bot's one ongoing chat, made if there is none: `{session}`. From there it is an ordinary chat (`sessions.subscribe`, `sessions.submit`, `sessions.turns`, …) (feature `bots.chat`) |
| `bots.seen` | `POST /bots/:id/seen` | | The owner has the bot's chat open: `unread` becomes 0. `{bot}` |
| `bots.delete` | `DELETE /bots/:id` | | `{}`. Its chat, opportunities and history go with it; its profile is untouched |
| `bots.reflect` | `POST /bots/:id/reflect` | | A cycle now, ignoring the interval and running chats (also while paused). `{bot}`; `conflict` when one is going, its profile is gone or its daily budget is used |
| `bots.opportunities` | `GET /bots/:id/opportunities` | | `status?` (`open` default, `closed`, `all`), `limit?` (200). `{items: [Opportunity]}`: open ones by priority then latest change, closed ones latest first |
| `bots.opportunity` | `PATCH /bots/:id/opportunities/:opportunityId` | | `status?` (`active`: confirm, or reopen a closed one; `resolved`; `dismissed`), `feedback?` (`useful`, `not_useful`, null), `note?`. `{opportunity}`. Calling one useful confirms it; not useful closes it (`dismissed`), and reopening it clears that mark. The bot's next look learns from either |
| `bots.cycles` | `GET /bots/:id/cycles` | | `limit?` (50), `cursor?`. `{items: [Cycle], nextCursor}`, newest first |
| `bots.activity` | `GET /bots/:id/activity` | | `limit?` (100), `cursor?`. `{items: [Activity], nextCursor}`, newest first |
| `profiles.create` | `POST /profiles` | | `name`, `node?`, `cloneFrom?`, editor fields (see Profile settings). Clone copies settings and instructions, not name, default, display name, workspace, or SOUL file. `node`: a network member's name, to make the profile on that machine (with the fields members may set; no `cloneFrom`; needs its edit switch, as `profiles.update` does). `{profile}`; `null` for a profile not shared with the network on a member, which is not shared here |
| `profiles.update` | `PATCH /profiles/:id` | | Editor fields; `null` removes a setting. A member's profile takes only the fields its machine lets members change, and is changed there. `{profile}` |
| `profiles.delete` | `DELETE /profiles/:id` | | `{deleted: true}`; the default profile answers `conflict`. Its chats, memory and workspace stay |
| `profiles.settings` | `GET /profiles/:id/settings` | | What an editor needs: see Profile settings |
| `profiles.choices` | `GET /profile-choices` | | `node?` (a network member's name). What a new profile's editor needs for that machine (this gateway without `node`): see Profile settings |
| `profiles.skills` | `GET /profiles/:id/skills` | | `{items: [{name, description, source, active, usage}], toolGroupOn, allGlobal}` |
| `profiles.setSkill` | `PUT /profiles/:id/skills/:name` | | `enabled`. `{skill}` |
| `profiles.prompt` | `GET /profiles/:id/prompt` | | The system prompt in parts: `{prompt: {instructions, identity, groundRules, generated, addedRules, builtInGroundRules, tools, full}}` (`groundRules` is what the profile is told: the built-in rules, then `addedRules`) |
| `toolGroups.list` | `GET /tool-groups` | | `{items: [{name, label, description, tools}]}`. A profile's groups are its `toolGroups` (`profiles.update`) |
| `mcp.list` | `GET /mcp/servers` | | `profileId?`. `{items: [MCPServer], nextCursor, collisions}`; with `profileId` each has `enabledForProfile`. A member's profile: that machine's servers. With feature `mcp.shared`, the servers other machines share with that machine come after its own (see Shared MCP servers) |
| `mcp.get` | `GET /mcp/servers/:name` | | `profileId?`. `{server}` with its tools (`toolList`), the server's instructions and recent changes. A shared server's `name` is `<server>-<home>` |
| `mcp.create` | `POST /mcp/servers` | | `name`, settings (`share` too), `profileId?`. `{server}`. A credential header must be a `{{secret:NAME}}` reference |
| `mcp.update` | `PATCH /mcp/servers/:name` | | Settings (`null` removes one), `profileId?`. `{server}`. `share`: `"all"`, a list of machine names, or `null` to stop sharing. A shared server (one with `home`) answers `conflict` |
| `mcp.delete` | `DELETE /mcp/servers/:name` | | Removes it, and its tool group from every profile. `{deleted: true}`. A shared server answers `conflict` |
| `mcp.action` | `POST /mcp/servers/:name/:action` | | `test`: `{ok, error?, state, toolCount, tools}`; `reconnect`, `refresh`: `{ok: true, server}`. A shared server answers `conflict` |
| `mcp.setForProfile` | `PUT /mcp/servers/:name/profiles/:profileId` | | `enabled`: gives the profile the server's tools or takes them away. `{server}`. Works for a shared server too: it is this machine's setting |
| `mcp.signIn` | `POST /mcp/servers/:name/sign-in` | | `profileId?`. `{login}`: a new sign-in to a server that uses OAuth. `invalid_params` for a server that does not; `conflict` when one is already open (`details.open` is its id: join it) or four are open on that machine. Feature `mcp.oauth`. See MCP server sign-ins |
| `mcp.signInGet` | `GET /mcp/servers/:name/sign-in/:id` | | `profileId?`. `{login}` |
| `mcp.signInAnswer` | `POST /mcp/servers/:name/sign-in/:id/answer` | | `value`: the address of the page the browser ended on, `profileId?`. `{login}`. `invalid_params` for an address that is not this sign-in's (the prompt stays open); `conflict` when it is not waiting for an answer |
| `mcp.signInCancel` | `DELETE /mcp/servers/:name/sign-in/:id` | | `profileId?`. `{login}`; one that has already ended is answered unchanged |
| `mcp.signOut` | `DELETE /mcp/servers/:name/sign-in` | | `profileId?`. Deletes the server's tokens on its machine, asks the authorization server to forget them, cancels an open sign-in. `{signedOut: true}` |
| `gateway.settings` | `GET /gateway/settings` | | `node?`. See Gateway settings |
| `gateway.updateSettings` | `PATCH /gateway/settings` | | `node?`, the same fields (but `node`, `builtInGroundRules`, `keySet`), all optional. `{settings, restartNeeded}` |
| `gateway.reload` | `POST /gateway/reload` | | Re-reads config.yaml. `{added, removed, changed, restartNeeded}`. See Gateway upkeep |
| `gateway.connect` | `GET /gateway/connect` | | `{addresses: [{label, url}], tokenEnv}`: where another device can reach this gateway |
| `gateway.token` | `POST /gateway/token` | | `{token, newTokenAfterRestart}`: the token in force |
| `gateway.newToken` | `POST /gateway/token/new` | | `{token, tokenEnv, restartNeeded: true}`: a new token, in force after the next restart |
| `gateway.logs` | `GET /gateway/logs` | | `lines?` (200, at most 500). `{lines}`: what this process logged |
| `gateway.usage` | `GET /gateway/usage` | | `days?` (30, at most 366), `profileId?`. See Usage analytics |
| `keys.list` | `GET /keys` | | `{items: [{name, set, source, description, usedBy, hint, profileIds, forProfiles}]}`. Never a value. See Keys |
| `keys.set` | `PUT /keys/:name` | | `value`, `alsoOn?` (member names). `{key, restartNeeded, members: [{name, ok, error?}]}`. With `node` (a member's name), that member only: `{node, restartNeeded}`. The gateway's own token answers `not_allowed`. See Keys |
| `keys.delete` | `DELETE /keys/:name` | | `{key, restartNeeded}`. Taken from every profile and bot too |
| `keys.send` | `POST /keys/:name/send` | | `to` (member names). `{members: [{name, ok, error?}]}` |
| `keys.hint` | `POST /keys/:name/hint` | | `{hint}` |
| `keys.setProfiles` | `PUT /keys/:name/profiles` | | `profileIds?`, `botIds?` (this gateway's profiles and bots, at least one of the two; `[]` takes the key from all of them). `{key}`. See Keys for profiles and bots |
| `keys.setSites` | `PUT /keys/:name/sites` | | `sites`: where the key may be sent (`[]`: ask about each again). `{key}` |
| `projects.list` | `GET /projects` | | `cursor?`. Returns `{items: [Project], nextCursor}`, including archived projects |
| `projects.create` | `POST /projects` | | `name` and optional settings (see Projects). Returns `{project}` |
| `projects.update` | `PATCH /projects/:id` | | One or more settings. Returns `{project}` |
| `projects.delete` | `DELETE /projects/:id` | | Removes the project and its items, leaving all chats with their profiles. Returns `{deleted: true}` |
| `projects.save` | `POST /projects/:id/items` | | `kind`, `title`, `body`, `pinned?`, `itemId?` (replace an item in this project). Returns `{project}` |
| `projects.remove` | `DELETE /projects/:id/items/:itemId` | | Returns `{project}` |
| `sessions.projectContext` | socket only | only | Requests context for one relayed owner chat (see Projects) |
| `sessions.projectExcerpt` | socket only | only | Reads visible text from one relayed owner chat (see Projects) |
| `memory.list` | `GET /memory` | | `owner` (a profile's id, `shared:<space>` or `bot:<id>`), `q?` (search), `limit?` (at most 500). `{items: [Memory], nextCursor}`. See Memory |
| `memory.spaces` | `GET /memory/spaces` | | `{items: [{name, profiles}], nextCursor}`: the shared spaces, each with the ids of this gateway's profiles that use it |
| `memory.create` | `POST /memory` | | `owner`, `body`, `title?`, `pinned?`. `{memory}` |
| `memory.update` | `PATCH /memory/:id` | | `owner`, and any of `body`, `title`, `pinned`, `moveTo` (another owner it goes to). `{memory}` |
| `memory.delete` | `DELETE /memory/:id` | | `owner`. `{deleted: true, id}` |
| `network.get` | `GET /network` | | `{Network}`: this gateway, its members and the three switches. See Network |
| `network.update` | `PATCH /network` | | `managed`. `{Network}` |
| `network.invite` | `POST /network/invite` | | `url?`. `{code, expiresAt}`: a single-use join code, good for ten minutes |
| `network.preview` | `POST /network/preview` | | `code`. `{preview: {name, url, machines}}`: where a join code leads |
| `network.join` | `POST /network/join` | | `code`. `{Network}` |
| `network.leave` | `POST /network/leave` | | `{Network}` |
| `network.remove` | `DELETE /network/members/:name` | | `{Network}` |
| `network.rotate` | `POST /network/members/:name/rotate` | | A new pair key with that member. `{Network}` |
| `network.refresh` | `POST /network/refresh` | | Delivers what waits for members and asks each for its profiles. `{Network}` |
| `network.updateStatus` | `GET /network/software-update` | | `{update: Update \| null}`: the last update of every machine, going or ended. See Updating every machine (feature `network.softwareUpdate`) |
| `network.startUpdate` | `POST /network/software-update` | | Starts one. `{update}`. `conflict` while machines are being updated |
| `network.cancelUpdate` | `DELETE /network/software-update` | | Stops waiting for machines that are off or busy. `{update}`. `conflict` while one is updating |
| `logins.list` | `GET /logins` | | `node?`. `{providers: [LoginProvider]}`. See Provider sign-ins |
| `logins.start` | `POST /logins` | | `provider`, `node?`. `{login}`: a new sign-in. `invalid_params` for a provider that only takes a key; `conflict` when one is already open for it, or four are open on that machine |
| `logins.get` | `GET /logins/:id` | | `node?`. `{login}` |
| `logins.answer` | `POST /logins/:id/answer` | | `value` (text, may be empty), `node?`. `{login}`. `conflict` when it is not waiting for an answer; `invalid_params` for a choice that was not offered |
| `logins.cancel` | `DELETE /logins/:id` | | `node?`. `{login}`; one that has already ended is answered unchanged |
| `logins.logout` | `DELETE /logins/providers/:provider` | | `node?`. Removes the stored sign-in and cancels an open one. `{loggedOut: true}` |
| `jobs.list` | `GET /jobs` | | `profileId?`. `{items: [Job]}`: this gateway's tasks, then the network members' (see Scheduled tasks) |
| `jobs.get` | `GET /jobs/:id` | | `{job}` |
| `jobs.create` | `POST /jobs` | | `name`, `prompt`, `schedule` (`every 1h`, cron, `at …`), `profileId?`, `timezone?`, `notify?`, `deliver?`, `context?`, `mode?` (`ask`, `smart`, `yolo`, `null` for the profile's), `model?`, `skills?`, `enabled?`. `{job}`. With a member's `profileId` the task is made on that machine |
| `jobs.update` | `PATCH /jobs/:id` | | The same fields. `{job}`. A `profileId` on another machine than the task's is `invalid_params` |
| `jobs.delete` | `DELETE /jobs/:id` | | `{deleted: true, id}` |
| `jobs.runs` | `GET /jobs/:id/runs` | | `limit?` (20, at most 200). `{items: [Run]}`, newest first |
| `jobs.run` | `POST /jobs/:id/run` | | Starts a run now. `{run}` at once; `jobs.changed` follows. `conflict` while one is going |
| `jobs.pause`, `jobs.resume` | `POST /jobs/:id/pause`, `/resume` | | `{job}`. Resuming computes the next run from now |
| `files.list` | `GET /files` | | `path?` (absolute; none: one entry per profile's workspace). `{path, parent, items: [{name, path, isDirectory, size, modifiedAt, mime, profileId?}]}`. Read-only, inside the workspaces only |
| `files.content` | `GET /files/content` | | `path`. The bytes (base64 `{name, mime, data}` over the socket); at most 50 MB |
| `sessions.file` | `GET /sessions/:id/files/content` | yes | `path`, relative to the chat's profile's workspace or absolute inside it: a picture a reply names, also for a chat with a member's profile |
| `software.status` | `GET /software` | | `{version, commit, branch, behind, commits, lastCheck, previous, canUpdate, canRestart, reason, running}`. See Gateway upkeep |
| `pi.status` | `GET /pi` | | `{installed, pinned, latest, notesUrl, lastCheck, available, dismissed, notify, canUpdate, reason, runningActionId, lastActionId}`. See Pi updates |
| `pi.check` | `POST /pi/check` | | Asks npm now. The status, as `pi.status`; `not_available` when npm cannot be reached |
| `pi.dismiss` | `POST /pi/dismiss` | | `version`: stop reminding of that release (a newer one reminds again). The status |
| `actions.start` | `POST /actions` | | `kind`: `check`, `update`, `rollback`, `restart`, `doctor`, `piUpdate`. `{action}` |
| `actions.get` | `GET /actions/:id` | | `{action}`: `{id, kind, status: "running" \| "done" \| "failed", startedAt, finishedAt, exitCode, lines}`. An update, rollback, restart or Pi update that restarts stays `running` until the restarted gateway answers |
| `devices.register` | `POST /devices` | | `token` (the APNs device token, hex), `platform` (`ios`, `macos`), `environment` (`development`, `production`: the build's `aps-environment`), `bundleId`, `name?`. The same token again is the same device. `{device, pushEnabled}` |
| `devices.list` | `GET /devices` | | `{items: [Device], pushEnabled}` |
| `devices.delete` | `DELETE /devices/:id` | | `{deleted: true}` |
| `devices.test` | `POST /devices/:id/test` | | Sends a test notification. `{ok, error?}`; `not_available` without an APNs key |
| `presence.set` | socket only | | `chats`: the ids of the chats in front of the owner on this device now, empty for none. `{chats}`. See Presence |
| `approvals.list` | `GET /approvals` | yes | `sessionId?`. `{items: [Approval]}`, oldest first |
| `approvals.answer` | `POST /approvals/:id` | yes | `choice`: one of the request's `choices`; for a question or a secret request, `values` (with `choice` `answer`, which may be left out) or `choice: "dismiss"`. `{answered: true}`; `approval_not_found` when it is no longer waiting; `invalid_params` for values that don't fit the questions |
| `models.list` | `GET /models` | yes | `profileId?`. `{providers: [{id, name, models: [{id, name, reasoning, thinkingLevels, fast, input, contextWindow}]}], current: {provider, id}}` |

## Chats with a member's profile

A network member's profile (`kind: "member"`) chats like a local one: create the chat with its `profileId`, and use
the same operations. This gateway keeps the chat in its own list (title, pins, archive) and passes
everything else on to the member's machine, which runs it; ids in what comes back are this gateway's. The
member's approval requests are asked here, as `approval.requested` events like any other, with a
description that starts with `from <machine>:`. Uploads into such a chat are kept on the member.

- `mode` cannot be set for such a chat (`not_allowed`): its approvals are the member's.
- The profile's `thinking` and `fast` and the chat's `model`, `thinking` and `fast` are the member's: a change to one is
  checked and kept there, and the chat then reports what the member last said for it.
- When the link to the member drops, a followed chat gets `session.stale`: subscribe again.
- While the member is offline, calls about its chats answer `member_offline`; the chat list still shows
  them.

## Profiles

```json
{
  "id": "nasbot-beta", "name": "nasbot", "displayName": "NAS profile", "description": "…",
  "isDefault": false, "kind": "member", "node": {"id": "…", "name": "beta", "online": true},
  "model": {"provider": "openai", "id": "gpt-5.5"}, "thinking": "medium", "fast": false, "approvals": {"mode": "smart"},
  "toolGroups": [], "skillCount": 0, "audience": "network", "avatar": null
}
```

`kind` is `local` (this gateway's) or `member` (a network member's, `node` set). `audience` is who can use it
besides the owner: `me`, `profiles` (this machine's profiles) or `network` (also other machines' profiles, the default);
an edit takes `audience`. `toolGroups` and `skillCount` are a local profile's. `thinking` is one of
`off`, `minimal`, `low`, `medium`, `high`, `xhigh`. `fast` is whether its chats ask for fast answers (see Fast mode). `avatar` is reserved.

With feature `logins`, a local profile whose model's provider cannot be used also has
`signIn: {provider, name, reason, kind}` (absent otherwise): `provider` and `name` are the provider's id and
name, `reason` is `needs signing in again` (a renewal or a sign-in failed), `not signed in` (no sign-in and no
key) or `provider not available` (below). `kind` says what fixes it: `oauth` (the provider has a sign-in:
`logins.start`) or `key` (it only takes a key, `oauth: null` in `logins.list`: nothing expires, its key was
never set or was removed; set it under Keys, and show it as needing a key rather than a sign-in). The owner's
answers only: a network member never gets the field, and members' profiles are not marked (ask that machine with
`logins.list` and its `node`).

A profile's provider may not be on the gateway at all, and `name` is then the id unless the gateway knows better.
`logins.list` does not have such a provider, except a fetched model list's while its key is unset (see
Provider sign-ins). `kind` is `key` for all of these:

- Its key is declared (a fetched model list such as Neuralwatt's, or `models.json`) and not set: `not signed
  in`. A provider whose model list is fetched with its key is gone while that key is not set. `keys.list` has
  the key, unset, with `models: <provider id>` in `usedBy`.
- Its key is set and the model list is on its way: no `signIn`.
- Anything else: `provider not available`. The list could not be fetched with the key that is set, or nothing
  declares a provider by that id (a mistyped or removed one). No key is known to be missing, so show the
  reason rather than asking for a key.

## Sessions

```json
{
  "id": "20261022_101500_ab12cd", "profileId": "main", "kind": "chat", "title": "Plans", "preview": "…",
  "source": "app", "createdAt": 1761139200000, "lastActiveAt": 1761139260000, "messageCount": 4,
  "running": false, "archived": false, "pinned": true, "model": {"provider": "faux", "id": "faux-2"},
  "thinking": "low", "fast": false, "mode": null, "effectiveMode": "smart", "approvalsWaiting": 0,
  "parentId": null, "jobId": null,
  "projectId": null, "projectPrivate": false, "ephemeral": false, "context": true,
  "wakeUps": [{"id": "162", "at": 1761146400000, "note": "Read the logs again.", "setAt": 1761139260000}]
}
```

`kind`: `chat`, `job` (a scheduled task's runs), `delegate` (work another profile asked for), `room` (a profile's
session for a group chat). `model` and `thinking` are the chat's: its own when it chose them, else its
profile's. `mode` is the chat's own approval mode (`ask`, `smart`, `yolo`), set only by the owner and kept across
restarts, or `null` to follow its profile; `effectiveMode` is the one that applies (`mode`, else the profile's;
delegated work also runs no looser than the profiles it passed through, see Approvals). In YOLO the always-ask list and changes to the gateway
still ask, and the gateway's own files stay refused.

### Fast mode

Some models of OpenAI (with a key or a ChatGPT sign-in) and Anthropic answer faster for about twice the price;
`models.list` marks them `fast: true`. A profile's `fast` setting is what its chats follow, and `sessions.update` with
`fast` gives one chat its own choice, from its next model call. The session's `fast` is the choice that applies. It says
nothing about the model: on one without fast mode it has no effect, and it holds again when the chat moves back, so show the
switch only for a model marked `fast`.

A scheduled task's chat, a bot's chat and the work either hands on do not follow the profile: they are fast only when that
chat was set to be. (Work handed to a profile on another machine follows that profile.) When the provider will not run a request fast (a limit, or an account without it), the gateway sends it
at normal speed in the same turn, and does not ask that model for fast again for ten minutes. Costs include the surcharge.

`wakeUps` (feature `wakeups`) are the chat's pending wake-ups, soonest first; empty when there are none. A profile
sets one with its `wake_me` tool to be woken later in the same chat instead of waiting in a shell: at `at` its
`note` is posted into the chat as a message (`user.from` `{kind: "wake"}`, see Turns) and the profile carries on
from there. `setAt` is when it was set; both are Unix milliseconds. A wake-up is at most a day away. The list
changes with `session.updated`: when one is set, fires or is cancelled (`sessions.cancelWakeUp`, Stop, or the
profile itself). One set before the gateway restarts is pending again once the gateway is back. A wake-up with
`on` (`{server, events}`: an MCP server by the name profiles know it by, and kinds of event it reports) also fires as
soon as the server reports one of them; `at` is then the latest it fires.

`ephemeral` and `context` are the chat's quick-chat options (feature `sessions.quick`, below).

### Quick chats

The app marks a quick chat with `source: "quick"` and may give it two independent options on `sessions.create`;
all four combinations are valid.

**`ephemeral: true`: the chat is not kept.** It is for tidiness, not privacy: the transcript and uploads stay
on the gateway like a deleted chat's.

- It is reachable by id (`sessions.get`, `subscribe`, `submit`, `delete` and the rest) and listed nowhere:
  not in `sessions.list` (whatever the filters, even with an approval waiting; the approval itself is in
  `approvals.list`), not in the panel, usage analytics, a scheduled task's "latest chat", or a project.
- No other chat or profile sees it: it is not in later chats' recent-chats recap, `chat_search` or `chat_read`.
- Its profile is not given `remember`, `memory_update` or `forget`, so nothing is remembered from it. Reading
  memory follows `context`.
- It gets no title (neither the first line nor a generated one) and cannot be put in a project
  (`not_allowed`).
- Its `session.updated` events go only to sockets that follow it (`sessions.subscribe`), so another client
  never adds it to its list. Its per-chat events and the finished-turn push work as usual; `session.deleted`
  goes to every socket, like any chat's.
- Work its profile delegates to another profile is not kept either and has the same `context` (on another machine, one
  that has `sessions.quick`; an older one ignores both).
- **Keep:** `sessions.update {ephemeral: false}` makes it an ordinary chat from then on: listed, named from its
  first message if it has no title, and in later chats' recaps. Its profile gets the memory tools from its next
  turn; nothing is remembered from what came before. A kept chat cannot be made ephemeral again
  (`ephemeral: true` on it is `not_allowed`).
- An ephemeral chat idle for 24 hours (the app quit or crashed with it open) is deleted by the gateway, the
  ordinary way (`session.deleted`). A running one waits for its turn to end.

**`context: false`: memory off.** The profile starts fresh: none of the owner's memories (pinned or recalled,
shared spaces included) and none of their past chats reach it. Its prompt has no pinned memories and no recap,
and it is not given `recall`, `memory_list`, `chat_search`, `chat_read`, `remember`, `memory_update` or
`forget`. Its instructions, skills and other tools stay. `context` is set when the chat is created and does
not change: what a chat has seen cannot be taken back, and its prompt stays the same for the provider's prompt
cache. `sessions.update` with a different `context` is `invalid_params`. Such a chat cannot be in a project
(`not_allowed`).

With a member's profile both options travel with the chat and the member enforces them; Keep and delete reach it.
Creating such a chat with the profile of a member that does not list `sessions.quick` is refused with
`not_available` ("Update … first").

## Turns

A chat is a list of turns. A turn opens with each of the owner's messages and holds what the profile did in
answer, in order.

```json
{
  "id": "t42", "status": "complete", "startedAt": 1761139200000, "endedAt": 1761139211000,
  "user": {"content": [{"type": "text", "text": "How many?"}], "at": 1761139200000, "requestId": "6F1C…"},
  "items": [
    {"type": "reasoning", "id": "t42.1r", "text": "…", "at": 1761139200100},
    {"type": "text", "id": "t42.1t", "text": "Checking.", "at": 1761139200100},
    {"type": "tool", "id": "call_7", "name": "mcp__cal__list_events", "args": {"day": "today"}, "preview": "today",
     "status": "done", "isError": false, "startedAt": 1761139201000, "durationMs": 420,
     "result": {"text": "2 events", "truncated": false, "length": 8, "json": {"events": []}}},
    {"type": "text", "id": "t42.2t", "text": "There are two.", "at": 1761139202000}
  ],
  "usage": {"input": 1200, "output": 80, "cacheRead": 0, "cacheWrite": 0, "costUsd": 0.0012, "calls": 2}
}
```

- `status`: `running`, `complete`, `error` (with `error`), `interrupted`. `endedAt` is `null` while running,
  and for turns from before the gateway recorded run ends.
- `user` is `null` for a turn that only carries a notice (a scheduled task's result posted into the chat,
  a compaction marker). `user.requestId` is the `requestId` the message was submitted with (absent when it had
  none), in history and in `turn.started`, so the client that sent it knows its turn, even one that waited
  behind a run or started before a snapshot.
- `user.from` is set when the gateway posted the message for someone other than the owner; absent for the
  owner's own messages. `{kind: "delegate", profile, task, call, failed?}`: a profile's answer to a task this chat's
  profile handed it in the background (`delegate` with `wait: false`); `profile` is the profile's name as in the `delegate`
  call's `args.profile`, `task` what it was asked (up to 1000 characters), `call` the `delegate` call's tool item
  `id`, and `failed: true` when it could not finish, with the reason as the text. `{kind: "schedule", job,
  name}`: a scheduled task's run, with the task's prompt as the text. `{kind: "wake", id, note, setAt, server?}`: a
  wake-up the chat's profile set (`id` and `setAt` as in the session's `wakeUps`), with its note as the text;
  `server` is the MCP server whose event it was, when one woke the profile before the wake-up's time. The content is what was posted, without
  the line the model reads before it.
- Content blocks: `{type: "text", text}`, `{type: "attachment", attachment: {id, kind, name, pages?}}`
  (`kind`: `image`, `pdf`, `file`; `id` is `null` only when an old upload's file is gone).
- Items: `reasoning`, `text` (one reply part; a run with tool calls has several), `tool`, `card` (see
  Cards), `notice` (`{kind, text, at, call?, summary?}`; `kind` is `compaction`, see Compaction, or `notice`), `error`
  (`{message, at}`). A notice with `call` says that the
  background task handed over by that `delegate` call (the tool item's `id`) was stopped without an answer.
- A `text` item's `phase` is what the model said that reply part is, when its model says: `commentary` (a note on what
  it is doing, written while it works, such as "I'll read the thread first.") or `answer` (its reply to the owner). It
  is in `item.finished` and history, not in `item.started` (the label comes with the part's end). Absent when the
  model gives none; OpenAI's models give it (through the Responses API, also with a ChatGPT sign-in), others do not.
  A client may fold commentary into the run's activity once the turn has an answer; with no `phase`, show the part as
  it is.
- A `reasoning` or `text` item's `at` is when its model call began: the same in `item.started`, `item.finished`
  and history, so the time between two reply parts says how long the profile went without writing.
- A tool item's `status`: `running`, `done`, `failed`, `blocked` (refused: the owner denied it or a rule
  did; it never ran), `unknown` (the run ended before it reported). `durationMs` is `null` when it never
  ran. `result.text` is cut at the hello's `toolResultChars` (`truncated`, `length` say so;
  `sessions.toolResult` returns it all). `result.json` is structured data the tool returned beside its
  text, such as an MCP server's `structuredContent`; absent when there is none or it is over 256 KB.
- Ids: a turn's id stays the same live and in history, and so do its items' ids.

### Compaction

A long chat's earlier messages are summarized for the model, so it keeps room to work: when the owner asks
(`sessions.compact`, the `compact` command) or on its own as the context fills up, between runs or during one.
Nothing is removed from the chat; clients show where it happened and can offer the summary.

- A compaction that made a summary is a `notice` item of kind `compaction`: `text` says what happened and `summary`
  is the summary in Markdown. It is never a message of the owner's.
- While nothing runs it is a turn of its own (`user: null`, `complete`), sent live as one `turn.added`. During a run
  it is an item of that run's turn, sent live as its `item.finished`, and the reply carries on after it.
- `session.notice` of kind `compacting` says that one began, and `compacted` that it is over, whichever way: then the
  chat is no longer being compressed. The latter's `text` is empty, or says why a compaction the owner asked for made
  no summary (there was nothing to compress yet, or the model failed).

## Cards

A profile can show the owner a tool's result as a card. A tool that returns structured data (an MCP server's
`structuredContent`) keeps it in the tool item's `result.json`; whether the owner sees it as a card is the
profile's choice, made with its `show` tool, so a client draws a card only for a `card` item, not for every tool
item that has `result.json`. The model is told what was shown and does not repeat it. A card never ends the turn: the
profile goes on after it, with more work, more cards or its reply, so draw items in the order they come (usually the
reply's words below the card). A turn can also end on a card, when the profile has nothing to add. A result is offered to the
profile only when the app has a card for it, and the line that offers it names the card, for example
`(The owner can be shown this as a Weather card: show {from: "c1a2b3"})`. The card is the tool's own (MacBridge's
Calendar, Reminders, Contacts, Weather, Places, Travel time and MacBridge status; the map is `MCP_CARDS` in
`src/core/cards.ts`) or, for any other tool, one by the result's shape: **List** (an object with exactly one
top-level array, of at least one object, all with a string `id` and a string `title` or `name`; other keys may
hold anything) or **Facts** (an object of 1
to 30 values that are strings of at most 200 characters, finite numbers or booleans; `null` values do not
count). Any other result has no card and no line, so the profile writes it into its reply. A listing tool's result
whose lists are all empty (no events, no reminders, no scheduled tasks) has no card either: "you have none" reads
better in the reply. Where a card shows less than its name suggests, the line says so: a Page card shows the page's
title, summary and picture, not what the page says, so the profile puts the contents in words or in a card it builds.

The scheduler tools keep their result as structured data in the client API's own shapes (see Scheduled tasks), so
a card's `data` decodes with the types a client already has: `schedule_list` gives `{"jobs": [Job]}`,
`schedule_create`, `schedule_update` and `schedule_run` give `{"job": Job}`, `schedule_history` gives
`{"job": Job, "runs": [Run]}`. Their cards are "Scheduled tasks" (the list) and "Scheduled task".

`web_fetch` keeps `{"url", "status", "title"?, "description"?, "siteName"?, "image"?}`: the final address and
status, and, for an HTML page, what it says about itself (`<title>`, Open Graph tags, `meta description`; the picture
is an absolute http(s) address). Its card is "Page". A failed fetch keeps the data but gets no handle.

The profile picks the most specific card there is: the tool's own card (`show {from}` on a result whose line names it),
then the generic List or Facts card of a result's shape (also `from`), then a card it builds (`show {card}`: `weather`
for the conditions or forecast somewhere, `email` for a draft of one, `chart` for numbers, then `list`, `facts` or `links`), then `html` for a diagram or layout nothing else fits, else words
only. The gateway enforces one part: a built `list` or `links` card whose item titles repeat a result that offered
a handle (at least 2 titles, and at least half) is refused with the handle to use. `show` takes exactly one of
`from` and `card`. Fixtures: `turns-card.json` from `scripts/api-fixtures.ts` holds a result card, a `list`, a
`schedule_list` result card, a `chart`, an `html` card, an `image` card, a `space` card, a `weather` card and an `email` card; `space-view.json` is
that space's `sessions.viewSpace` answer.

```json
{"type": "card", "id": "call_show", "at": 1761139202000, "kind": "result",
 "caption": "Groceries: 2 reminders",
 "source": {"item": "call_reminders", "name": "mcp__bridge__reminders_list", "args": {"list": "Groceries"}},
 "data": {"reminders": [{"id": "r1", "title": "Milk", "completed": false}]}, "filtered": true}
```

- `kind: "result"` is a tool's structured result. A client decodes `data` by `source.name` (the tool that
  made it); `source.item` is that tool item's id and `source.args` its arguments. `data` may be narrowed by the
  profile to some of the items; then `filtered` is `true`, and counts or "more" flags in `data` describe the whole
  result, not the card (absent when the result is whole). `caption` is one line written by the profile: show it where the client cannot draw the
  card (an unknown `source.name`, a notification, an accessibility label).
- `kind: "weather"`, `"email"`, `"list"`, `"facts"`, `"links"`, `"chart"` and `"html"` are cards the profile built itself with `show {card}` from what it found (a
  search, a command, several sources). They have no `source`; `data` is the card, without its kind. Strings are
  trimmed and cut (titles at 200 characters, everything else at 500); addresses are http(s) only. Text fallback:
  the caption, as for every card.
  - `weather`: `{"place", "timeZone"?, "units": {"temperature", "windSpeed"?}, "current"?, "hourly"?, "daily"?,
    "alerts"?, "source"?}`: the conditions and forecast for a place, from any source (a weather site, an API, a
    search), so every profile can show weather, with or without MacBridge. At least one of `current`, `hourly` and
    `daily`. The field names are MacBridge's (`mac_weather_get`), so one decoder reads both; only `place` (MacBridge
    has a `location` object) and `source` (MacBridge's `attribution`) differ. `units.temperature` is `"°C"` or
    `"°F"`; `timeZone` an IANA name. `current`: `{"condition", "temperature", "feelsLike"?, "humidityPercent"?,
    "uvIndex"?, "wind"?: {"speed", "gust"?, "direction"?}, "isDaylight"?, "time"?}`. `hourly`: up to 48
    `{"time", "condition", "temperature", "precipitationChancePercent"?, "isDaylight"?}`. `daily`: up to 15
    `{"date", "condition", "high", "low", "precipitationChancePercent"?, "sunrise"?, "sunset"?}`. `alerts`: up to 5
    `{"summary", "severity"?, "detailsURL"?}`. `source`: `{"name", "url"?}`, to be credited with the data.
    `condition` is a few words ("Partly Cloudy", "Heavy Rain"). Times are RFC 3339 with an offset (the gateway turns
    a local time the profile gave into one, with `timeZone`), dates `YYYY-MM-DD`, percentages whole numbers from 0 to
    100, and a day's `high` is never below its `low`.
  - `email`: `{"to"?, "cc"?, "subject", "body", "reply"?}`: an email the profile wrote for the owner, who copies it and sends it
    from their own mail app: the gateway has no way to send one. `to` and `cc` are up to 20 strings each, a name with its address
    (`Dana Whitcomb <dana@example.com>`) or whichever the profile knows. `body` is plain text with its line breaks, at most 20,000
    characters. `reply` is `true` when it answers an email the owner received. Nothing of it is cut: what is too long is
    refused. A change the owner asks for in the chat comes back as a new card with the whole email.
  - `list`: `{"title", "subtitle"?, "items": [{"title", "detail"?, "url"?, "done"?}]}`, 1 to 50 items. `done`
    (a boolean) shows a check state; absent for a plain list.
  - `facts`: `{"title", "subtitle"?, "rows": [{"label", "value"}]}`, 1 to 30 rows.
  - `links`: `{"title", "items": [{"url", "title", "note"?}]}`, 1 to 12 links.
  - `chart`: `{"title", "subtitle"?, "type", "x": {"label"?, "kind"}, "y": {"label"?, "unit"?}, "series": [{"name",
    "points": [{"x", "y"}]}], "notes"?}`. `type`: `bar`, `line`, `area`, `point` or `pie` (a pie has exactly one
    series, a slice per point). `x.kind`: `category` (`x` is text), `date` (`x` is `YYYY-MM-DD` or an RFC 3339
    time) or `number` (`x` is a number). `y` is always a finite number. 1 to 6 series and at most 300 points in all.
  - `html`: `{"title"?, "html", "aspect"?}`: an HTML fragment (no `<html>` or `<head>`) of at most 64 KB with
    inline `<style>` and inline SVG, for a diagram, timeline or layout; `aspect` is width divided by height
    (0.2 to 5), a starting shape while the client lays it out. The gateway has already removed `<script>`,
    `<iframe>`, `<object>`, `<form>` (with their content), `<embed>`, `<link>`, `<meta>`, `<base>`, every `on*`
    attribute, `javascript:` addresses, and any `url()` or `src`/`href` that is not a `data:` address (a link keeps
    only http(s); SVG `#fragment` references stay). A fragment that is empty after that is refused. A client must
    still draw it with scripts off and no network, and may give it these CSS variables for the theme:
    `--nh-canvas --nh-surface --nh-text --nh-secondary --nh-accent --nh-stroke`.
- `kind: "image"` is a picture the profile shows the owner. It comes from a tool result that holds a picture (a
  desktop or browser screenshot, an MCP tool's image; `show {from}`), and then has a `source` like a `result` card,
  or from a picture file on the profile's machine (`show {card: {kind: "image", path}}`), and then has none.
  `data` is `{"attachment": {"id", "kind": "image", "name", "mime", "size"}}`: the picture is kept as an
  attachment of the chat (see Attachments), so open it with `attachments.content` and the chat's id. It counts
  as already sent, so `sessions.detach` refuses it. PNG, JPEG, GIF, WebP or BMP, up to the hello's `imageBytes`.
  In a member's chat the attachment is on that member, and `attachments.content` reaches it the same way.
- `kind: "question"` is a question the profile asked with its `ask` tool, and the owner's answers (see Questions).
  It has no `source`.
- `kind: "space"` is one of the profile's spaces (a disposable desktop) the owner can watch live and take control of,
  offered with the profile's `space_view` tool. `data` is `{"space": "s-1a2b"}`, the space's id, and nothing else: open it
  with `sessions.viewSpace` (see Watching a space). It has no `source`. The profile carries on after it, so it may sit
  anywhere in a turn.
- Future kinds may be added: skip a card whose `kind` you do not know (or show its caption).
- The card is a turn item of its own, placed where the profile's `show` call was, usually after the reply text. The
  `show` call is not also a tool item. A `show` call that fails stays a tool item (named `show`, `status`
  `failed`) with the reason in `result.text`. The same holds for `ask` and `space_view`.
- Live, a card arrives as `item.started` and `item.finished` back to back, both with the whole item, when the
  call finishes; no tool step for `show` is announced before it. Snapshots and `GET /sessions/:id/turns` hold the
  same item with the same `id`.
- Only gateways that list `cards` in `features` send `card` items.

## Watching a space

A profile's spaces are the profile's, not one chat's: every chat with the profile sees the same ones. With feature
`spaces.list`, `sessions.spaces` lists them and a followed chat gets `spaces.changed` with the whole list whenever
it changes, so a client can keep the profile's open spaces in view while it shows any of its chats and drop one the
moment it closes. A space is:

```json
{"id": "s-96a9", "openedAt": 1793134613958, "watching": 0, "controlling": 0}
```

- `openedAt` is milliseconds. `watching` counts the views showing it now, on any device; `controlling` counts
  those with `control` (while it is above 0 the profile can neither use nor look at the desktop and browser there).
- Ask for the list after subscribing and after each reconnect; the event then keeps it current. A profile has at most
  a few spaces at once (the gateway's per-profile limit).
- With feature `spaces.close`, `sessions.closeSpace` deletes one of them for good: the desktop and everything open
  in it, and any view of it. Ask the owner first. If the profile uses that space again it is told the owner closed it.
  `not_found` when it is already closed or not the chat's profile's.

A `space` card (see Cards) names a space the chat's profile has open, where the profile wanted the owner to look. `sessions.viewSpace` with the chat's id and the
space's id makes a view of it and answers `{view: {path, expiresAt}}`:

```json
{"view": {"path": "/spaces/view/tLFyVAD0KTFFCCTGQ93GAkxA/viewer/#ticket=…&clipboard=0", "expiresAt": 1793125639000}}
```

- `path` is relative to the gateway's address (the one the client already uses for the API, without `/api/v1`).
  Open the whole of it, fragment included, in a web view or browser: it is a web page that shows the space's
  desktop live. It needs no token; the path's key and the ticket in its fragment are the credential, so treat the
  path as a secret: never log it, keep it, or share it. Make a new view each time the owner opens one.
- `control: true` lets the owner's clicks, keys and clipboard reach the space (to sign in, solve a captcha, or
  help); without it the view only watches. Files and the microphone are always off. While a control view is
  showing, the profile can neither use nor look at that space's desktop and browser, and is told the owner has control; closing
  the view, or switching to a watch-only one, hands the space back.
- `expiresAt` (milliseconds) is when the view stops opening new connections, about 10 minutes on. A view already
  showing carries on. A view that drops after that ends; make a new one.
- While a view is open, the space is not deleted as unused. The profile's own `space_close` and the gateway stopping
  still delete it; the page then shows that it ended, and `sessions.viewSpace` answers `not_found`.
- A chat with a member's profile works the same: the view is made on the member and served through this gateway, so
  the client only ever reaches the gateway it is connected to.
- The page comes from inside the space and runs sandboxed (an opaque origin): it cannot read the client's cookies
  or reach the gateway's other routes. A client that embeds it should not give it any other access either.
- Errors: `not_found` (the space is closed, or is not the chat's profile's), `not_available` (spaces are not set up on
  the machine that runs the profile), `member_offline`.

### Every profile's spaces

With feature `spaces.all` (`spaces.list` above is the chat's list), the owner sees the open spaces of all of
this gateway's profiles at once, without a chat: `spaces.list` answers `{spaces, idleMinutes}`, each space as above
with `profileId` and `lastUsedAt` (milliseconds). A space unused for `idleMinutes` is deleted, unless something
runs in it or a view of it is open. `spaces.close` and `spaces.view` take the space's `id` and work as
`sessions.closeSpace` and `sessions.viewSpace` do (ask the owner before closing; `not_found` once it is closed,
`not_available` when spaces are not set up here). A member's profiles' spaces are on its machine and are not listed
here. There is no event for this list: ask again while it is shown (a followed chat of the profile still gets
`spaces.changed`).

## Permission reviews

With feature `reviews`, `reviews.list` answers what the permission review (Jev) decided about calls the
approval guard would have asked the owner about, on this gateway:

```json
{"items": [{"id": 41, "at": 1761139200000, "sessionId": "…", "callSessionId": "…", "profileId": "ops",
   "tool": "bash", "command": "rm -r /tmp/build", "reasons": "recursive delete", "outcome": "asked",
   "pAllow": 0.21, "pDeny": 0.79, "confidence": 0.7, "detail": "…", "elapsedMs": 900,
   "ownerChoice": "deny"}],
 "lastDay": {"autoAllowed": 12, "asked": 2, "unavailable": 0}, "active": true}
```

- Newest first. `outcome`: `auto_allowed` (it ran without asking), `asked` (sent to the owner) or
  `unavailable` (no answer from the review, so the owner was asked). The `outcome` parameter keeps only one.
- `sessionId` is the chat where the owner answers (as on an approval), `callSessionId` the session the call ran
  in; either may since have been deleted. `reasons` is why the guard would have asked, `detail` the review's own
  line. `pAllow`, `pDeny` and `confidence` are `null` when it gave none. `ownerChoice` (`once`, `chat`,
  `deny`; older rows may say `session` or `always`) is `null` until the owner answered, and always for
  `auto_allowed`.
- `lastDay` counts the last 24 hours. `active` is whether the review runs now (turned on and its key set; see
  Gateway settings, `review`).

## Questions

When a profile needs the owner's choice before going on, it asks with its `ask` tool instead of listing options in
its reply. The run waits for the answer, on the same path approvals take: the question is a pending request
(`kind: "question"`, see Approvals) with the same events, the same listing in `GET /approvals` and the
snapshot, the same withdrawal on stop, and a notification. The answer is the `ask` call's result and the profile
carries on in the same turn.

```json
{"id": "q1w2e3r4t5y6", "sessionId": "…", "profileId": "main", "kind": "question", "toolName": "ask",
 "description": "Dinner plans", "caption": "Dinner plans", "choices": ["answer", "dismiss"],
 "questions": [
   {"id": "cuisine", "prompt": "Which cuisine?", "kind": "single", "other": true,
    "options": [{"id": "thai", "label": "Thai"}, {"id": "pizza", "label": "Pizza", "detail": "the place on Main St"}]},
   {"id": "time", "prompt": "What time?", "kind": "text"}],
 "createdAt": 1761139200000, "toolCallId": "call_ask", "callSessionId": "…"}
```

- Up to 4 questions. `kind`: `single` (one option), `multiple` (any of them), `text` (a short answer).
  `options`: 2 to 8 `{id, label, detail?}`, for `single` and `multiple`. `other: true` also takes an answer in
  the owner's own words.
- **Answering:** `approvals.answer {id, values}`, `values` by question id: an option id for `single`, a list
  of option ids for `multiple`, text for `text`. Where `other` is true, a string that is not an option id is the
  owner's own words (one per question). Questions may be left out, but at least one is answered. Text is
  trimmed and kept to 2,000 characters. A wrong shape is refused with `invalid_params` and a plain message,
  and the question keeps waiting. `approvals.answer {id, choice: "dismiss"}` declines. The first answer wins;
  a second device gets `approval_not_found`.
- **A typed reply answers too.** `sessions.submit` with words and no attachments while a question waits in that
  chat answers the oldest one there, as text: for the first `text` question, else the first with `other`, else
  the first question. It answers `{status: "answered", approvalId}`; the words are the answer, not a new turn. A message sent
  again with the `requestId` of one that is still open here is not an answer.
- **Timeout:** `defaults.questionTimeoutS` (a day unless set; see Gateway settings). In a scheduled task's
  run it waits at most until the task's next occurrence. A question nobody answers ends unanswered.
- `approval.resolved` for a question has `choice` `answer` or `dismiss` and `reason` `answered`, `timeout` or
  `cancelled` (the run was stopped).
- **The card:** while it waits, the request is the card; the `ask` call is not announced as a tool item. Once it
  ends, the call is a `card` item of kind `question`, live (`item.started` and `item.finished` back to back) and
  in history, where the call was:

```json
{"type": "card", "id": "call_ask", "at": 1761139260000, "kind": "question", "caption": "Dinner plans",
 "data": {"questions": [{"id": "cuisine", …}, {"id": "time", …}], "answers": {"cuisine": "thai", "time": "7:30"}}}
```

  `answers` is `null` when it was dismissed, timed out or withdrawn. An `ask` call the gateway refused (a
  malformed question) stays a tool item named `ask` with `status` `failed`.
- A member's profile's question in a chat run through this gateway is asked here like its approvals, with
  `description` saying which machine it came from, and the answer goes back. A delegated profile's question is
  asked in the chat the work started in.
- Where cards are not drawn (a notification, a transcript), a question reads as its caption and its questions.
- Only gateways that list `questions` in `features` ask questions.

## Secret requests

When a profile needs a password, one-time code or other secret only the owner has, it asks with `request_secret` (to use on a
site) or `run_with_secret` (for one shell command). The owner fills it in on a private card; the value goes to the gateway, and
the profile never sees it. The request waits on the path questions take (`kind: "secret"`, see Approvals): the same events,
listing, snapshot, notification, withdrawal on stop, timeout and forwarding between machines.

```json
{"id": "s1e2c3r4e5t6", "sessionId": "…", "profileId": "main", "kind": "secret", "toolName": "request_secret",
 "description": "Sign in to Example", "caption": "Sign in to Example", "reason": "To download your December invoice.",
 "fields": [
   {"name": "username", "label": "Email or username", "hidden": false},
   {"name": "password", "label": "Password", "hidden": true},
   {"name": "code", "label": "One-time code", "hidden": true, "placeholder": "6 digits"}],
 "use": {"type": "site", "site": "https://example.com", "minutes": 30},
 "choices": ["answer", "dismiss"], "createdAt": 1761139200000, "toolCallId": "call_secret", "callSessionId": "…"}
```

- **`use`** is what the values are for. The gateway holds the profile to it, so it is what the owner decides on. `caption`,
  `reason` and the labels are the profile's own words; a client shows them as such and never lets them stand in for `use`.
  - `{type: "site", site, minutes}`: a site (scheme, host and port). The gateway fills the values in there and nowhere else, for
    this chat, for `minutes` minutes. A site that is not `https` starts with `http://`: worth pointing out.
  - `{type: "space", space, site, minutes, notice}`: that site, in the browser of that one of the profile's spaces (see Watching a space) and
    nowhere else. `notice` is the gateway's own sentence ("This profile controls the space and could read your password or reuse your login. Use a
    limited or temporary account when possible."). A client shows it whole, before the fields, and names the space: there the password is kept
    from the model but not out of the profile's reach, so nothing on the card may say that the profile cannot see it.
  - `{type: "command", command, machine, warning?}`: a shell command, whole, and the machine it runs on. Filling the card in runs it once, at
    once, with each value in the environment variable of its field's name; nothing is kept. **The card is also the command's
    approval**, in every mode: no other card asks. `warning` is there when it is on the always-ask list and says what the command can do, worded to
    follow "this command can" ("shut down or reboot the machine"; several are joined with "; "). The command can do anything with what it is given, so a client shows all of it (up to 4,000 characters, several lines).
  - Another `type` is a newer gateway's: a client that does not know it says so and offers only to decline. An older gateway declines it for its owner.
- **`fields`:** 1 to 5 `{name, label, hidden, placeholder?}`. `hidden: true` is typed out of sight. `hidden: false` (a username) shows
  while it is typed, and the profile may see it on the page or in the command's output: say so on the field.
- **Answering:** `approvals.answer {id, values}`, `values` by field name: a string for every field, one line, at most 4,096
  characters, taken exactly as typed. A missing or extra one is refused with `invalid_params` and a message that never quotes a value,
  and the request keeps waiting. `{id, choice: "dismiss"}` declines. The first answer wins; a second device gets `approval_not_found`.
- **A typed reply is not an answer.** `sessions.submit` in that chat sets the request aside (`approval.resolved` with `dismiss`, `answered`)
  and the message goes on as usual, so a client keeps the card's fields apart from the message field.
- **A client keeps the values nowhere:** not in a draft, a log, the pasteboard or a restored state, and clears the fields when the
  request is answered or withdrawn. No event, listing, snapshot, turn or notification ever carries one. The gateway's answer is `{answered: true}`.
- `approval.resolved` has `choice` `answer` or `dismiss` and `reason` as for a question.
- The call stays an ordinary tool item named `request_secret` or `run_with_secret`, running while it waits; `toolCallId` places the card
  beside it, for a member's profile's chat too. Its result says what the profile was told, or the command's output with the values removed.
  `result.json` says what became of it: `{answered: true}`, or `{answered: false, reason}` with `reason` `dismissed`, `replied` (set aside by a
  message), `timeout` or `cancelled`. For a command also `ran`, and `exitCode` when it ran: `null` when it was stopped at its time limit or failed
  without one (a lost connection, where it may not have started). A call that failed before it was asked, or was cut off by a restart, has no `json`.
- `use` is always exactly what the gateway holds the profile to. A site or command with a known password or key in it, which would be hidden from
  clients, is refused before it is asked. When the gateway learns such a secret while a request waits, filling it in is `invalid_params`. It can then be declined, which
  tells the profile not to ask again, or set aside by a message in the chat, after which the profile may ask again.
- After a restart the request is asked again under a new id. A command that had started is not run again.
- The notification is a question's (`kind: "question"`, `NH_QUESTION`): no actions, and tapping it opens the chat.
- From a member's profile, `description` says which machine it came from, and `use.machine` where a command runs.
- Only gateways that list `secret.requests` in `features` send these.

## Following a chat

Over the socket, `sessions.subscribe {id}` answers with the chat's state and starts its live events:

```json
{"session": {…}, "seq": 41, "turns": {"items": [Turn], "nextCursor": null}, "approvals": [Approval], "waiting": [{"requestId": "…", "mode": "queued"}]}
```

`waiting` lists the messages sent into this chat that are still queued, not yet part of a turn, in queue order: `requestId` is the one the message's turn will name (the original, also for a queued message turned into a steer), `mode` is `queued` (follow-up) or `steer`. An edited message includes `editedText`, its redacted words without attachment contents, so a reconnect recovers an edit whose answer was lost. Messages sent without a `requestId` are not listed. Empty when none. A message leaves the list when its turn starts (or when Stop withdraws it); the `replay` answer carries `waiting` too.

The running turn (if any) is in `turns` with what has streamed so far. Events of this chat carry `seq`; an
event with a `seq` at or below the snapshot's is already in it and must be skipped (one can arrive just
before the reply). `seq` only grows, with gaps. `sessions.submit` over a socket also subscribes it.

After a reconnect, subscribe again. With feature `events.replay`, pass the last `seq` the client applied as
`afterSeq`: when the gateway still has every event after it, the answer is
`{session, seq, replay: [events], approvals, waiting}`, the missed events in order, and live events continue after
them. Otherwise (too long away, or the hello's `bootId` changed: then do not pass `afterSeq` at all) the
answer is the snapshot above, which replaces what the client holds. A gateway keeps a chat's latest 2,000
events for 5 minutes after its last follower leaves.

## Events

A followed chat's events (with `sessionId` and `seq`):

| Event | Data |
|---|---|
| `turn.started` | `{turn}`, its `items` empty |
| `item.started` | `{turnId, item}`: a reply part, reasoning or tool call begins (a tool call when the model asks for it); a `card` item arrives whole, followed at once by its `item.finished` |
| `item.delta` | `{turnId, itemId, field, text}`: append `text` to the item's `field` (`text` for replies and reasoning, `output` for a running tool's output) |
| `item.updated` | `{turnId, item}`: the whole item, replacing it (a tool call starting to run) |
| `item.finished` | `{turnId, item}`: the whole finished item |
| `turn.finished` | `{turnId, status, endedAt, error?, usage?}` |
| `turn.added` | `{turn}`: a whole, finished turn that had no run (a compaction while the chat was idle). It can arrive just before a running turn's `turn.finished`, and belongs after that turn |
| `usage.updated` | `{usage}` |
| `session.notice` | `{kind: "compacting" \| "compacted" \| "notice", text, call?}`; `call` as on a notice item; the first two under Compaction |
| `session.stale` | `{}`: events of this chat may have been missed (a member's link dropped); subscribe again |
| `spaces.changed` | `{spaces: [space]}`: the chat's profile's open spaces, the whole list, after one opened or closed or a view of one opened or closed (feature `spaces.list`) |

Every owner socket also gets, without subscribing:

| Event | Data |
|---|---|
| `session.updated` | `{session}`: a chat's row changed (title, a run starting or ending, pins, settings, project assignment or privacy, its `wakeUps`). For an ephemeral chat, only to sockets that follow it (see Quick chats) |
| `session.deleted` | `{id, profileId}` |
| `sessions.changed` | `{profileId}`: several of a profile's chats may have changed; list them again |
| `approval.requested` | `{approval}` |
| `approval.resolved` | `{id, sessionId, choice, reason}`: `reason` is `answered` (on any device), `timeout` or `cancelled` (interrupt); a question's `choice` is `answer` or `dismiss` |
| `jobs.changed` | `{}` |
| `projects.changed` | `{}` for the owner when project settings, notes or files change or a project is created or deleted. Reload the catalogue |
| `profiles.changed` | `{}`: profiles' settings changed, or a member machine's list of profiles did; list them again |
| `logins.changed` | `{provider}`: a provider on this gateway changed: signed in or out, a sign-in or renewal failed, it works again, a key it reads was set, replaced or removed, or its models appeared with a new key or could not be fetched; list sign-ins and profiles again (their `signIn`). Not sent for a member's sign-ins or keys (feature `logins`) |
| `mcp.changed` | `{name}`: an MCP server on this gateway signed in or out, a sign-in opened, showed its link, asked for the pasted address or ended, a renewal was refused, or its connection state changed; read the server again (`mcp.get`, `mcp.list`). Owner only. Not sent for a member's servers: read them again when a sign-in you ran there ends (feature `mcp.oauth`). For a server shared with this machine, `name` is its local name (`<server>-<home>`): its list, tools or state changed (feature `mcp.shared`) |
| `pi.changed` | `{}`: a newer Pi was found, a release was dismissed, or a Pi update started or ended; read `pi.status` again (feature `pi.updates`) |
| `room.updated` | `{room}`: a group chat was created or disbanded |
| `bot.updated` | `{bot}`: a persistent bot was made, its settings or state changed, or its opportunities or history did; read its open views again |
| `bot.deleted` | `{id}` |
| `room.event` | `{roomId, event}`: a group chat filed an event in its log |

A member's socket gets the approval events of the chats it started, and their `session.updated`.

## Attachments

Upload first, then name the uploads in the message:

```
POST /api/v1/sessions/<id>/attachments      (body: the bytes; X-Filename: IMG_0042.jpg)
→ {"attachment": {"id": "a3f9…", "kind": "image", "name": "IMG_0042.jpg", "mime": "image/jpeg", "size": 81234, "sent": false}}

POST /api/v1/sessions/<id>/submit
{"content": [{"type": "text", "text": "What is this?"}, {"type": "attachment", "id": "a3f9…"}], "requestId": "…"}
```

- Pictures: PNG, JPEG, GIF, WebP or BMP, up to the hello's `imageBytes`. The name's extension follows what
  the bytes are. A picture of another kind (HEIC, TIFF) is kept as a file unless `kind: "image"` is asked
  for, which answers `unsupported_media`; convert it first to let the model see it.
- PDFs: up to `fileBytes`; the first 25 pages are shown to the model as pictures when the gateway can render
  them (`pages` says how many).
- Other files: up to `fileBytes`; a text file's contents go to the model with the message, any other file
  as a note saying where it is.
- An upload belongs to its chat. It can go with more than one message; until it has gone with one,
  `sessions.detach` takes it back. Uploads are kept in the profile's workspace `uploads/` folder.
- Attachments also come from the profile: a picture it shows the owner is kept as an attachment of the chat and
  named by an `image` card (see Cards). It is already sent, so it can't be taken back.
- In a turn, `user.content` names each attachment by id; `attachments.content` (with the chat's id) opens
  it. Chats from before
  uploads had ids get one when their history is read, if the file is still there.

## Group chats

A room is 2-6 profiles and one ordered log. The owner's message is answered by the profiles it @mentions (all of
them when it mentions none, `@all`, `@everyone`), one at a time, then up to two more rounds for profiles another
profile @mentioned; a profile may pass. At most 3 rounds and 10 profile messages answer one message. A member machine's
profile answers on its own machine.

```json
{"id": "room-abc123", "name": "Main, Ops", "members": [{"id": "main", "profileId": "main", "handle": "main", "displayName": "Main"}],
 "createdAt": 1761139200000, "updatedAt": 1761139260000, "disbandedAt": null, "latestSeq": 8}
```

A log event: `{roomId, seq, id, kind, actor: {kind, id}, data, at}`. Kinds: `message.user` (`{text,
threadId}`), `turn.started` (`{memberId, turnId, threadId, discussionEventId, roundIndex, …}`),
`message.member` (`{text, memberId, turnId, threadId, discussionEventId}`), `turn.settled` (`{turnId,
messageEventId, passed}`), `turn.failed` (`{turnId, threadId, memberId, error, …}`), `room.activity` (`{status: "settled" |
"bounded" | …, threadId, discussionEventId, memberId?}`, for example a profile waiting for an approval in its own
room session), `room.disbanded`. Each new event is pushed to owner sockets as `room.event`; `rooms.events`
reads the log from any `seq`. Only the owner can read it.

Without `threadId`, `afterSeq` returns the next events across all threads, including starts and settlements, in
ascending sequence order. Use this mode to replay a gap in live events. `hasMore` means newer log events remain.

Gateways advertising `rooms.history` also accept `threadId` (for example `main`). This selects display history.
Omit `afterSeq`. The newest `limit` display events are returned oldest first. For an earlier page, pass the oldest
displayed `seq` as `beforeSeq` (exclusive). `hasMore` means older display events remain in that thread. Every item
is a normal room event. Display events are `message.user`, `message.member`, `turn.failed`, and `room.activity`
with a nonempty status other than `settled`. A `room.disbanded` event belongs to every thread.

With `threadId` and no `beforeSeq`, the response also contains two arrays, even when empty. Both describe the
whole room at `latestSeq`, the highest sequence in the room log, including events outside the page.

- `threads` contains `{id, messages, lastActive}` for each thread with messages. The count includes user and
  member messages. `lastActive` is their maximum timestamp in milliseconds.
- `active` contains currently open `turn.started` events and the latest outstanding approval, question or
  secret request notice (`room.activity`) for each, in sequence order. It is empty after disbanding.

Seed counts and live state from these arrays. Use `items` only for display, including when paging back.
Apply live events strictly after the initial snapshot's `latestSeq`. An older page's watermark records when
it was read and must not advance the client's live cursor.

## Bots

A bot is a standing assistant made from a profile (`docs/PERSISTENT-BOTS.md`). It reads along in the chats it may read,
keeps a list of **opportunities** (things it could help with), and talks with the owner in **one ongoing chat**. That
chat is how to use a bot; the list and the history are behind it. A bot never acts: its tools only read and keep its
own list. It inherits its profile's model (unless it has its own), thinking level, instructions and memory, read only.
Bots are per gateway.

```json
{"id": "pip-1b5d46", "name": "Pip", "role": "Personal assistant", "focus": "Travel, documents and deadlines",
 "profileId": "main", "model": null, "effectiveModel": "faux/faux-1", "intervalMinutes": 60, "enabled": true,
 "state": "sleeping", "statusText": "Next look at 14:10.", "sources": [{"kind": "chats", "profileIds": ["main"]}],
 "dailyTokens": 1000000, "appearance": {"hue": 200, "shape": 1, "eyes": "round"}, "notes": "Watching the June trip.",
 "chatId": "20261221_164117_be1975", "reachOut": true, "unread": 1,
 "openOpportunities": 1, "lastActivityAt": 1797876708130, "lastCycleAt": 1797876708130, "lastCheckedAt": 1797876708130,
 "nextRunAt": 1797880308130, "lastError": null, "failures": 0,
 "usage24h": {"inputTokens": 2038, "outputTokens": 124, "costUsd": 0, "cycles": 1}, "createdAt": 1797876707000, "updatedAt": 1797876707000}
```

**The chat** (`chatId`) is a session of `kind: "bot"` with `botId` set, titled with the bot's name and left out of
`sessions.list`. It never starts over by itself: older messages are compacted like any long chat's. Deleting the session
clears the conversation, and `bots.chat` makes a new one. Its background looks run in a session of kind `bot-work`, also
unlisted, which a client has no reason to show. `chatId` is null only until the chat is made: call `bots.chat`.

**When the bot writes first**, its turn has `user.from: {kind: "bot", bot}`. That message is the bot's own note to
itself, not something anyone said: show the turn without it, so the reply stands as the bot's message. The reply is
notified like any finished turn, with the bot's name as the title and `botId` beside `sessionId` in the push payload.
`unread` counts the times it wrote first since `bots.seen`; call that while the chat is on screen. `reachOut: false`
stops it from writing first; what it finds can still come up in its answer the next time the owner writes. It writes first at most 12
times in 24 hours.

**Cards** a bot can show, besides text: `opportunity`, `data: {botId, opportunityId, title, description, nextAction,
priority}` (as it was when shown; read the current one from `bots.opportunities`, and act with `bots.opportunity`), and
`handoff`, `data: {botId, profileId, profileName, message}`: an offer to give something to a profile, which has the tools.
Open a new chat with that profile with `message` as the draft; nothing is sent until the owner sends it.

- `state`: `paused`, `sleeping` (waiting for its next look), `observing` (checking what is new), `reflecting` (its model
  is looking through the chats) or `error` (its profile was removed, or three looks in a row failed); `statusText` says it
  in words, including a reached daily budget or a wait for running chats. `nextRunAt` is null while paused. The chat works
  in every state; only the background looks stop.
- `replying`: it is answering in its chat now, whoever or whatever started that; `bot.updated` says when it begins and ends.
  `state` is about its background looks.
- `sources`: today only `{kind: "chats", profileIds}`: the owner's chats with those profiles of this gateway, as Recent
  chats chooses them (no scheduled tasks, delegated work, group chats, archived, quick or project chats, chats with a
  member's profile or work a member started), never a chat with memory off.
- **What it may change** (feature `bots.write`): three switches, all off for a new bot. `canWrite`: it may make changes at all. Each
  server's and tool group's own `write`: with that one. `backgroundWrite`: also in its background looks; without it a look
  only reads, and suggests what it would do. Its chat is never the background, also when a wake-up it set there (`wake_me`)
  goes off; `wakeLimit` (0 to 20) is how often in a row that may happen before the owner writes. What is allowed here then
  meets the usual approvals, in the mode of the bot's chat (`sessions.update` `mode`; `smart` when none is set, whatever its
  profile's mode is). A look's request is asked in the bot's chat, for 45 minutes at most. A bot's
  request never offers `chat`: its chat does not end, so that would be for good.
- `mcpServers` (feature `bots.mcp`): the MCP servers it has, none by default: `[{name, write, description, home, state,
  problem}]`. Send `[{name, write?}]` for the whole list. It gets every tool of a server that is marked read-only (`readable`),
  and with `write` every other one too (`writable`: a tool without a mark counts as making changes). Any server of the gateway
  will do, whether or not the bot's profile has it. One that is `outside` the owner's network needs `allowOutside: true` when
  it is turned on, after asking the owner: what the bot sends there leaves their machines, and it reads their chats; without
  it the answer is `invalid_params`. `problem` says in words why a server cannot be used now (removed, turned off, its
  address changed, nothing it may use), else null; the setting stays. `sources` does not touch this list.
- `builtinTools`: the gateway's own tool groups it has (`shell`, `files`, `web`, …), the same way: `[{name, write}]`. Without `write`
  it can still look: read a file, open a page, run a shell line in which every command only reads. One that is `outside`
  (it can reach other addresses) needs `allowOutside: true` too. In `bots.servers`, `description` says what a group is for and, where it is
  not plain from that, `changes` what `write` adds to it (null for most): with `memory`, saving to its own memory or its profile's.
- `nextLook`: the soonest look the bot set itself, `{at, reason, rest}`, or null. Its usual looks go on beside it. `statusText`
  says it too when it is the next one. The bot can take it back. `rest` is always false: a bot cannot skip its usual looks any more
  (2026-12-23), and the field stays only for apps that need it to read a bot.
- `appearance`: `hue` 0-359, `shape` 0-3, `eyes` `round`, `sleepy` or `bright`; when not given, a hue far from the other
  bots' is picked, with a shape and eyes of its own.
- `notes`: the bot's own notes (at most 8000 characters), which it keeps up to date, also when the owner tells it something in the chat.
- No model call happens when nothing is new: no new messages, no item due, nothing the owner marked, no look it set itself. A
  bot with MCP servers looks every time, and at once when it is given another. `dailyTokens` caps the background looks' tokens per rolling 24 hours (cache
  reads not counted, checked at each step); the chat is not capped.

An opportunity: `{id, botId, title, description, relevance, nextAction, priority: low|medium|high, status, evidence:
[{ref, sessionId, title, quote, at}], reviewAt, expiresAt, feedback: {rating, note, at} | null, mergedInto, toldAt,
closedReason, createdAt, updatedAt, closedAt}`. `status` is `discovered`, then `active` (confirmed by more evidence or
by the owner), then `resolved`, `dismissed` or `expired`; one merged into another is `resolved` with `mergedInto`.
Evidence quotes a message the bot read; `sessionId` opens that chat (null for what an MCP server said, where `title` is the server's name, and for what the owner said in the bot's own chat). `toldAt` is
when the bot last wrote to the owner about it. Only the owner dismisses or reopens, by hand or by telling the bot.

A cycle is one background look: `{id, trigger: schedule|manual, status: running|ok|failed|cancelled|interrupted,
startedAt, finishedAt, chats, steps, servers, created, updated, closed, summary, model, usage: {inputTokens, outputTokens,
costUsd}, error}`: `chats` had something new, `steps` are its tool calls, `servers` the MCP servers it read (names). An activity line: `{id, at, kind, text,
opportunityId, cycleId}`, `kind` one of `created`, `cycle`, `nothing`, `opportunity.created`, `opportunity.updated`,
`opportunity.closed`, `feedback`, `told` (it wrote to the owner), `paused`, `resumed`, `settings`, `error`.

## Profile settings

`profiles.settings` answers `{profileId, config, effective, editableKeys, choices}`: `config` is the profile's entry as the
gateway keeps it, `effective` what is in force (`displayName`, `description`, `model` as `provider/id`,
`thinking`, `fast`, `tools`, `approvals`, `recentChats`, `audience`, `default`, `instructions`,
`instructionsFrom`), `editableKeys` what may be changed from here, and `choices` the models (`fastModels`: those with fast mode), tool groups and
shared memory spaces to pick from, and for this gateway's profiles the keys it can be given (`keys`, see Keys for profiles and bots). For a member's profile it comes from that machine, which shows only what members
may change (never its host, workspace or keys), and changes need its "Let my other machines manage this
one" switch (`not_allowed` until it is on). Without the switch a client can still read a shared profile's skills
(`profiles.skills`) and prompt (`profiles.prompt`), list that machine's MCP servers and test one.

`profiles.choices` answers `{node, machines, models, fastModels, toolGroups, spaces, defaults, editableKeys}`: `node` is the
machine the choices are for, `machines` this gateway and its network members (`[{name, self, online}]`) to
pick from, and `defaults` what a new profile there gets for the settings it leaves out (`{model, thinking,
approvals, tools, recentChats}`).

An MCP server: `{name, group, url, description, enabled, exposure, timeoutS, maxTimeoutS, healthCheckS, maxResultKB, tools:
{include, exclude, readOnly}, trustReadOnlyHint, acceptAnyCertificate, headers: [{name, value}], auth?, share?, unknownShare?, secrets: [{name, set}], profileIds,
warnings, status: {state, since, lastError, lastConnectedAt, offlineSince, nextAttemptAt, …}, toolCount,
exposedCount, readOnlyCount, enabledForProfile?}` (a server shared with this machine has `home` instead of `url`: see Shared MCP servers). A header value is a `{{secret:NAME}}` reference, a harmless
literal, or `null` when its name looks like a credential; no key is ever returned. `maxResultKB` (whole number,
4 to 256, default 64) is the most text of one result the profiles get from the server, in KB of 1,024 bytes; a longer
result reaches them cut to whole entries, with a note saying so. A member on an older version leaves it out of its
servers and refuses it in an edit (`invalid_params`), so send it only when the owner changed it.

`status.state` is one of `online`, `connecting`, `offline`, `needs_key` (a header key is missing or refused),
`needs_sign_in` (see MCP server sign-ins), `untrusted_certificate`, `failed` (set up wrong) and `disabled`.

`untrusted_certificate`: the server's TLS certificate was refused (self-signed, expired, made for another address, …) and
nothing was sent. `status.lastError` says what is wrong with it, in words. `acceptAnyCertificate: true` in `mcp.create` or
`mcp.update` connects to that server without checking its certificate, and `warnings` then says so; `false` checks it again.

`auth` is present only for a server that signs in with OAuth: `{type: "oauth", signedIn, expiresAt?, scope?,
lastError?, open?, settings}`. `signedIn`: tokens are stored on that machine. `expiresAt` (Unix ms) is when the
current access token runs out; the gateway renews it by itself, so a time near or past is no problem. `scope` is
what the stored sign-in was granted. `lastError` (only while the state is `needs_sign_in`) says why, in words.
`open` is the id of a sign-in going on now, started here, from the panel, the CLI or another device. `settings` is
what the owner set, to edit: `{clientId?, clientSecret?, scope?, callbackPort?, callbackUrl?, authServerMetadataUrl?}`
(`clientSecret` is a `{{secret:NAME}}` reference, never a value). Send `auth: {type: "oauth", …}` in `mcp.create`
or `mcp.update` to turn it on or change it (the whole object replaces the old one), and `auth: null` to turn it
off; the server's tokens are dropped when it is turned off, renamed away or given another URL. An
`Authorization` header cannot be set on a server with `auth`: the token is the gateway's. No token, code or
client secret is ever returned.

## Shared MCP servers

With feature `mcp.shared`, the owner can let other machines use an MCP server that one machine runs (its **home**).
The home keeps the URL, headers, keys and sign-in; the other machine's profiles call its tools through the home.

- **On the home**, `share` on the server: `"all"` (every machine, including ones that join later) or a list of machine
  names; absent when the server is local. Send `share` in `mcp.create` or `mcp.update` (`null` or `[]` stops sharing).
  `unknownShare` lists names that are not machines of this network (yet); they are also in `warnings`, and nothing is
  refused for them. From another machine, a change to a member's `share` is any other edit of its servers: pass `profileId`
  of one of that member's profiles; it is refused (`not_allowed`) until its "Let my other machines manage this one" switch
  is on.
- **On a machine the server is shared with**, `mcp.list` and `mcp.get` (also with `profileId` of that machine's profiles) show it
  after the machine's own servers as an `MCPServer`-like entry: `name` is `<server>-<home>` (what its tool group
  `mcp:<name>` and its tools `mcp__<name>__<tool>` use), `home: {node, server}` (`node` is the home's name, `server`
  its own name for it), `reachable` (the home answers now), `description` (the owner's), `exposure`, `timeoutS`,
  `maxTimeoutS`, `maxResultKB`, `profileIds` (this machine's profiles that have it, and `enabledForProfile` with `profileId`),
  `status.state` as the home published it, or `offline` while the home is not reachable (calls then fail with
  "nothing was sent"; the last known tools stay listed), `toolCount`, `exposedCount`, `readOnlyCount`, and `toolList`:
  `[{name, readOnly}]` in `mcp.list`; `mcp.get` adds `modelName`, `title`, `description`, `exposed: true` and
  `inputSchema` (text from another machine, shown as such). `readOnly` is a boolean here (the home's published flag),
  where a local server's `toolList` has `"owner" | "hint" | false`. There is no `url`, `headers`, `secrets`, `auth`,
  `share` or `changes` (empty) on it; a client tells it by `home`.
- **`mcp.setForProfile`** with a shared name adds or removes `mcp:<name>` on a profile of that machine, as for a local server.
- **Settings, Test, Sign In and Remove are the home's.** `mcp.update`, `mcp.delete`, `mcp.action` and the sign-in
  operations for a shared name answer `conflict`: `"cal-alpha" runs on alpha; change it there.`, with
  `details: {home, server}`. A client sends the change to the home itself (`profileId` of one of the home's profiles, which needs
  its manage switch, as for any member's server).
- **`collisions`** in `mcp.list`: `[{home, server, localName, reason: "taken" | "invalid"}]`, shared servers left out
  because this machine already has a server by that name, or the name is not a valid one.
- `mcp.changed {name}` is also sent, with the shared entry's name, when its list, tools or state change, and when its
  home appears or goes away.

## Gateway settings

`{node, timeZone, defaults: {model, thinking, approvals, approvalTimeoutS, questionTimeoutS},
chatTitles: {enabled, model}, replySuggestions: {enabled, model}, hiddenModelProviders, addedRules, builtInGroundRules, review: {enabled, allowThreshold, timeoutMs, keyEnv,
keySet}}`. `node` is the machine the settings are for. `builtInGroundRules` come with the software and cannot be
changed; `addedRules` is the owner's text told to every profile after them (`null` for none; send `null` or "" to
remove it). `keySet` is whether the review's key is set on that machine. Both calls take `node` to read or
change a network member's settings instead, which needs that machine's "Let other machines manage this
machine" switch (`not_allowed` until it is on); its answer, `restartNeeded` included, is that machine's. `questionTimeoutS` is how long a profile's question waits (a day by default;
it applies at once). `restartNeeded` names the settings that take effect only after a restart (time zone,
approval timeout); until then the answer shows the values in force.

`chatTitles` controls automatic naming of new chats on the machine running the profile. Both fields apply
immediately and may be patched independently. `enabled` defaults to `false`. Set `model` to `null` (the
default) to use each chat's own model, or to a `provider/model` from that machine's available models.
Choosing an unavailable model returns `invalid_params`. A generated title updates the existing chat title
through the usual events. A title given by the owner always wins.

`replySuggestions` controls the replies `sessions.suggestReply` offers in chats with that machine's profiles,
and its two fields work like those of `chatTitles`. The chosen model reads the conversation's words, the owner's and
the profile's: the latest messages, up to about 15,000 tokens, and always the first one. It gets no reasoning,
tool output or file contents, and known secrets are removed.

## Gateway upkeep

With feature `gateway.upkeep`: rolling back, reloading the configuration and connecting devices.

**Versions.** `software.status`'s `previous` (`{hash, subject, date}`, or `null` when none is recorded) is what
`actions.start` with `kind: "rollback"` goes back to: the version before the last update or rollback. So after
a rollback, `previous` is the version just left, and rolling back again returns to it. It is `conflict` with no
earlier version, with local changes in the checkout, or when that version needs a newer Node. Offer it when
`previous` is set, ask the owner first (the gateway restarts, and `running` chats pause), and say that it changes
only the code: settings, chats and the database stay as the newer version left them, and an older version may
lack features (read the hello's `features` again) or, if it is old enough, this API.

An update or rollback runs while the call waits, including reinstalling packages, which can take minutes during
which the gateway answers nothing: allow the call a long timeout (five minutes or more). It then restarts
(when `canRestart`), and the action stays `running` until the new process answers `actions.get`; otherwise it
is `done` at once and its lines say to restart the gateway on its machine.

**Configuration.** `gateway.reload` re-reads `config.yaml`: `added`, `removed` and `changed` are profile ids, and
`restartNeeded` names the changed settings that wait for a restart (empty when all applied). A file that does not
load answers `invalid_params` with why, and the running configuration stays.

**Connecting a device.** `gateway.connect` lists the addresses to use, most useful first, each with a `label` to
show; `tokenEnv` is the token's name in `secrets.env`. `gateway.token` answers the token in force: show it only
when the owner asks, and never keep or log it elsewhere than the device's keychain. `newTokenAfterRestart` is
`true` when a newer one waits for the restart.

**A new token.** `gateway.newToken` writes a new random token to `secrets.env` and answers it once. The gateway
keeps accepting **only the old token until it restarts**, and from then on only the new one. A client:

- saves the new `token` for this gateway beside the old one before anything else, keeps using the old one, and
  switches when the old one is refused (`unauthorized`) or after a restart it asked for (`actions.start`,
  `restart`, when `canRestart`; the call itself does not restart anything);
- tells the owner that every other device, the `nhermes` command and anything else using this gateway need the
  new token after the restart.

If the answer is lost, ask again while the old token still works: each call replaces the one waiting. The call
is `conflict` when the service's own environment sets the token (change it there).

## Pi updates

With feature `pi.updates`. Pi is the engine the gateway runs its profiles on: six packages released together. The
gateway asks npm once a day for the newest release all six have; `pi.check` asks now.

`pi.status`: `installed` is the release this gateway runs and `pinned` the one its code names; they differ after
an update made on this machine, ahead of the code. `latest` is the newest release from the last check
(`lastCheck`, or `null` before one), with `notesUrl`, its release notes. `available` says `latest` is newer than
`installed`; `dismissed` is the release the owner chose not to be reminded of; `notify` is `available` and
`latest` is not the dismissed one. `canUpdate` says an update can start now; when one is available but cannot
start, `reason` says why (a newer Node needed, an update already under way, a gateway not installed from its git
repository). `runningActionId` is the update under way and `lastActionId` the latest one started; read either
with `actions.get`.

What a client shows:

- **A dot** while `notify` is `true`: in the sidebar, on the entry that leads to Settings, and in Settings on the
  row or section that leads to this. Read `pi.status` after connecting and again on `pi.changed`.
- **A banner** at the top of Settings while `available` (`installed → latest`, a link to `notesUrl`) with a button
  to start the update when `canUpdate`, or `reason` when not. Dismissing it calls `pi.dismiss` with `latest`:
  the dot goes, the banner may stay with its button. Both go once `installed` is `latest`.
- **The update**: ask the owner first (it takes several minutes, and the gateway restarts at the end), then
  `actions.start` with `kind: "piUpdate"`. Show the action's `lines` as they grow (poll `actions.get`, or read
  it again on `pi.changed`). The update is tried in a test copy of the gateway first: the release installed
  there, the code type-checked against it, and the tests run; a test that fails is run again with the current
  release, and only one that fails with the new release alone stops it. Nothing on the gateway changes before
  then. When it is installed the gateway restarts, and the action stays `running` until the restarted gateway
  answers (allow a few minutes); it ends `done` when the gateway runs the new release, or `failed` with why: the
  tests stopped it, the install failed, or the new release did not start and the gateway went back to the one
  before. `conflict` when no update can start (the message says why). Never start one by itself.

## Keys

The variables of the gateway's `secrets.env` and the ones its software looks for. A value goes in and never
comes out: only whether it is set, where from, and its last characters.

- **Listed**: every name in `secrets.env`, and every name the gateway's own features, `models.json`, fetched
  model lists, profiles and MCP servers refer to, set or not. A model provider's own key (the `keyEnv` of
  `logins.list`) is listed when it is set (in `secrets.env` or by the environment), and while it is unset only
  if a local profile's model is on that provider and the provider has no credential at all: not for the many
  providers nothing uses, nor for one signed in another way. Hidden model providers (`hiddenModelProviders`)
  follow the same rule: hiding changes the pickers, not what a key is for.
- `usedBy` names a provider's key `models: <provider id>`, once for each provider that reads it, and
  `description` says whose models it is for. A key that stops being listed when removed answers `keys.delete`
  with `usedBy: []` and an empty `description`. To set a key that is not listed, name the provider's `keyEnv`.

- `source`: `file` (in `secrets.env`, can be set and removed here), `environment` (set by the service's own
  environment: `keys.set` and `keys.delete` answer `conflict`; change it there) or `unset`.
- `hint`: the last four characters (`…7890`), `(short value)` for a value of 8 characters or fewer, `null`
  when not set. `keys.hint` answers the same for one key (`not_found` when it is not set).
- A provider counts a key as soon as `keys.set` or `keys.delete` answers: `logins.list` and profiles' `signIn` on
  that gateway (a member's too, for a key set or sent there) already reflect it. `logins.changed` names each
  provider that reads the key or whose status changed, and `profiles.changed` follows when a local profile's `signIn`
  appeared, went or changed. A provider whose model list is fetched with its key (Neuralwatt) appears when the
  list has arrived, with its own `logins.changed`, and goes when the key is removed; `logins.list` keeps it, as
  needing the key, while a local profile is on it (see Provider sign-ins). A list that arrives or fails to is also
  followed by `profiles.changed` when a local profile is on that provider. A key replaced while its list is being
  fetched is tried as soon as that fetch ends: what the old key brought, a list or a failure, is dropped, and
  the list stays on its way until the new key's fetch ends.
- With feature `keys.send`, a key can go to network members over the encrypted link. `keys.set`'s `alsoOn`
  sets the value here and then on those members; `keys.send` sends the value this gateway already has
  (`not_found` when it is not set, `invalid_params` for no machine named or for the gateway's own token,
  which each machine keeps for itself). Each member answers for itself in `members`, in the order asked:
  `ok: false` with `error` when it does not accept keys from other machines (its `managed` switch, see
  Network), cannot be reached, refuses the change, or is `not a member`. A failure there does not undo the
  change here.
- With feature `keys.send`, `keys.set`'s `node` sets the value on that member only, over the same link:
  nothing is saved or changed on this gateway, and the answer is `{node, restartNeeded}` (that member's). Its
  refusals are errors: `not_allowed` with its message when it does not accept keys from other machines,
  `member_offline` when it cannot be reached or no longer accepts this machine, `invalid_params` or `conflict`
  when it refuses the name or value, and `not_found` for a name that is not in the network. `node` together
  with `alsoOn` is `invalid_params`. Without `node`, or with this gateway's own name, it is this gateway, as
  above. A member's keys are not listed here.

### Keys for profiles and bots

A key in Keys is only on the machine. A profile or bot puts one in its web requests as `{{secret:NAME}}` (the
`http_request` tool) once the owner has given it to them, and only in requests to sites the owner allowed the key for. A
profile's keys are the `secrets` list in its config; a bot has its own, never its profile's. Neither sees the value.
nHermes's own keys (the gateway token, the notification, push and review keys, and every model provider's key, set or not)
are never given to anyone. With feature `keys.profiles`:

- `keys.list` gives each key `profileIds` and `botIds`, this gateway's profiles and bots that may use it, `sites`, where it may
  be sent (`"https://api.weather.com"`: scheme, host and port), and `forProfiles`, false for nHermes's own keys.
- `keys.setProfiles` gives the key to exactly the profiles in `profileIds` and takes it from the others, and the same for the
  bots in `botIds`; whichever is left out stays as it is. A key not set yet can be given (it is used once it is).
  `invalid_params` for one of nHermes's own keys, a bad name, an unknown bot or a member's profile (its machine gives it keys in
  its own settings), `profile_not_found` for an unknown profile.
- `keys.setSites` allows the key for exactly the `sites` given (an address, or a host alone for https). With none, the next
  request to any site asks. `invalid_params` for one that is not an http(s) address.
- `keys.delete` also takes the key from every profile and bot and forgets its sites; `keys.set` on a key that is set changes
  only its value.
- A profile's settings: `config.secrets` is its list, `choices.keys` (`[{name, set, description}]`) the keys it can be
  given, and `profiles.update` and `profiles.create` take `secrets`. Adding one of nHermes's own keys is `invalid_params`;
  a list that already names one keeps it. A member's profile has neither, and `secrets` is not among its
  `editableKeys`.
- A web request that names a key its profile or bot has not been given (set, and not one of nHermes's own), or that would send
  one to a site not in its `sites`, asks the owner first, in every mode, never Jev: an approval with `choices: ["once",
  "deny"]`, `keys: []` and `allowLabel` ("Let Ops use WEATHER_API_KEY with api.weather.com"; a site that is not https keeps its
  `http://`). Allowing it gives them the key and allows the site from then on, and the request then runs as any other (a read
  never asks, a change still asks in Ask mode). Denying refuses the request. Work another machine started asks only when this
  machine lets other machines manage it (`managed`, see Network); otherwise the request is refused. A name not in
  Keys, or one of nHermes's own, is not asked about: the tool fails and says why.

## Projects

The owner manages one catalogue on the connected gateway. A `Project` has an `id`, these settings and
an `items` array. Pages contain up to eight projects, pinned first, then by name ignoring case. Follow
`nextCursor` until null. Items come pinned first, then newest first.

- `name` is required (up to 120 characters). `instructions` defaults to empty (up to 16,000).
  `icon` and `color` default to `folder` and `caramel` (each up to 64). `archived` and `pinned` default to false.
- `botsCanRead` (default false) lets this gateway's bots read the project's shared chats with the profiles they watch, from
  before it was set too. They never read its private chats. Archiving the project does not change it.
- `defaultProfileId` defaults to null. Clients can offer this profile first and pass the chosen `profileId` to
  `sessions.create`. A project may contain chats with several local or member profiles.
- `mode` defaults to `standard` (the profile can also consult its usual memories). Use `project` to exclude
  those memories. Both modes restrict conversation recall to the project's shared chats and direct
  new memories to the project brief.
- Each item has `id`, `kind` (`file` or `note`), `title` (up to 200), `body` (text up to 200,000) and
  `pinned` (false on creation unless supplied, preserved on replacement if omitted). A project holds
  up to 256 items with at most 1,000,000 characters of body text in total. Lengths count UTF-16 units.

One owner chat can have one `projectId`. The same session stays in ordinary profile and activity lists.
Assigning it shares the earlier conversation too. A `projectPrivate` chat can draw on project context
but other chats cannot retrieve it. Setting this to true requires a project. Detaching clears it.
Archiving a project keeps its context available. Archiving a chat excludes it from recall. A change of
membership or privacy, or deletion of a project with a running chat, returns `conflict` while an affected
chat is running. Watch `session.updated` for changes to linked chats, including when the project is deleted.

Project citations use `nhermes://chat/<session-id>`. Before navigating, check that the source and target
still belong to the same project on this gateway and that the target is shared and unarchived.

**Member sockets.** A member sets `projectRelay: true` on `sessions.create` with `relay: true`, or on
`sessions.update` for its own relayed owner chat. Both ends need the `projects` feature. The member
running the profile requests `sessions.projectContext` with `id` and `action` (`prompt`, `search`, `read` or
`remember`), plus `query?`, `page?`, `ref?` (chat or item id), `title?`, `body?` and `pinned?` as needed.
The initiating gateway verifies the member and derives the project from that chat. It returns
`{mode, text}`, with a null mode after detachment. In the other direction, the initiating gateway can
request `sessions.projectExcerpt` with `id`, `action` (`search` or `read`), `query?` and `page?` for a chat
it relayed. This returns `{text}`. Pages start at one.

## Memory

With feature `memory`, the owner reads and edits what this gateway's profiles and bots remember. Each item belongs to one
owner: a local profile (`owner` is its id), a shared space (`owner` is `shared:<space>`), which the profiles that list
it can all read and write, or a bot (`owner` is `bot:<id>`). A profile's list holds its own items only, not its spaces', and a
bot's not its profile's. An item:

```json
{"id": 12, "owner": "main", "kind": "fact", "title": "Router", "body": "The router is in the hall.",
 "tags": ["home"], "source": "owner", "pinned": false, "bot": null, "createdAt": 1761139200000, "updatedAt": 1761139200000}
```

- `id` is a number. `kind` is `fact` or `note`; `title` and `tags` may be empty. `source` says where it came
  from: `owner` (added here or in the panel), `session:<chat id>` (the profile saved it in that chat) or empty.
  Pinned items are kept in front of the profile in every chat, up to 6,000 characters of them, its spaces' included; the
  profile is told which there was no room for. Items added here are `fact`s with no tags.
- `bot` says which bot saved it, `{id, name}`, in whoever's memory it is; `name` is `null` once that bot is deleted, and `bot` is
  `null` for everything else. A bot saves to its own memory unless it names its profile's or a shared space, reads all of them,
  and changes and deletes only what it saved. Deleting a bot deletes its own memory, not what it saved elsewhere.
- `memory.list` answers pinned items first, then the newest changed, at most 300 (`limit` up to 500). With `q`
  it searches instead and answers the best matches first, at most 50. There are no further pages
  (`nextCursor` is `null`).
- `memory.update` changes only what it is given. `body` cannot be blank; `title` can be emptied. `moveTo` puts the item in another
  owner's memory; it keeps its id, its times and the bot that saved it, and from then on its `owner` is the new one.
- Naming the `owner` is required for every change, and another owner's item answers `not_found`.
- `memory.spaces` lists the spaces this gateway's profiles name, and any that still hold items though no profile lists
  them (`profiles: []`). An `owner` for a space not listed there answers `not_found`.
- A network member's profile keeps its memory on its own machine: `not_available` (connect to that machine).
  `profile_not_found` for an unknown profile, `not_found` for a bot that is gone.
- A key the gateway knows is shown as `[redacted]`.
- There is no event when memory changes: list again.

## Network

With feature `network`, the owner manages the network of machines this gateway is in. Every operation but
`network.invite` and `network.preview` answers the network as it is afterwards:

```json
{"self": {"id": "4f0c…", "name": "studio", "url": "http://192.0.2.10:9119"}, "federationPort": 10119,
 "members": [{"id": "9b2e…", "name": "nas", "url": "http://192.0.2.11:9119", "federationPort": 10119,
   "joinedAt": 1761139200000, "lastSeenAt": 1761139260000, "reachable": true, "encrypted": true,
   "lastError": null}],
 "managed": false}
```

- `self.url` is the address other machines are told to use. `federationPort` is the encrypted port members
  talk on; `null` when this gateway could not open one, and then it cannot invite or join.
- `reachable`: the last exchange with the member worked (`false` also before the first one, with
  `lastSeenAt` `null`). `lastError` says why the last one failed. It is the state as last seen:
  `network.refresh` asks every member now, which can take a few seconds per unreachable one.
  `encrypted: false` is a member joined by an old version: it cannot be reached until it is removed and joined
  again. Members' versions are not known.
- **`managed`** ("Let my other machines manage this one") is off until the owner turns it on, and is about this
  gateway only: what *other* machines may do *here*. Create, edit and remove its profiles (also ones not shared with
  the network), switch skills, read their system prompts, add, edit, remove and test its MCP servers, change its
  gateway settings, start and answer sign-ins to model providers here (no token leaves this machine), set keys
  in its secrets.env, and, in work another machine started here, ask the owner to change its settings (each
  change is a card). Update nHermes here and restart it, after a backup (see Updating every machine). Hosts, workspaces, SOUL files, key names and its address and port stay local.
- **Joining.** `network.invite` on one machine makes a code (`url`: the address the new machine should use for
  this one, when `self.url` is not it). On the new machine, `network.preview` says whose network it is
  (`machines` in it), and `network.join` joins; every member is told. The code is a secret until it is used or
  expires (`expiresAt`, ten minutes): show or copy it, never keep or log it. A gateway already in a network
  answers `conflict` until it leaves; a wrong, used or expired code `not_allowed`; text that is no code
  `invalid_params`; an inviter that cannot be reached `member_offline`.
- **Leaving** (`network.leave`) forgets every member here and tells each one it can reach. A member that is
  off at that moment is not told later: it keeps listing this machine until it is removed there. Joining again
  needs a new code. Chats with the members' profiles stay in the list but can no longer be answered.
- **Removing** (`network.remove`) takes a member out of the whole network. The others are told, now or when
  they are next reachable; the removed machine only if it is reachable now (otherwise it keeps its list until
  its owner leaves there). It has to join again with a new code.
- **Replacing a key** (`network.rotate`) makes a new secret between the two machines; the member must be
  reachable (`member_offline` otherwise, and this side keeps the old key). The old one keeps open links alive
  for ten minutes. If the member took the new key but its answer was lost, the link stops working after those
  ten minutes: remove the machine and join it again.
- Errors: `not_found` for a name that is not a member. A membership change also sends `profiles.changed`.

### Updating every machine

With feature `network.softwareUpdate`, `network.startUpdate` brings every machine of the network to its latest version: the members one at a
time, then this gateway. Each waits until no chat runs and no space is open, makes a backup (secrets included, on that machine, the
last three kept), installs what its own checkout follows, restarts, and is checked. This gateway keeps going across its own restart.

```json
{"update": {"id": "7c1e…", "state": "running", "startedAt": 1798654854000, "finishedAt": null, "machines": [
  {"id": "9b2e…", "name": "nas", "self": false, "state": "done", "detail": null, "from": "02e23eb", "to": "956b28f"},
  {"id": "1d7a…", "name": "laptop", "self": false, "state": "offline", "detail": "It can't be reached. It is updated once it is back.", "from": null, "to": null},
  {"id": "4f0c…", "name": "studio", "self": true, "state": "updating", "detail": "Making a backup…", "from": "02e23eb", "to": null}]}}
```

- **A machine's `state`:** `waiting` (its turn has not come), `updating`, `offline` and `busy` (passed over, tried again every half minute, for up to a
  week), `done`, `current` (nothing new), `skipped` (cannot be updated from here: its switch is off, its nHermes is too old or it has local changes)
  and `failed`. `detail` is a sentence for the owner, or `null`. The list is in the order they are updated. An unknown state is shown by its `detail`.
- **The run's `state`:** `running`, `done`, `cancelled`, or `stopped`: one failed, did not come back within 15 minutes, or came back unable to
  reach a member it reached before. The rest are then left as they were (`skipped`), and the owner gets a notification.
- While `running` with only `offline` and `busy` ones left, nothing is going on: say that it waits, offer `network.cancelUpdate`, and allow
  `network.startUpdate`, which starts over and covers them.
- There is no event: ask `network.updateStatus` every couple of seconds while a machine is `waiting` or `updating`. This gateway stops answering during its own
  update, the last one, for up to some minutes: keep asking.
- Ask the owner first. Running chats are waited for, but one that starts at the last moment pauses during the restart and carries on.

## Provider sign-ins

With feature `logins`, the owner signs a machine in to its model providers with the providers' own sign-in
flows (OAuth). A sign-in runs on the machine that will use it and its credential is saved there; only codes,
links, prompts and answers cross the API.

**Machines.** Every `logins.*` operation takes `node?`, a network member's name; without it, or with this
gateway's own name, it is about this gateway. A member refuses (`not_allowed`, with a message to show) until
its "Let my other machines manage this one" switch is on; `member_offline` when it
cannot be reached; `not_found` for a name that is not in the network. A sign-in lives on its machine: pass the
same `node` to `logins.get`, `logins.answer` and `logins.cancel`.

**Providers.** `logins.list` answers every provider that can be signed in to or takes a key, in no particular
order, and one more kind that is not on the machine yet (below):

```json
{"id": "xai", "name": "xAI", "oauth": {"label": "Sign in with SuperGrok or X Premium", "subscription": true},
 "apiKey": true, "keyEnv": "XAI_API_KEY", "status": {"kind": "oauth", "expires": 1793125639000},
 "lastError": "…", "open": "6f1c…"}
```

- `oauth` is `null` for a provider that only takes a key (set it under Keys); only one with `oauth` can be
  started. `label` may be absent. `apiKey`: it also takes a key.
- `keyEnv` (absent when it cannot be told): the key on that machine its API key is read from, the `name` to
  give `keys.set` (with the same `node`). It is what that machine's `models.json` refers to, or what the
  provider's own definition reads; of several, the API key (Cloudflare also needs an account id). Absent for a
  provider that takes no key, or whose key `models.json` writes out or gets from a command. A key can be set
  without it showing here: `status` says where the credential in use comes from.
- `status.kind`: `oauth` (a stored sign-in), `key` (set by a key; `source` says from where) or `none`.
  `expires` is when the stored access token runs out; the gateway renews it by itself, so it is not when the
  owner has to sign in again, and a time near or past is no problem by itself. Absent when unknown, or when the
  sign-in never runs out.
- `lastError` (absent otherwise): why the last renewal of the stored sign-in failed (a model call could not
  use it), in words. While there is one, profiles on the provider say `needs signing in again`. Signing in,
  signing out or a working model call clears it; a restart forgets it until the next failure. A sign-in
  attempt that fails does not set it: the stored sign-in may still work, and the failure is that attempt's own
  `state: "failed"` and `message`.
- `open` (absent otherwise): the id of a sign-in going on now, started here or from the panel, the command line
  or another device; a client may show it instead of starting one.

A provider whose model list is fetched with its key (Neuralwatt) is not on the machine while that key is
unset. It is listed all the same while one of that machine's own profiles is set to one of its models, as
`{id, name, oauth: null, apiKey: true, keyEnv, status: {kind: "none"}}`, so a client can point out the
missing key. No such profile, no entry (a profile moved on or off it sends `profiles.changed`, not `logins.changed`). With
the key set it is listed once the model list has arrived, and not while the list is fetched or after it could
not be.

**A sign-in** (`login`) is:

```json
{"id": "6f1c…", "provider": "xai", "state": "waiting",
 "events": [{"at": 1761139200100, "type": "device_code", "userCode": "ABCD-1234",
             "verificationUri": "https://example.com/device", "expiresInSeconds": 900}],
 "startedAt": 1761139200000}
```

- `state`: `waiting` (the flow is working or waiting for the owner elsewhere), `prompt` (it needs an answer;
  `prompt` is set), and the ends `done`, `failed` and `cancelled`, which have `finishedAt` and `message`
  (words to show).
- `events` is everything the flow has shown so far, oldest first, each with `at` and a `type`:
  - `info`: `message`, `links?: [{url, label?}]`.
  - `auth_url`: `url` to open, `instructions?`.
  - `device_code`: `userCode` to enter at `verificationUri`, `expiresInSeconds?` (counted from `at`).
  - `progress`: `message`.
- `prompt`: `{type, message, placeholder?, options?}`. `type`: `text`; `secret` (hide what is typed);
  `select` (answer with one of `options`' `id`; each `{id, label, description?}`); `manual_code` (the address,
  or code, the sign-in page ends on: when the browser lands on a `127.0.0.1` page that does not load, the owner
  copies that address and pastes it). Answer with `logins.answer`. Some `text` prompts take an empty answer for
  their default. An answer is never kept in the sign-in or sent back. A flow may withdraw a prompt it no longer
  needs (the sign-in finished in the browser); the state moves on without an answer.
- **Following it:** there is no event for a sign-in's progress. While it is open (`waiting` or `prompt`), call
  `logins.get` about once a second. The answer to `logins.answer` may still say `waiting`; the next prompt or
  the end shows in a later `logins.get`.
- **Ends:** a sign-in not finished 10 minutes after starting fails ("Timed out waiting for the sign-in to
  finish"); a device code that says how long it lasts moves that to 30 seconds after the code runs out. Closing
  the app does not cancel a sign-in. An ended one stays readable for 10 minutes, then answers `not_found`; a
  gateway restart drops them all.
- Later versions may add event and prompt types: show an unknown event's `message` if it has one, and treat
  an unknown prompt type as `text`.

## MCP server sign-ins

With feature `mcp.oauth`, an MCP server that signs in with OAuth (`auth` on the server, see Profile settings) is
signed in to from the app, the panel or `nhermes mcp sign-in`. The server is `needs_sign_in` until then: it has
no connection, its tools stay declared from the last time it was connected, and a call to one answers that the
server needs a sign-in. The sign-in is made on the machine that uses the server and its tokens stay there; only
the session crosses the API.

**The session** (`login`) has the shape of a provider sign-in's (see Provider sign-ins: `id`, `state`, `events`,
`prompt`, `startedAt`, `finishedAt`, `message`, the same states, events and polling) with `server`, the server's
name, in place of `provider`. A client that decodes `login` for providers decodes this one with `provider` made
optional and `server` added.

- Start with `mcp.signIn`. If stored tokens can be renewed, it ends `done` at once ("Signed in again").
  Otherwise an `auth_url` event shows the link to open, and a `manual_code` prompt asks for the address of
  the page the browser ends on. A browser on the gateway's own machine finishes the sign-in by itself, so the
  prompt then goes away and the state moves to `done`; a browser on another device ends on a page that cannot
  load, and the user pastes its address (with or without `http://`) into `mcp.signInAnswer`. A wrong address is
  refused with a plain message and the prompt stays.
- Follow it as a provider sign-in: call `mcp.signInGet` about once a second while it is `waiting` or `prompt`.
  `mcp.changed` also fires when it opens, shows its link, asks for the address and ends. A sign-in not finished in
  10 minutes fails; one open per server and four per machine (`conflict`). When it is done the server connects at
  once: read it with `mcp.get`.
- A server open for sign-in shows its session id as `auth.open`; a client that is told `conflict` joins that session.
- **Machines:** pass `profileId` of a member's profile to act on that machine's server, as the other `mcp.*` operations do
  (`name` is the member's server name). The member refuses (`not_allowed`, with a message to show) until its "Let
  my other machines manage this one" switch is on; `member_offline` when it cannot be reached. Pass the same
  `profileId` to `mcp.signInGet`, `mcp.signInAnswer` and `mcp.signInCancel`. The pasted address carries a one-time
  code that only that machine can use; no token crosses the link, and the member logs the calling machine's name.
- **A renewal that fails for good** ends in `needs_sign_in` with `auth.lastError`, one notification, and a push of
  kind `signin` (see Push notifications) with `mcpServer` in place of `provider`.

## Scheduled tasks

A job: `{id, name, profileId, prompt, schedule, scheduleDetail: {kind, timezone}, timezone, deliver, notify,
context, mode, model, skills, enabled, state: "active" | "running" | "paused" | "completed", nextRunAt,
lastRunAt, lastStatus, lastError, sessionId, createdAt, updatedAt, node, canChange}`. `mode` is the task's own approval mode, set
only by the owner (the profile's schedule tools cannot), or `null` for its profile's. A run's card waits, and notifies, until the task comes due again. A run: `{id, jobId, trigger, status,
startedAt, finishedAt, summary, error, notified, sessionId}`. `sessionId` is the job's chat, where its runs are.

**Other machines' tasks.** `node` is `null` for this gateway's tasks and `{id, name, online}` for a network member's, which that
machine keeps and runs. Its `id` ends with the machine's name (`disks-4f2a-beta`; read the machine from `node`, not from the id) and its `profileId` is the member profile's id here. They
are listed as last known: a change there sends `jobs.changed` within about a second, and while the machine is offline
(`online: false`) they stay listed, with `nextRunAt` `null` once that time has passed and never as `running`.

Without "Let my other machines manage this one" on there, only its shared profiles' tasks are listed, with `canChange: false`
and no `sessionId`; changing one is `not_allowed`, with a message saying what to turn on. With it, all of them are, and every `jobs.*`
operation works on them as on this gateway's. A task of a profile that is not shared has a `profileId` that `profiles.list` does not have, and no
`sessionId`. While the machine cannot be reached, `jobs.get` answers what is known and the rest is `member_offline`. A member's task's chat
opens like any chat with a member's profile, and is in `sessions.list` once it was opened here.

## Usage analytics

`{days, daily: [{day, input, output, cacheRead, reasoning, cost, calls, sessions}], byModel: [{model, …}],
byJob: [{job, input, output, cacheRead, reasoning, cost, calls, failed}], totals: {…}}`: every model call in the
profiles' chats over the last `days` (in the gateway's time zone), cost in USD. A member's profile's chats are on its own
machine and count there.

`byJob` is what the gateway's own requests beside those chats used: `job` is `chatTitles` or `replySuggestions`, absent when it made
none. They are part of the other sums too, and in no chat's `usage`. `failed` counts the calls that gave no answer (an
error, the time limit, or a cancelled one); their tokens are in the sums only if the provider reported them. Records are kept for 366
days, also when the chat is deleted.

## Push notifications

With feature `push.apns` the gateway sends notifications straight to Apple's push service for the devices
registered with `devices.register` (register again on every connection: tokens change). A device:
`{id, platform, environment, bundleId, name, tokenEnd, createdAt, lastSeenAt, lastError}`; the token itself
never comes back. A token Apple says is gone is removed.

Chat alerts keep a short topic in the heading with the profile. Their body starts with the final answer,
the question, the approval reason or the failure. The full command stays in the approval card. When
naming is still pending, a shortened opening line provides context without delaying the notification. Markdown
is taken out of the body (a banner shows its text as it is).

Each notification carries `aps` (alert, sound, `category`, `thread-id`: the chat, `interruption-level`) and
`nh: {kind, gateway, sessionId?, profileId?, approvalId?, provider?, mcpServer?, node?}`. `kind`: `approval` (category
`NH_APPROVAL`, for
actions Approve once and Deny, answered with `approvals.answer`; one with `allowLabel`, where allowing does more than run the
call, comes as `NH_QUESTION`, without actions, so it is read and answered in the chat), `settled` (the same approval answered, timed
out or withdrawn: it replaces the approval's notification quietly, `NH_INFO`), `turn` and `notice`
(`NH_TURN`), `error` (`NH_ERROR`), `cron` (a scheduled task's result), `test`, `question` (a profile's question or secret request,
`NH_QUESTION`, time-sensitive and without actions: tapping it opens the chat at the question; a `settled`
replaces it the same way), `signin` (`NH_SIGNIN`: a provider's or an MCP server's sign-in can no longer be renewed, sent once
until it works again). A `signin` notification has no chat: `provider` is the provider's id and `node` the name of the
machine to sign in (the sending gateway's own name, or a member's when its notification was forwarded), as the
`logins.*` operations take it, so tapping it opens that sign-in; its collapse id is `signin-<node>-<provider>`.
For an MCP server, `mcpServer` (its name) is sent instead of `provider`, `node` is the machine that has it, and the
collapse id is `signin-<node>-mcp-<server>`: tapping it opens that server's sign-in (`mcp.signIn`, with `profileId` of one
of that machine's profiles when it is not this gateway).
An approval's notification has
the collapse id `approval-<id>`, so a client's own notification for it with that identifier is replaced
rather than doubled. A chat another network member started here is that member's to notify.

### Presence

`presence.set` (socket only, owner only) names the chats in front of the owner on that device: on screen in an app that is
in front, with someone there. While a connection names a chat, its finished and failed turns are not pushed to any
device, because the reply is already being read. Everything else is still sent: approvals and questions (the owner may
walk away and leave one waiting), scheduled-task results and the `notify` tool.

Each call replaces what the connection said before, and an empty list means no chat is in front. The gateway keeps this per
connection and only in memory, so it is said again on every connection, and a socket that closes counts as looking at
nothing. A client sends an empty list as soon as it leaves the front, its window closes, the screen locks or
sleeps, or (on a Mac) the person has not touched it for a while. The nHermes app waits two minutes.

## Approvals

```json
{
  "id": "a1b2c3d4e5f6", "sessionId": "…", "profileId": "main", "kind": "approval", "toolName": "bash",
  "command": "rm -rf ./tmpdir; echo cleaned", "description": "run rm (it may change something)",
  "choices": ["once", "chat", "deny"], "keys": ["rm"], "chatLabel": "Allow all rm commands in this chat",
  "allowLabel": null, "createdAt": 1761139200000, "toolCallId": "call_7", "callSessionId": "…"
}
```

`sessionId` is where the owner answers: the chat the work started in. `callSessionId` is the session the
call runs in (a delegated task's own session) and `toolCallId` the tool item it holds; both are the member's own in a chat with a member's
profile, whose turns carry the same ids, and `null` for work handed to another machine, whose steps are not here. `once` lets this call
run, `chat` allows that profile every later call with the same `keys` for the rest of the chat, or of a scheduled
task's run (a client labels that button with `chatLabel`, which says so), `deny` refuses it. `allowLabel`, when not `null`, is how the client labels the `once` button
because allowing does more than run this call: a request for a key (see Keys for profiles and bots) gives it from then on. `choices` lists what the card offers, and another answer is refused (`invalid_params`; the request goes on waiting): the always-ask list (wiping disks,
rebooting, SSH access, changes to nHermes) offers only `once` and `deny`. A request no one answers is denied when the gateway's approval timeout passes.
`kind` is `approval`, or `question` for a profile's question (see Questions), which carries `caption` and
`questions` instead of `command`, `keys` and `chatLabel`, or `secret` for something only the owner can fill in (see Secret
requests), which carries `caption`, `reason`, `fields` and `use`.

When an approval is asked depends on the work's mode (`docs/SECURITY.md`): reading never asks; a change asks
in `ask` mode, goes to the permission review first in `smart` mode, and runs in `yolo`; the always-ask list,
changes to the gateway and a profile's request for a key ask in every mode; the gateway's own files are refused. Delegated work runs in the
strictest mode of its chat and every profile it passed through.

## Usage

`{model, input, output, reasoning, cacheRead, cacheWrite, total, calls, contextUsed, contextMax,
contextPercent, costUsd}`: the chat's totals to date; `contextUsed` is the last model call's.

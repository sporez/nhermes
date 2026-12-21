# MCP servers that sign in with OAuth (plan)

Status: done (O0–O6); a renewal against a real server is still to be seen (`docs/STATUS.md`). Follows `docs/MCP.md` (M0–M5), whose "Later" list this takes the first item from.

## Steps

- [x] O0. Fake OAuth MCP server for tests (gateway tests, and the app's TestServer) (964957b)
- [x] O1. Gateway: `auth: oauth` on a server, the token store, connections that send and renew tokens, state `needs_sign_in` (d024809)
- [x] O2. Gateway: sign-in sessions (loopback callback or a pasted address), sign out, a renewal that fails for good is told once (01ae910, 413150a)
- [x] O3. Client API, federation and CLI: `mcp.signIn*`, `mcp.signOut`, event `mcp.changed`, feature `mcp.oauth` (88f85c0, b0d2348)
- [x] O4. Panel: the MCP tab's sign-in state, Sign In / Sign Out, the OAuth settings in the server editor (1a3f0f7)
- [x] O5. nHermes app (Mac, iPhone, iPad): the same, reusing the provider sign-in sheet (app: 8689c26, 2d75588, 779bfdd)
- [x] O6. Live check against a real OAuth MCP server on a deployed gateway (2026-12-19; a live renewal is still to come)

## Goal

An MCP server that wants an OAuth sign-in works like any other: the owner adds its URL, presses **Sign In** in
the panel or the app, approves in a browser on whatever device they are holding, and the profiles that have the
server use it from then on. Tokens renew on their own. When a renewal fails for good, the owner is told once
and signs in again from the same button. The sign-in is made on the gateway that uses it, and its tokens never
leave that machine (the rule `docs/LOGINS.md` set for model providers).

## Where we start

- **Upstream has the whole client side.** `@earendil-works/pi-mcp` (1.10.0, already a dependency) exports
  `@earendil-works/pi-mcp/oauth`:
  - discovery (protected resource metadata, then authorization server metadata), PKCE S256, the `resource`
    parameter, and an issuer check;
  - client identity: a pre-registered client id, a Client ID Metadata Document, or dynamic client registration
    (`clientRegistration: auto | dcr | cimd`);
  - `startMcpSignIn` / `completeMcpSignIn`: a sign-in in two halves that can be finished in another request;
    `startMcpSignIn` first tries to renew stored tokens;
  - `listenForLoopbackSignIn` + `waitForLoopbackSignIn`: a callback server on `127.0.0.1` raced against a
    redirect address the user pastes (`responseFromRedirectUrl` checks its path and `state`);
  - `createMcpAuthProvider`: the `authProvider` for `StreamableHttpTransport`. It sends the stored token, renews
    it before expiry and after a 401 (one renewal per process at a time, other processes kept out by the store's
    `withRefreshLock`), and throws `McpOAuthAuthorizationRequiredError` when only a new sign-in helps, also for
    `insufficient_scope`;
  - a state store interface (`McpOAuthServerStore`: `load`, `save`, `withRefreshLock`) the application provides.
- **The sign-in UX exists.** Provider sign-ins (`docs/LOGINS.md`, `src/core/logins.ts`) are short-lived sessions
  that the panel and the app poll about once a second: an `auth_url` event with the link, a `manual_code` prompt
  for the address the browser ended on, progress lines, then done, failed or cancelled. Callback flows already
  work from another device by pasting that address, and `callbackAddress` adds the `http://` Safari leaves off.
  The app's `SignInSheet` and `SignInFlow`, and the panel's `logins.js`, draw that session.
- **MCP connections** (`src/mcp/connection.ts`) have the states `disabled`, `connecting`, `online`, `offline`,
  `needs_key`, `failed`. Today a 401/403 means `needs_key`: the owner fixes a `{{secret:NAME}}` header.
- **Servers do not all ask.** A server may answer `initialize` and `tools/list` without a token and refuse
  only at `tools/call`, and some refuse without a 401 at all: a pay-per-call server answers an unsigned call
  with a normal tool result that says payment is required, and no `WWW-Authenticate`. The gateway can't wait
  for a challenge to learn that it should sign in.

## Decisions

1. **A server opts in: `auth: { type: oauth }`.** Settings, all optional:
   - `clientId`, and `clientSecret` as a `{{secret:NAME}}` reference, for an authorization server without
     dynamic registration; without them the gateway registers itself (`clientRegistration: auto`, client name
     "nHermes"). No Client ID Metadata Documents: they need an https page nHermes does not have.
   - `scope`: the scopes to ask for. Without it, the resource's advertised scopes; when the resource advertises
     none and the authorization server lists `offline_access`, the gateway asks for `offline_access`, so that
     the sign-in gets a refresh token and renews. (pi-mcp would otherwise send no scope.)
   - `callbackPort`, `callbackUrl`: for a pre-registered client whose redirect URI is fixed.
   - `authServerMetadataUrl`: for a server that names a wrong authorization server or none.
   A server with `auth` keeps `headers` (other headers still work), but an `Authorization` header with it is
   refused at load: the token is the gateway's.
2. **A server set to OAuth always sends its token, and doesn't connect without one.** With no tokens stored, the
   server is in the new state **`needs_sign_in`**: no connection, calls fail fast with "this server needs a
   sign-in (MCP, Sign In)", not sent. This follows from servers that never send a 401. A 401, or
   `McpOAuthAuthorizationRequiredError` from the auth provider (renewal refused, `insufficient_scope`), also
   moves a connected server to `needs_sign_in`, keeping its known tools declared like an offline server
   (`docs/MCP.md`, "Down servers"). `needs_key` stays for header keys.
3. **Tokens live in their own file, `<dataDir>/mcp-auth.json`, mode 0600**, not in `config.yaml`,
   `secrets.env` or `app.sqlite`. Like Pi's `auth.json`, a file holds credentials that the gateway rewrites on
   every renewal, and keeping them out of `app.sqlite` keeps them out of anything that reads or copies that
   database. One entry per server name, holding pi-mcp's `McpOAuthState` (with the server URL, which pi-mcp
   checks: state for another URL is ignored). Writes are atomic (temp file and rename). `withRefreshLock` is an
   in-process mutex per server: one process (`nhermes serve`) owns the file, and the CLI goes through the admin
   API like everything else (AGENTS.md, "one process owns each database" applies in spirit).
   - Renaming a server moves its entry; changing its URL, removing it, or turning `auth` off drops it.
   - Access and refresh tokens are registered with the log redactor as they are loaded and saved.
   - Backups (`docs/OPERATIONS.md`) include it, like `auth.json`. A restored copy whose refresh token was
     rotated since asks for a new sign-in; nothing worse.
4. **A sign-in is a short-lived session with the provider sign-in's shape**, so the panel and the app reuse
   their sheets: id, state (`waiting` · `prompt` · `done` · `failed` · `cancelled`), events (`auth_url`,
   `progress`), one prompt (`manual_code`), started and finished times, the outcome. The session machinery
   (timeouts, limits, cancel, the poll shape) is shared with `src/core/logins.ts` by extracting it, not copied.
   In memory only; a restart cancels open sign-ins.
   - **Start** runs `startMcpSignIn`. If stored tokens renew, it ends `done` at once ("Signed in again").
     Otherwise the session shows the authorization link and waits.
   - **The answer arrives by either path.** The gateway opens pi-mcp's loopback callback server on its own
     `127.0.0.1` (port from `callbackPort`, or the stored client's, or a free one). A browser on the gateway's
     machine completes it with no typing. A browser anywhere else lands on a page that can't load; the sheet
     asks for that page's address (`manual_code`), passed through `callbackAddress` and then
     `responseFromRedirectUrl`. Whichever comes first wins (`waitForLoopbackSignIn`).
   - Limits: one open sign-in per server, four per machine, ten minutes, cancellable. The callback server closes
     when the session ends.
   - **Done** reconnects the server at once, which lists its tools.
5. **Sign out** deletes the server's tokens (keeping its registered client, so the next sign-in skips
   registration), revokes the refresh token at the authorization server's `revocation_endpoint` when it has one
   (best effort, 5 s), cancels an open sign-in, and moves the server to `needs_sign_in`.
6. **A renewal that fails for good is told once per episode**, as provider sign-ins are
   (`docs/STATUS.md`, "OAuth refresh failures"): a notification "<server> needs signing in again", push kind
   `signin` with `mcpServer` instead of `provider`, so the app opens the server's settings. A working call or a
   new sign-in ends the episode.
7. **Remote management follows MCP's.** A member's servers are signed in to from any panel or the app under that
   member's "Let my other machines manage this one" switch, through `/federation/manage/…` (TLS-PSK), like
   provider sign-ins (`src/federation/logins.ts`). Only the session crosses (link, prompt, progress, the pasted
   address, which carries a one-time code bound to that machine's PKCE verifier). Tokens never do.
8. **The client API** (`docs/API.md`, with `profileId?` for a member's server like the other `mcp.*` operations):
   - `mcp.signIn` `POST /mcp/servers/:name/sign-in` → `{login}` (`conflict` when one is open: the client joins it)
   - `mcp.signInGet` `GET /mcp/servers/:name/sign-in/:id` → `{login}`
   - `mcp.signInAnswer` `POST /mcp/servers/:name/sign-in/:id/answer` `value` → `{login}`
   - `mcp.signInCancel` `DELETE /mcp/servers/:name/sign-in/:id` → `{login}`
   - `mcp.signOut` `DELETE /mcp/servers/:name/sign-in` → `{signedOut: true}`
   - `MCPServer` gains `auth: {type: "oauth", signedIn, expiresAt?, scope?, lastError?, open?}` (`open` is the id
     of a sign-in in progress) and the state `needs_sign_in`; its settings gain `auth`.
   - Event `mcp.changed {name}`: a server signed in or out, a renewal failed, or its state changed. (MCP has no
     event today; clients list again on it.)
   - Feature `mcp.oauth`. A client without it never sees `needs_sign_in` mapped to anything but "needs
     attention", which is fine: apps and gateways update together.
9. **CLI.** `nhermes mcp add|edit <name> --oauth [--client-id …] [--scope …]`, `nhermes mcp sign-in <name>`
   (prints the link, waits for the callback or a pasted address on stdin), `nhermes mcp sign-out <name>`.
10. **Approvals and profiles are unchanged.** Signing in is the owner's act in the panel, the app or the CLI. No tool
    signs in, and a profile can't read or change `mcp-auth.json` (the gateway's data directory is refused in every
    mode, `docs/SECURITY.md`).

## Phases

### O0. Fake OAuth MCP server

Test budget: 0 net (a helper; the phases after it exercise it).


A test helper beside the existing fake MCP servers: protected resource metadata, authorization server metadata,
dynamic registration, an authorize endpoint that redirects with a code (a test drives it like a browser), the
token endpoint with PKCE, refresh tokens that rotate (an old one used twice fails), short expiry, revocation, and
two modes for an unsigned request: a 401 with `WWW-Authenticate`, or a normal result that refuses (no 401).
The app repo's TestServer runs the same server so the app can be driven end to end.

### O1. Connections with tokens

Test budget: +6 (tokens sent, renewal, rotation and one shared renewal, refused renewal, URL change, redaction).


`config.ts` (the `auth` block and its checks), `src/mcp/auth-store.ts` (the file, the lock, redaction, moves and
drops), `connection.ts` (the auth provider on the transport, `needs_sign_in`, no connect without tokens),
`manage.ts` (view and warnings), the doctor line. Tests: tokens sent; renewal before expiry and after a 401;
rotation saved; two calls share one renewal; a refused renewal → `needs_sign_in` with tools kept; a URL change
drops tokens; tokens never in logs, events or the view.

### O2. Sign-in sessions

Test budget: +7 (callback, pasted address, wrong state, cancel/timeout, renew instead, scope default, sign out and notification).


The session machinery extracted from `src/core/logins.ts`; `src/mcp/sign-in.ts` on top of it. Tests: the
callback path; the pasted-address path, including one without `http://`; a wrong `state`; cancel and timeout
close the callback server; start renews instead of signing in when it can; `offline_access` asked for when
nothing else is advertised; sign out revokes and keeps the client; the once-per-episode notification.

### O3. API, federation, CLI

Test budget: +4 (API operations, member sign-in with the switch on, refused with it off, the CLI's options).


Operations, the event, the feature, the federation routes behind the manage switch, the CLI. Contract fixtures
for the app (`scripts/api-fixtures.ts`). Tests: a member's sign-in end to end over the PSK link with the switch
on, refused with it off, and no token in any response or log on either machine.

### O4. Panel

Test budget: +1 (the panel's routes for the sheet), otherwise checked in a browser.


`src/panel/static/mcp.js`: state "needs a sign-in", **Sign In** / **Sign In Again** / **Sign Out** (asked in the
page), the session sheet reused from `logins.js`, the editor's OAuth fields (client id, client secret as a key
reference, scope, callback port).

### O5. The app (separate repository)

Test budget: +5 in NHermesKit (decoding auth and the state, the operations, the generic sign-in flow, `mcp.changed`).


NHermesKit: `MCPServer.auth`, `needs_sign_in`, the operations, `mcp.changed`; `SignInFlow` made generic over
what it signs in to (provider or MCP server) instead of a second flow. Shared views: the server row and detail
show the sign-in state with **Sign In** / **Sign Out**; the editor gets an "Sign in with OAuth" section; the push
opens the server. TestServer runs the fake OAuth server. Tests in the package; checked on Mac, iPhone and iPad,
light and dark.

### O6. Live

On a deployed gateway with a real OAuth server (owner present, with their account): add, sign in from the app on
a phone (pasted address) and from the panel on the gateway's own machine if it has a browser (callback), call a
tool, wait out an expiry to see a renewal, sign out. Record what was verified in `docs/STATUS.md`.

## Risks

- **No refresh token.** A server that issues none needs a sign-in each time the access token expires. The
  `offline_access` default addresses the common case; the server view shows when the token expires.
- **Loopback redirect URIs.** OAuth 2.1 and RFC 8252 allow `http://127.0.0.1` with any port for native clients,
  but an authorization server may refuse them at registration. Then the owner pre-registers a client
  (`clientId`, `callbackUrl`).
- **Servers that refuse without a 401** can't tell the gateway that a token went bad. A call then returns the
  server's own refusal as a normal result; the model sees it, and the owner can sign in again. The gateway does
  not try to read meaning into result text.

## Later: one server, shared by several machines (proposal; now planned in `docs/MCP-SHARED.md`)

Today a server belongs to the gateway that configures it, and other machines reach it only by delegating to a
profile there (`docs/MCP.md`, decision 8). A simpler model for the owner: **a server lives on one machine (its
home), and the owner ticks which other machines may use it.** Those machines' profiles get `mcp:<name>` like a local
server, and their calls go over the member link to the home machine, which makes them.

- One sign-in and one token for the whole network: no machines refreshing the same rotating refresh token,
  and one account for a pay-per-call server.
- It also covers servers only the home machine can reach (a service on a laptop's `127.0.0.1`).
- Approvals stay where the call starts (that machine's profile and chat); the home machine checks that the calling
  machine was given the server, and logs the call under its name.
- The cost: the server is offline to everyone while its home machine is. A server every machine can reach could
  later get "connect from each machine" instead, with a sign-in on each.

This needs its own plan (tool snapshots shared over the roster, a federation call route, availability across
two hops). The OAuth work above fits it unchanged: tokens stay on the home machine.

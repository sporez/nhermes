# Operations

One process, `nhermes serve`, owns everything: the client API, the Hermes-compatible API, the scheduler, and two
SQLite files. Tested on Debian 13 (the hermes VM) and macOS.

## Install with the script (Linux or macOS)

```sh
curl -fsSL https://raw.githubusercontent.com/sporez/nhermes/main/scripts/install.sh | sh -s -- [--join <code>] [--name <machine>] [--port <port>]
```

`scripts/install.sh` installs Node 24 in `~/.local` when the system has none, puts the code in
`~/nhermes`, writes a starter config in `~/.config/nhermes` (data in `~/.local/share/nhermes`) the first
time, and runs the gateway as a systemd user service (Linux) or a launchd agent (macOS,
`com.nhermes.gateway`, logs in `~/Library/Logs/nhermes.log`). With `--join` it joins the network the code
comes from. Running it again upgrades the code and restarts the service; config and data stay. An
existing `~/nhermes` that is not a git checkout is moved aside first. Afterwards, set the model and its
key (below) and reload.

## Install by hand (Debian/Ubuntu, as an unprivileged user)

```sh
# Node 24 (official build, user-local)
cd ~/.local && curl -fsSL https://nodejs.org/dist/v24.21.0/node-v24.21.0-linux-x64.tar.xz | tar xJ
export PATH=$HOME/.local/node-v24.21.0-linux-x64/bin:$PATH

# Code
git clone https://github.com/sporez/nhermes ~/nhermes && cd ~/nhermes && npm ci --omit=dev

# Optional features
sudo apt-get install -y google-chrome-stable      # or: npx playwright-core install --with-deps chromium
sudo apt-get install -y poppler-utils             # PDFs sent from the app reach the model as page pictures (doctor warns without it)

# Config
mkdir -p ~/.config/nhermes && ~/nhermes/bin/nhermes init ~/.config/nhermes
$EDITOR ~/.config/nhermes/config.yaml    # profiles, model, port (see deploy/config.example.yaml)
$EDITOR ~/.config/nhermes/secrets.env    # NHERMES_TOKEN (generated), provider keys, PUSHOVER_*
```

Model credentials: put provider keys in `secrets.env` (`CEREBRAS_API_KEY=…`, `OPENROUTER_API_KEY=…`), or
point `pi.authPath` / `pi.modelsPath` at a Pi `auth.json` / `models.json` (subscriptions and custom
OpenAI-compatible endpoints such as a local server).

OpenRouter is paid beforehand and turns a request down (402) unless the credit covers the longest reply it asks for. The gateway asks
it for at most 65,536 tokens (`src/models/reply-limit.ts`), so a model at $15 per million tokens needs about $1 of credit to answer.

Catalog providers need only their key. Set `NEURALWATT_API_KEY` (Keys tab, the client API or
`nhermes secret set NEURALWATT_API_KEY`) and the gateway fetches Neuralwatt's model list at once, offers
it in the pickers as `neuralwatt/<model>`, refreshes it every 12 hours and keeps the last list for starts
without the network; removing the key withdraws the models, and profiles still set to one say they need the
key. A key replaced while the list is being fetched is tried as soon as that fetch ends. No restart, no
`models.json`. A provider that `models.json` defines itself is left to that file, so delete its entry there
to switch to the automatic list. Adding another such provider is one adapter in `src/models/` (see `neuralwatt.ts`), listed
in `CATALOGS` in `src/models/catalogs.ts`. `scripts/neuralwatt-models.ts` still prints a `models.json`
for the Pi CLI. A profile's `model:` in config is its default;
its chats follow it unless one was switched in the app. Sharing them with a running Pi CLI is
safe: Pi's credential store locks the file during OAuth refresh.

## Run as a service

systemd user unit (`deploy/nhermes.service`):

```sh
loginctl enable-linger $USER                     # keep user services running without a login
mkdir -p ~/.config/systemd/user && cp deploy/nhermes.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now nhermes
journalctl --user -u nhermes -f                  # JSON-lines logs, secrets redacted
```

A chat that stopped or hung shows in the log as `model call failed` (the model, how long the call ran, the
provider's error), `model call will be retried` and `run did not complete`, each with the chat's id. A provider
has 2 minutes to start answering before the call fails and is retried.

Rootless Podman works the same way: run `node src/cli.ts serve` in a `node:24-bookworm` image with
`~/.config/nhermes` and the data directory mounted as volumes, behind a Quadlet `.container` unit.
The service is a single process; do not run two against one data directory.

## Connect the nHermes app

The nHermes app (Mac, iPhone, iPad) speaks the gateway's own client API at `/api/v1` (`docs/API.md`). In
its first-run screen or Settings, give the gateway's address (`http://<host>:9119`, the Tailscale name, or an
HTTPS reverse proxy) and the token (`NHERMES_TOKEN`). The token travels as `Authorization: Bearer`; a wrong
one gets HTTP 401 / WebSocket close 4401. Keep the port off the internet: use Tailscale or a TLS proxy. Any
other client can use the same API; `node scripts/api-fixtures.ts <folder>` records sample answers and event
streams from a throwaway gateway, for a client's tests.

### Automatic chat titles

In the panel, open **Gateway → Chat titles**, turn on **Automatically name new chats**, choose a title
model and save. The setting is off by default and takes effect immediately on the machine running the profile.
Use the chat's own model or choose a separate model from the providers connected to that machine.
The equivalent in `config.yaml` is `chatTitles: { enabled: true, model: null }`. Replace `null` with
`provider/model` to use a specific model.

Naming sends the start of your opening message to that model, with known secrets removed. If the topic
is unclear, it may also use the next message. These extra requests can incur charges. The title model
gets no attachments, tool output or profile replies. Chats you name yourself keep their titles.

### Fast mode

Some OpenAI and Anthropic models can answer faster for about twice the price. Turn it on for one chat in the app's model
picker, or for all of a profile's chats in its settings (app or panel) or with `fast: true` in its config entry; it is off
by default. Scheduled tasks and bots stay at normal speed unless you turn it on in the task's or the bot's own chat. With a
ChatGPT sign-in it uses up the plan's allowance faster. If the provider refuses a fast request, the answer comes at normal
speed. Which models have it comes with the software: `npm run update-pi` refreshes the list from
models.dev (`npm run fast-models` does only that).

### Suggested replies

In the panel, open **Gateway → Suggested replies** and turn on **Suggest a reply in the app's message box**. When
a profile has answered in a chat you have open, a model writes what you might send next, and the app shows it in
grey in the empty message box. It is off by default, takes effect immediately, and is set on the machine
running the profile. In `config.yaml` it is `replySuggestions: { enabled: true, model: null }`, with `null` or
`provider/model` as for titles.

Each suggestion is one extra request, which can incur charges. It sends the conversation's recent messages, yours
and the profile's (up to about 15,000 tokens), with known secrets removed, and no tool output or file contents. A small, fast model is
enough. Reasoning is left off where the model allows that; a model that always reasons works too, but its
suggestions come later and cost more. The app's **Settings ▸ Usage** shows what suggested replies and chat titles used,
each on its own line.

If naming fails, the chat keeps its first line. After the profile successfully answers a later message
from you, the gateway tries once more with the original redacted text. For example, if the provider
asks you to sign in again, sign in and continue the chat. The `chat-titles` warning in the gateway log
gives the reason and whether the request was a retry. It omits your message and the provider's reply.

### Notifications

The nHermes app gets push notifications straight from Apple: approvals (with Approve once and Deny on the
notification), a profile's questions, finished and failed turns, scheduled-task results and the `notify` tool. It
needs an APNs key from the Apple developer account the app is signed with (Certificates, Identifiers &
Profiles → Keys → a key with Apple Push Notifications service). Download its `.p8` file once, then:

```yaml
# config.yaml
push:
  apns:
    keyId: ABC123DEFG     # the key's Key ID
    teamId: XYZ987TEAM    # the account's Team ID
```

```sh
base64 < AuthKey_ABC123DEFG.p8 | tr -d '\n'   # copy what this prints
nhermes secret set APNS_AUTH_KEY                # paste it when asked (or set it in the panel's Keys)
nhermes reload
```

The app registers each device when it connects. A reply you are reading on one device is not pushed to the others;
approvals and questions always are. Apple sees the notifications' text (the gateway removes
known secrets first). The doctor reports the key and the devices.

Pushover works alongside it, or alone: set `PUSHOVER_USER_KEY` and `PUSHOVER_APP_TOKEN` in `secrets.env` (or
Keys in the panel). In a network, a machine with no transport of its own forwards its notifications to a
member that has one, so one setup is enough; the gateway the app is connected to notifies for chats with
other machines' profiles, and the machine running the profile stays quiet for them. A gateway that still held
Vory's notification registrations (`<data>/vory/`) removes them at its next start.

### Cards

A profile can show the owner a card in the app instead of a wall of text. Every profile has the `show` tool, whatever its
`tools:` list, and uses it in three ways, most specific first:

- **A result the app draws.** MacBridge's Calendar, Reminders, Contacts, Weather, Places, Travel time and status
  results, the scheduled-task tools' results and a fetched page end with a line that names the card, for example
  "(The owner can be shown this as a Weather card: show {from: ...})". Any other tool's result gets such a line when its
  shape is a list (an object holding one list of items that each have an `id` and a `title` or `name`) or plain facts
  (an object of up to 30 short values); anything else gets no line, so the profile puts what matters in its reply.
- **A card the profile builds** from what it found: `weather` for the conditions or forecast somewhere (from any source,
  so a profile without MacBridge can show weather too), a `chart` for numbers, then a `list`, `facts` or `links` card. A built
  list or links card that only repeats a result the profile could have shown as it is gets refused, with the handle to
  use instead.
- **A small diagram or layout** as `html`, last. The gateway removes scripts, frames, forms and remote content from it
  before it is kept, and the app draws what is left with scripts off and no network.

The owner sees the card with the profile's reply, and the profile is told what was shown, so it does not repeat it. Where the
app cannot draw a card (a notification, a scheduled task's summary), the card's caption stands in for it as
`[Card: <caption>]`. Another profile reading it (the answer to a task it handed over, on this machine or another, or a
group chat) gets the caption and, as text, what the card says (up to 20,000 characters a card); a picture stays in the
chat it was shown in. Cards need an app that lists `cards` in the hello's `features`
(`docs/API.md` "Cards"). Nothing to configure.

### Questions

When a profile needs your choice before going on (which restaurant, which of two files), it asks with its `ask`
tool, which every profile has. The question appears in the app as a card under the profile's reply, in Waiting for You,
and as a notification; the profile waits, and carries on in the same turn once you answer. Typing a reply in the
chat answers it too. A question waits a day unless you answer, dismiss it or stop the run (`defaults:
questionTimeoutS` in `config.yaml`, in seconds; it applies at once), and in a scheduled task's run no longer
than the task's next occurrence. A profile on another machine asks through the machine your app is connected to,
like its approvals. Profiles are told never to ask for passwords or keys this way.

When a profile needs a password, a one-time code or a token only you have, it shows a private card in the app. What you fill in goes to
the gateway, never to the profile, for the site or the one command the card names (`docs/SECURITY.md` "Passwords and codes you fill in"). Profiles with
the Web, Browser, Spaces or Shell tools can ask. For a site open in one of a profile's spaces the card names the space and warns you: the profile controls it. A key you will need again belongs in Keys (`nhermes secret set`).

### Group chats

A group chat is two to six profiles sharing one log (`rooms.*` in `docs/API.md`; the app has no screen for it
yet). Each message goes to the profiles it @mentions (`@ops`), or to all of them when it mentions none (`@all`
and `@everyone` work too). They answer one at a time, may pull each other in with `@name`, and stay quiet
when they have nothing to add. You get one notification when they are done. A profile that needs your approval
shows "<profile> is waiting for your approval" in the room; the approval is asked in that profile's own room
session, which is listed at the top of the chat list while it waits. Disbanding a group stops a running
turn; the log stays in `app.sqlite`. Other machines' profiles in the network can join too (`@media-media`):
they answer on their own machine, and their approvals come to you here. A machine that is offline makes its
profile's turn fail; the others carry on.

## Administration

```sh
nhermes status                          # profiles, running sessions, jobs, notifier
nhermes memory main [search words]      # list/search; `add <text>`, `rm <id>`
nhermes host trust ops                  # show a profile's SSH host key fingerprints, trust after you compare
nhermes backup [--out file] [--secrets] # consistent online backup (.tar.gz) made by the running gateway
nhermes restore file [--with-config]    # gateway must be stopped; previous data is kept aside
```

Profiles, their tools, skills and hosts are edited in `config.yaml`, then applied with `nhermes reload` (or
`systemctl --user reload nhermes` / SIGHUP). Profiles and `defaults` apply at once, including to existing
chats on their next message; `reload` lists anything that still needs a restart (server address, data
directory, time zone, approval timeout). A file that does not load is refused and the running
configuration stays. The admin API (`/admin/config`, `/admin/profiles`, `/admin/gateway`) makes the same edits
and keeps the file's comments.
Through the client API (`docs/API.md`) a client can edit a profile's instructions, description, default model,
reasoning, approval mode, who can use it, tool groups, skills and scheduled tasks (with their own mode); create and
remove profiles; manage MCP servers; sign machines in to model providers; see and edit memory; manage the
network and its switch; set and clear keys (also on other machines); see open spaces and the permission
reviews; check for updates, update, roll back, restart and reload the configuration; show the addresses and
token to connect a device with, and make a new gateway token; run the doctor and read recent logs; see usage
analytics; and browse the profiles' workspaces read-only. The nHermes app has screens for some of these so far (scheduled tasks, MCP servers);
the panel covers most of the rest.

Profiles with the `self` tool group can make these edits too, each one shown to you as an approval card with
the change as a diff. Any such profile can change its own description, instructions, model, thinking, fast mode, global
skill opt-ins and its own skills (`__KEEP_DIR_PROFILES__/<name>/skills`). A profile with the **Manage nHermes** tool group
(`gateway`; older configs' `trusted: true` becomes it at startup) can also edit, add and remove
other profiles, change gateway defaults, time zone, ground rules, hidden model providers and Jev settings,
manage global skills, reload, and update or roll back the software. Never by a profile: secrets, tokens, the
panel password, the network, backups, host keys and shared memory spaces. Work from other machines cannot
change settings; a scheduled run's change asks you like any other, and its card waits until the task comes
due again. Before each profile-made edit the previous file is kept as
`config.yaml.prev`; to undo, copy it back and run `nhermes reload`. Each change is in the audit log.

## Web control panel

Every gateway serves a control panel at `http://<machine>:<port>/panel/` (the root URL redirects there):
profiles with their settings, skills and system prompt (and other machines' profiles under Remote profiles, where
those machines allow it in their Network settings), the network (invite, join, remove), sessions, memory, keys,
pending approvals and the Jev review log, scheduled jobs, gateway settings and software updates. It is
open to anyone on the LAN until you set a password with `nhermes panel password` (or on its Gateway
screen); `nhermes panel password --clear` removes it. Set `panel: { enabled: false }` to turn it off, or
`server.host: 127.0.0.1` to keep the whole gateway on the machine. The panel never needs the gateway
token; Gateway → Connect a client shows the addresses to enter in the nHermes app and the token on request.

## Keys and tokens

`secrets.env` holds the gateway token and API keys. Manage it from the panel's Keys tab or with
`nhermes secret list`, `nhermes secret set NAME` (asks for the value without showing it) and
`nhermes secret rm NAME`. Values are never shown again; changes apply at once except the gateway token
and Pushover keys, which need a restart; a model provider counts as set up, and its profiles stop asking for a
key, as soon as the key is set. Keys names the provider a provider's key belongs to, and lists an unset one
when a profile is waiting for it. So do the sign-in lists (`nhermes auth list`, the Logins tab, the app) for a
provider such as Neuralwatt, which is otherwise not there until its key is set. A variable set by the
service's own environment (for example in the systemd unit) wins over the file and is read-only here.
"Generate new token" shows a new gateway token once: enter it in the app and restart the gateway. A key can
also be set on other machines in the network, on those that allow "Let my other machines manage this one" (off by
default, under Network). From the nHermes app a key can also be set on one member only, without saving it on
this gateway.

A profile or bot can use a key in its web requests only once you give it to them: under "Who can use it" on the key (Keys tab,
or when adding the key), or in the profile's own Keys section (Profiles tab; in the app, the profile's settings). A profile's
keys are its `secrets:` list in `config.yaml`; a bot's are its own. A key also goes only to sites you allowed: when a profile or
bot asks for a key it hasn't been given, or would send one to a new site, you get a card ("Let Ops use UNIFI_API_KEY with
unifi.example.com"), and allowing it holds from then on. The key's page lists its sites, to take one back. The gateway token,
the notification, push and review keys and the model providers' keys are never given to anyone.

After updating to this version, the first use of each key on each site asks once, and a bot has no keys until it asks or you
give it some (before, it used its profile's). Removing a key now also takes it from every profile and bot.

## Signing in to model providers

For providers that use a subscription or account login (xAI/Grok, ChatGPT, OpenAI Codex, GitHub Copilot,
Kimi, Anthropic and others), sign in without the `pi` CLI: from the panel's Logins tab, from the nHermes app
(Sign-ins in its settings), or from the command line. The app uses the client API (`docs/API.md`, "Provider
sign-ins"), signs in this gateway or a member (under the same switch as below), marks the profiles that need a
sign-in (and, apart from those, the ones whose provider only needs a key), and opens the right sign-in when its
"needs signing in" notification is tapped.

- `nhermes auth list` shows the providers, whether each is signed in, set by a key, or neither, and the
  last sign-in failure if there was one.
- `nhermes auth login <provider>` starts the provider's own sign-in on this gateway and prints what to do:
  a code and a link to approve on any device, or a link to open (when the browser ends on a page that
  cannot load, copy that page's address and paste it at the prompt). Keys and other prompts are typed without
  showing them. Ctrl-C cancels it. A login that is not finished is dropped after 10 minutes (or when the
  code expires).
- `nhermes auth logout <provider>` removes this machine's login.
- Add `--machine <member>` to any `auth` command to sign in another machine of the network. This gateway
  forwards the calls over the encrypted link (`/admin/remote/<member>/logins`); the code, link and prompts
  appear in your terminal, and the login is saved on that member. It works only when that member has
  "Let my other machines manage this one" on (in its Network settings, off by default). Otherwise it answers with that message.

The login is made by the running gateway and stored in `pi.authPath` on that machine (default
`~/.pi/agent/auth.json`, shared with the Pi CLI there); tokens never leave it. The provider's models show
up in the pickers at once, and leave when you log out. Providers that take only an API key are set under
Keys (`nhermes secret set`), not here. Plan: `docs/LOGINS.md`.

When a provider's sign-in can no longer be refreshed (the token was revoked or expired for good), a model
call on it fails with "OAuth refresh failed". The gateway then:

- shows the failure as the provider's last error in `nhermes auth list`, the Logins tab and the app;
- sends one notification, "<Provider> on <machine> needs signing in again. Sign in from the app, or the
  panel's Logins tab."
  (through the usual notifier, so a machine with no transport forwards it to a member that has one). It
  does not repeat until the provider has worked again or been signed in again, even across a restart;
- marks the profiles that use that provider in the Profiles tab ("Needs sign-in: <provider>", linking to Logins)
  and in the app.
  The mark also shows for a provider that has no sign-in and no key at all; one that takes only a key reads
  "Needs a key: <provider>" and links to Keys. A profile whose model's provider is not on the machine, with no
  key known to be missing (a mistyped or removed provider, or a model list that could not be fetched with the
  key that is set), reads "Provider not available: <provider>". All are read without the network. Members'
  profiles are not marked.

Signing in again, or one successful model call on the provider, clears all three. An ordinary API error or
rate limit is not a sign-in failure.

## Permission review (Jev)

Profiles run in one of three approval modes (`approvals.mode` per profile, `defaults.approvals` for the gateway;
`docs/SECURITY.md`): **ask** (every change asks), **smart** (Jev answers first) and **yolo** (changes run).
Reading never asks. The always-ask list (wiping or checking disks, rebooting, SSH access and passwords,
firewalls, and on a Mac scripting other apps or reaching the Calendar, Reminders or Contacts outside MacBridge)
and changes to nHermes ask in every mode; the gateway's own files are refused. Older names still
load: `manual` is ask and `off` is yolo, and the gateway rewrites them in config.yaml at startup, along with
removing the per-profile `approvals.ask`, `deny` and `allow` lists, which are no longer used.
A chat can have its own mode (set in the app), and so can a scheduled job (the panel's Status tab, each job's
Approval mode, or `jobs.update` in the client API). Only you set either; a profile's own schedule tools cannot.

In smart mode, with `OPENROUTER_API_KEY` set (Keys tab), every change goes to Jev before a card: a confident
allow (default 80%) runs without a card; otherwise the card shows Jev's odds (Jev gives no reason). Without
the key, smart asks like ask. Jev is a net for a profile gone wrong, not a gate on ordinary work: it judges what
a command does, including inside an ssh call, and reads the profile's description to know its job. Never left to
Jev: the always-ask list, ask mode, scheduled jobs set to ask, and work another machine's profile started (your own
chat relayed from the app on another member is reviewed like a local one). The call, the profile's last few
calls, your last 8 messages in that chat and the profile's reply just before your latest message go to
OpenRouter/TypeSafe, with known secrets removed. Settings: Gateway tab or `review: { jev: { enabled,
allowThreshold, timeoutMs, keyEnv } }` in config.yaml. Every review is listed in the panel's Status tab.

## Spaces

Profiles can open disposable Linux desktops on the gateway host, through the `cua` command (host setup, the
firewall and the design: `docs/SPACES.md`). Nothing needs configuring when `cua` is on the `PATH`; every key is
optional:

```yaml
spaces:
  cua: cua           # the command, or its full path
  image: linux       # what `cua sb create` is given
  perProfile: 2          # open spaces one profile may have
  total: 3           # open spaces on this gateway
  idleMinutes: 30    # an unused space is deleted after this long
```

The gateway keeps no record of spaces: at start and once a day it deletes every sandbox named `nhermes-<tag>-*`
that `cua sb ls` shows and it does not hold (`<tag>` is four hex characters of a hash of the gateway's data
directory, so two gateways on one host never delete each other's spaces), and closing the gateway deletes the open ones. Without `cua`, a profile
that tries to open a space is told the host needs it. A profile gets the tools from the **Spaces** tool group
(`spaces`, which also holds the desktop tools for use inside a space; `docs/COMPUTER_USE.md`). Listing spaces
reads, and every other space tool, opening one included, is a change, also in work another machine's profile started.

The panel's Status tab lists the running spaces (profile, how long open, last used, "being watched" or "you have control") with Watch,
Take control and Delete buttons for each; Watch and Take control open the space's live desktop in a new tab. A profile
offers the same view in a chat with `space_view`, and the app opens it through the gateway it is connected to,
also for a member's profile (`docs/SPACES.md` "Live viewer"). The view is served on the main port under
`/spaces/view/` without the gateway token (its link carries its own key and ticket, valid for new connections for
ten minutes), so an HTTPS reverse proxy in front of the gateway needs to pass that path and WebSocket upgrades on it.
The section appears only while a space is open. The doctor (in the app, or the client API's `actions.start` with kind `doctor`) has a Spaces
section when `cua` is installed or a profile has the `spaces` tool group: it checks that `cua` runs, that containers
use gVisor (a warning if they would use plain runc), and that the `nhermes-spaces-firewall` unit is active
(on a host without systemd it says it cannot check). Each is a warning with what to do, never a failure.

## MCP servers

An MCP server that speaks Streamable HTTP can give tools to the profiles you pick (`docs/MCP.md`). Each server is
a tool group `mcp:<name>`; a profile gets it by listing it under `tools:`, and no profile gets it by default.

```yaml
mcp:
  servers:
    calendar:                       # lower-case letters, digits and -
      url: https://mac.example.com:8443/mcp
      description: Calendar, reminders and contacts on my laptop   # shown to the profiles and in the panel
      headers:
        Authorization: "Bearer {{secret:CALENDAR_MCP_TOKEN}}"     # the value lives in secrets.env (Keys)
      tools:
        readOnly: ["list_*", "get_*", "search_*"]  # these change nothing: no approval asked
        # include: ["*"]  exclude: []               # which tools are exposed at all
      # exposure: deferred   # many tools: profiles find them with tool_search instead of seeing them all
      # timeoutS: 60   maxTimeoutS: 300   healthCheckS: 60   enabled: true   trustReadOnlyHint: false
      # acceptAnyCertificate: true   # https with a self-signed certificate on your own network: not checked at all
      # maxResultKB: 64   # most text of one result profiles get (4 to 256); longer is cut to whole entries, and they are told
profiles:
  - name: helper
    tools: [memory, web, mcp:calendar]
```

- **Approvals.** A call to a tool that is not read-only asks first in ask mode and goes to Jev in smart mode;
  "Allow all … calls in this chat" on its card lets it through for the rest of that chat. Read-only comes from you (`tools.readOnly`); `trustReadOnlyHint: true` also counts the
  server's own hints, which the MCP spec says are untrusted unless you trust the server.
- **Offline is normal.** The gateway starts and works whatever the servers do. A server that is away keeps
  its last known tools; a call to it fails within a few seconds and the profile is told the call was not sent.
  The gateway retries with backoff (up to every 5 minutes) and logs only when a server goes away or comes
  back. A call that may have reached the tool (the connection dropped after sending, or no answer in time)
  is never repeated automatically; the profile is told it may or may not have run.
- **Long results.** A profile gets at most 64 KB of text from one call; raise or lower it per server with
  `maxResultKB` (4 to 256), or as "Longest result (KB)" in the panel's MCP tab or the app's server editor. A
  longer result is cut to whole entries (JSON list items, sections, paragraphs), keeping the start, the parts
  that match what the profile asked for and the links of what was left out. The profile is told it was cut and to ask
  for less at a time. What the app shows as a card is never cut.
- **Keys.** Put the token in Keys (`nhermes secret set CALENDAR_MCP_TOKEN`); setting it reconnects the
  server. A refused key shows as "needs a key" and is retried every 30 minutes or when the key changes.
- **Self-signed certificates.** A server whose certificate is not trusted (self-signed, expired, made for another
  address) shows as "certificate not trusted", says what is wrong, and gets nothing sent. "Connect Anyway" in the app or the
  panel (`acceptAnyCertificate: true`, `nhermes mcp edit <name> --accept-any-certificate`) connects without checking it.
  The connection is still encrypted, but another machine on the way could pose as the server and read what is sent, the key
  included, so use it only on your own network. It covers that server's host only: a sign-in through another machine is
  still checked. `--check-certificate` turns the check back on.
- **Protocol.** The client is Pi's and speaks MCP 2025-11-25 (with an `initialize` handshake). A server that
  refuses the handshake is tried with the newer stateless 2026-07-28; one that refuses both is shown as set up wrong.
- Plain `http://` to another machine works, with a warning: the headers travel unencrypted unless the
  network encrypts them (Tailscale, WireGuard). Changes to `mcp.servers` apply at once, no restart.
- **Panel, MCP tab:** each server's state (online, offline since…, needs a key, set up wrong, turned off),
  its tools with their approval (read-only or asks first) and the server's own descriptions, what changed in
  its tool list and when, and Add / Edit / Test / Refresh tools / Turn off / Remove. Give a profile a server in the
  Profiles tab (tool group `mcp:<name>`). Header values are typed as `{{secret:NAME}}`; a credential typed
  directly is refused, and one written into config.yaml by hand is never shown.
- **CLI:** `nhermes mcp` lists the servers; `nhermes mcp show <name>` shows one with its tools and changes;
  `nhermes mcp add <name> --url … [--header 'Authorization=Bearer {{secret:NAME}}'] [--read-only 'list_*']
  [--description …] [--exposure deferred]`, `edit`, `test`, `refresh`, `enable`, `disable` and `rm` do the rest.
  A server that signs in with OAuth: `nhermes mcp add <name> --url … --oauth [--client-id ID] [--client-secret
  '{{secret:NAME}}'] [--scope S] [--callback-port N]` (`edit` takes the same and keeps what it is not given;
  `--no-oauth` turns it off). `nhermes mcp sign-in <name>` prints the link and waits: a browser on the gateway's
  machine finishes it by itself, or paste the address of the page a browser elsewhere ended on and press Enter;
  Ctrl-C cancels. It exits 0 once signed in, otherwise non-zero. `nhermes mcp sign-out <name>` removes the tokens.
  The doctor (the client API's `actions.start` with kind `doctor`) lists each server; one that is away is a warning, never a failure.

## Network of gateways

Every machine runs the same gateway; together they form one network of equals (`docs/FEDERATION.md`).

- Add a machine: on any member run `nhermes invite`, then on the new machine `nhermes join <code>` and
  confirm. The code works once, for ten minutes. The new machine is introduced to every other member.
- `nhermes members` lists the members and whether they answer; `nhermes members remove <name>` removes
  one from the whole network; `nhermes leave` takes this machine out.
- Members find each other at `node.url` (config) or, without it, the machine's LAN address and port.
  Set `node.url` when that guess is wrong (several interfaces, Tailscale only). `node.name` defaults to
  the host name.
- Members talk encrypted on a second port: the main port + 1000 (10119 with the default 9119), or the
  next free one, or `server.federationPort`. Open it between the machines if a firewall sits between
  them. The panel (Network) shows the port and whether each member is encrypted. Members talk only
  encrypted: a machine on a version without the encrypted port must be updated before it can join, and
  a member the panel marks "No encrypted link" must be removed and joined again.
- A gateway that moves (another port or IP) tells the other members by itself on its next tick.
- "Let my other machines manage this one" (in Network settings, off by default; `federation.managed`) lets
  the other members' panels, and the apps connected to them: create, edit and remove this machine's profiles,
  whoever can use them (`docs/REMOTE-PROFILE-EDITS.md`); see, run, change, make and delete its scheduled tasks and open
  their chats; turn their skills on and off; read every profile's system
  prompt; add, edit, remove and test its MCP servers (key values stay here, see `docs/MCP.md`); change its
  gateway settings (defaults, time zone, hidden model providers, permission review, added rules); start,
  answer and cancel provider sign-ins here, and sign this machine out, also with `nhermes auth --machine`
  (`docs/LOGINS.md`; the sign-in is saved here and no token is sent to them); set keys in its secrets.env; update nHermes
  here and restart it, after a backup ("Update all machines" below);
  and, in work another machine started here, ask you to change its settings (each change a card). It replaced
  three switches; it starts on only on a machine that had all three on. The panel lists
  exactly these under the switch. Hosts, workspaces, SOUL files, key names, the address and port stay
  editable only here, and the built-in ground rules come with the software.

## Data

`dataDir` (default `data/` next to the config; the VM uses `~/.local/share/nhermes`):

| Path | Contents |
|---|---|
| `durable.sqlite` | Pi Durable: conversations, runs, tool tasks (owned by Pi Durable) |
| `app.sqlite` | sessions catalogue, memory (FTS5), jobs and run history, approval rules, audit log, persistent bots and their opportunities and history |
| `workspaces/<profile>/` | each local profile's working directory; `uploads/` in it holds what was sent from a client, each upload with its id (kept until removed by hand) |
| `browser/<profile>/` | browser profile (cookies, logins) and screenshots — treat as sensitive |
| `ssh/known_hosts` | pinned host keys for remote profiles |
| `update-backups/` | the backups made before "Update all machines" updated this one, secrets included (the last three; restore one with `nhermes restore`) |
| `pi-update/` | Pi updates: the Pi installed here ahead of the code (`override.json`), an update between its install and its first start (`upgrade.json`), the store as it was before that start (`durable-before/`), the last try's output (`last-try.log`) and, while one is tried, the test copy |

## Persistent bots

Bots (`docs/PERSISTENT-BOTS.md`) are made, changed, paused and deleted in the nHermes app's Bots section (or through the
client API, `docs/API.md` "Bots"); there is nothing to configure in config.yaml. Talk to a bot in its chat: what you
tell it to watch or stop is kept in its notes. A bot uses its profile's model unless it has its own, and its background
looks spend tokens only when its chats have something new, within its daily token budget (default 5,000,000 on a provider you signed in to, 1,000,000 on one that takes a key), which the app
shows with its usage. Its chat is not limited. A bot can write to you first (at most 12 times a day); its settings have a switch for that. What can wait it brings up the next time you
write to it. Its log lines are under the
`bots` scope (a fixed reason when a cycle fails, never the provider's text). Pause a bot to stop it at once.

## Backup, restore, upgrade

Profiles were called bots before 2026-12-21 (`docs/PERSISTENT-BOTS.md`). Update every gateway in the network
and the app together: the client API and the member link use the new names only. A `config.yaml` that still lists
`bots:` is read as it is and rewritten once at start to `profiles:` (the old file is kept as `config.yaml.prev`).
The folders `bots/<profile>/` keep their name.

For Projects, update the gateway and member gateways hosting project chats before updating the
native app. The gateway upgrades the existing sessions in place. Project settings, notes and
extracted document text live in `app.sqlite`. Keep the original files separately.

- Backup: `nhermes backup` (cron it, e.g. a systemd timer, and copy the file off the machine). A backup holds
  chat transcripts and the profiles' browser logins, so it is written owner-only (mode 0600); keep it that way
  when you copy it. Secrets (`secrets.env`, and the keys you share with other members) are excluded unless
  `--secrets`; without it, members must join again after a restore. The panel password is kept either way.
  The OAuth sign-ins of MCP servers (`data/mcp-auth.json`, owner-only, rewritten at every token renewal) are
  included; a restored copy whose refresh token was renewed since asks that server to sign in again.
- Restore: `systemctl --user stop nhermes && nhermes restore file && systemctl --user start nhermes`.
- **Update all machines** from one of them: the panel's Gateway tab → "Update all machines", or `nhermes update --all`. The other machines go
  first, one at a time, then the one you started it from. Each waits until no chat runs and no space is open, makes a backup, updates, restarts and is
  checked. One that is off is updated once it is back, for up to a week. If one fails, the rest are left as they are and you get a notification.
  The others need "Let my other machines manage this one" on, and a version that has this (2026-12-30): update older ones once by themselves.
  The command prints each step and exits with 1 when one failed.
- Upgrade one machine: the panel's Gateway tab → Software → "Update now", or `nhermes update` (`--check` lists what
  is new; `nhermes update rollback` goes back to the version before). It fast-forwards the git checkout,
  reinstalls packages when the lockfile changed, and restarts through systemd/launchd; it refuses local
  changes or a version that needs a newer Node (then rerun the install script). By hand:
  `git pull && npm ci --omit=dev && systemctl --user restart nhermes`. `app.sqlite` migrations run
  forward automatically at start (`schema_version`); Pi Durable migrates its own store, and an older
  version cannot open it after that (the update to Pi 1.10.0 is such a step): `nhermes update rollback` past
  one needs the backup taken before it. Take a backup first; the six Pi packages are pinned together (see `UPSTREAM.md`) and `npm run test:upstream` checks
  the API we rely on after a bump.
- Pi updates: the panel's Gateway tab → "Pi (the engine)", or the nHermes app's Settings, shows when npm has a
  newer Pi (checked daily, or "Check now") with a link to what is new. "Update" tries it first in a test copy of
  the gateway under `<dataDir>/pi-update/`: installs it there, type-checks the code against it and runs the
  tests, which takes several minutes. A test that fails is run again with the current Pi, and only one that
  fails with the new Pi alone stops the update; until then nothing on the gateway changes. Then it installs the
  new Pi with `npm install --no-save` (package.json and the lockfile stay as they are, so software updates still
  work) and restarts. The release is recorded in `pi-update/override.json`: a start that finds the pinned Pi
  installed again (after a software update's or a hand-run `npm ci`) puts the newer one back first, because the
  older one cannot open a store the newer one migrated. The first start on a new Pi copies `durable.sqlite` to
  `pi-update/durable-before/`; if the gateway then fails to start twice, it goes back to the Pi before and that
  copy, and the update reports why. `pi-update/last-try.log` holds the last try's npm and test output. The
  override goes away by itself once a software update pins the same Pi or a newer one. Nothing updates Pi
  unless the owner starts it. If you push to the repository your gateways update from, use `npm run update-pi` in your
  checkout instead (`UPSTREAM.md`): the new Pi then arrives as an ordinary software update, already tested. Such an
  update does not copy `durable.sqlite` aside, so take a backup first.
- Interrupted work: runs and scheduled jobs in progress continue after a restart. A tool call that was
  executing is not repeated unless it is read-only; the model is told it was interrupted.

## Health

`GET /api/health` (no auth) answers `{ok: true, version}`; `nhermes status` adds running sessions and jobs. The service
restarts on failure (`Restart=on-failure`). If Pi Durable's store fails, the process logs
`durable session failed` and should be restarted.

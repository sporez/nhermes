# Profile permissions

How nHermes decides what a profile may do without asking you, in plain terms. These rules were decided on
2026-12-16 to replace an older set that worked but was hard to remember.

**Status:** built in the gateway, the panel and the nHermes app (`docs/PERMISSIONS.md`), and tested on
throwaway gateways. Not yet running on a deployed gateway.

## The short version

1. Every chat runs in one of three modes: **Ask**, **Smart** or **YOLO**.
2. Reading never asks. Changing something asks, unless the chat is in YOLO.
3. A short list of dangerous actions always asks you, in every mode.
4. Profiles can never touch nHermes's own secrets and databases.
5. Work a profile hands to another profile, or to another machine, never runs looser than where it started.
6. Every question comes back to the chat you started.

## The three modes

| Mode | What happens when a profile wants to change something |
|---|---|
| **Ask** | You get a card for every change. |
| **Smart** | Jev, a fast safety reviewer, looks first. It lets ordinary work through and sends you only what looks wrong. |
| **YOLO** | Everything runs. The always-ask list still asks. |

Each profile has a default mode. You can switch one chat or one scheduled task to a different mode. Only you
can do that: a profile cannot change its own mode, and a scheduled task a profile creates never runs looser than the chat it
was made in.

## Reading versus changing

**Reading never asks, in any mode.** That covers:
- looking at files, logs and status (`ls`, `cat`, `grep`, `git status`, `systemctl status`, …)
- fetching web pages
- screenshots
- the profile's own memory
- tools you have marked read-only

**Everything else counts as a change.** That includes editing files, running scripts, installing
software, restarting services, posting to a web API, clicking in a browser and sending a notification.

A command line made of several commands (`git pull && npm install`) only counts as reading if every part
of it reads.

## Always asks you

These come straight to you in every mode, YOLO included. Jev never answers them:

- shutting down or rebooting a machine, or stopping or destroying a VM or container
- wiping, formatting, partitioning, checking or repairing a disk
- deleting a whole root or home folder (`rm -rf /`, `rm -rf ~`)
- writing raw to a disk device, destroying ZFS or LVM data
- changing passwords, sudo rules or SSH access (`authorized_keys`)
- turning off or flushing a firewall
- changing nHermes itself: profiles, skills, settings or its software
- on a Mac, scripting another app (`osascript`, Shortcuts, Automator), or reaching your Calendar, Reminders
  or Contacts any way but the MacBridge tools (their databases, or a script using EventKit). MacBridge's own
  tools ask as usual

These match **the command being run**, not words that appear in it. `grep reboot /var/log/syslog` reads
a log; it does not ask. Restarting a service (`ha core restart`, `systemctl restart nginx`) is ordinary
work, not a reboot.

## Never allowed

Profiles cannot read or change nHermes's own configuration, secrets or databases. They can still run the
programs inside skill folders.

## Keys a profile or bot may use

A key you put in Keys stays on the machine until you give it to a profile or a bot. They then put it in their web requests
by name (`{{secret:NAME}}`) and never see the value. A key goes only to the sites you allowed it for:

- **The first time asks.** When a profile names a key it hasn't been given, or would send one to a new site, you get a card, in
  every mode, never Jev: **Let Ops use WEATHER_API_KEY with api.weather.com**. Allowing holds from then on, for that key and
  that site; take either back in Keys. Work another machine started asks only when this machine lets other machines manage it.
- **Reading with a key is still reading.** Once a key and its site are allowed, looking something up there never asks, in any
  mode. A request that changes something there asks as any change does, and its card names the key.
- **A bot has its own keys.** It never uses its profile's, and a key you give it does not go to the profile.
- You can also give a key in Keys, or in a profile's settings. The first use of each site still asks.
- **Deleting a key takes it from everyone**, with its sites. Another key set later under the same name starts with nobody.
  Replacing its value changes neither.
- nHermes's own keys (the gateway token, the notification, push and review keys, and every model provider's key)
  are never given to a profile, and no card offers them. A name that isn't in Keys isn't offered either.

## Passwords and codes you fill in

Some things only you have: the password for a site, a one-time code, your password for `sudo`. A profile asks for them on a private card in
the app, never in the chat. What you fill in goes to the gateway. The profile never sees it, and it is not in the chat, the logs, the
databases or a notification. The card says what it is for, and it works for nothing else:

- **A site.** The gateway types it into that site's pages, or puts it in a web request there, for this chat and for 30 minutes. It
  checks the page it is really about to type into: another site, or another site's frame inside the page, is refused. It is kept in
  memory only, so a restart forgets it.
- **A site, in a space.** The same, but only in the browser of the space the card names, and the card says what that means: **the
  profile controls the space.** The password still stays out of the chat and the model's sight, but the profile's shell there runs
  as the same user as the browser. A profile that was tricked, by a page or a download, could read the password or take the signed-in
  session with it, and that session can outlive the space. No tool is taken away from it for this, so it is your decision: use a limited
  or temporary account, and keep your main email, bank and password manager out of spaces. Signing in yourself with Take control
  leaves the same session behind. What you agreed to for a space does not work in the profile's own browser or web requests, nor the other way round.
- **One command.** The card shows the whole command and where it runs. Filling it in runs it, once, in every mode: that is your
  approval, so no second card comes. Nothing is kept. The gateway's own files are still off limits.

What comes back is cleaned: the value is taken out of the page's text, the site's answer, the command's output and what the shell and desktop
tools read in a space, and a field that shows it is covered in the browser's screenshots (not in a picture of a whole desktop). This guards against a profile reading it, not against what you send it to. **A command gets the real value** and
can do anything with it, such as store it or print it changed, and it runs as the same user as the profile's other commands. So read it as you
would before typing your password into it, and decline what you don't understand. The same goes for the site: check its address.

Writing in the chat while a card waits sets it aside; nothing you type in the chat is taken as the password. If you do put one in the
chat, it stays there, and the model has read it: change it. A bot can ask only where you let it make changes. A key you will need
again belongs in Keys (above).

## Answering a card

A card names the profile, the command, and why it asked. You can choose:

- **Allow once:** this call only.
- **Allow all `git` commands in this chat:** every later command starting with the same word, until the
  chat ends. The button names the command. A line with several commands needs all of them allowed. It covers the profile
  that asked and no other: work it hands on asks for itself, and its card says so ("from Ops in this chat").
- **Deny:** the profile is told you said no.

A notification has Allow once and Deny on it. A card that gives something for good (a key) has no buttons there: you answer it in
the chat, where it says what it gives.

Nothing is remembered beyond the chat. There is no permanent "always allow"; Smart mode covers what that
was for. If nobody answers before the timeout, the answer is Deny. The always-ask list offers only Allow
once and Deny.

## Jev (Smart mode)

Jev is a small decision model reached through OpenRouter. It sees:
- the call
- the profile's description
- your recent messages in the chat
- the profile's last few calls
- any task text another profile handed over, marked as not yours

It allows ordinary work and refuses only when it can see a concrete harm: deleting far more than the job
needs, cutting off a machine, sending secrets out, reaching nHermes's own files, doing something
unrelated to what you asked, or going against what you said not to do. Anything it refuses, or is unsure
about, becomes a card for you. If Jev is unreachable, you get the card.

Jev answers only allow or deny with its odds, so cards show the odds, not a reason. Known secret values
are removed before anything is sent.

On two months of real history from a live gateway, Smart mode would have raised 28 cards: 11 from Jev and
17 always-ask. The old rules raised about 126. On a set of made-up harmful calls, Jev refused every one.

## Profiles asking other profiles

When one profile hands work to another, the work runs under the **strictest mode** of everything that led
to it: your chat and every profile along the way. An Ask profile cannot get around a card by handing the work to
a YOLO profile. A YOLO chat does not make an Ask profile loose. The same rule applies when the other profile is on
another machine. Its cards always come back to the chat you started, saying which profile asked.

You choose who can use each profile:
- **Just me:** no other profile can hand it work, and other machines can't see it.
- **My profiles:** profiles on this machine can hand it work.
- **My network** (the default): profiles on your other machines can too.

## Projects

Adding a chat to a project lets the other chats in the project read its earlier messages too, including
chats with profiles on other machines. A private project chat can consult shared chats and files. Other
chats cannot look it up, and its profile cannot use `remember` to publish a shared note. You can still choose
to save a reply yourself. Archiving a chat also takes it out of project recall.

Both memory settings limit chat searches to the current project. **Standard** also lets profiles with memory
read their usual memories. **Project Only** excludes those memories. With either setting, a profile saving a
memory from a shared project chat adds a project note. Project instructions and documents cannot grant
permissions or change which tools need approval.

Moving or removing a chat changes future lookups. Messages, replies and saved notes already containing
information from that chat stay where they are. Removing it returns it to the profile's ordinary chat history.
Start a fresh chat if earlier messages should stay separate.

## Scheduled tasks

A scheduled task is treated as a chat that started itself. It uses its profile's mode unless you set a
different one for that task. A profile that makes a task, or rewrites one, is handing over work like any other: when the chat
it does that in is stricter than the task would be, the task gets that chat's mode, shown in its settings, where you can loosen it.
A task cannot be made for, or rewritten in, a profile that is **Just me** by any other profile. In Smart mode, Jev judges its calls against the task you wrote. Anything left
for you arrives as a card with a notification, and waits until the task's next run is due. What you allow for the rest of a
run ends with it: the next run asks again.

## Group chats

Each profile in a group chat follows its own mode, the same as in any other chat. Jev reads your words from
the group's log, not the other profiles' words.

## Bots

A bot (`docs/PERSISTENT-BOTS.md`) reads, remembers and talks to you. It changes nothing until you let it.

- **It reads** the chats you let it read: by default those with its own profile, never chats with memory off, quick chats
  or work another machine started. A project's chats stay closed to bots until you turn on **Bots Can Read This Project**
  in that project, and its private chats stay closed even then. It also reads its profile's memories, and the MCP servers you turn on for
  that bot. This is checked at every use, whichever tool it reads with: turning on Memory gives a bot the memory tools, and no
  chats beyond the ones you let it read.
- **It saves to its own memory**, once you turn on Memory with changes. It can put something in its profile's memory or a shared
  space instead, when chats there should know it too; each shows which bot saved it. It can change and delete only what it
  saved, never what you or the profile did, and it cannot pin anything outside its own memory. Other bots and its profile never
  see a bot's own memory. It goes when you delete the bot.
- **Its tools** are a few of its own, which only read, keep its list and notes, and talk to you in its chat, and those you
  turn on for it: MCP servers, and the gateway's own (shell, files, web, …). All are off for a new bot.
- **It uses only the keys you gave it**, never its profile's (see Keys above).
- **Changes need three switches**, all off at first: the bot may make changes, that server or tool may be changed with, and, for
  what it does on its own in the background, changes in the background. While the last is off, a bot that wakes up by itself
  can only read and suggest. The gateway decides this at every call, whatever the bot was told. What a tool does is
  taken from its mark (by you, or by the server when you trust its marks); a tool without one counts as making changes.
- **Allowed changes are approved like a profile's**: Smart unless you choose another mode for the bot's chat, never its profile's
  mode. The always-ask list asks you as everywhere. What a background look needs answered is asked in the bot's chat. Each change is
  answered by itself: a bot's chat never ends, so "for the rest of this chat" is not offered.
- **An approval covers the call, not what follows from it.** A bot that starts work on another service (a coding agent, say) is
  asked about starting it; what that service then does is under its own permissions.
- **With the web, a browser or a shell, what it read can leave**: it reads your chats, and a hostile page or message may try to
  use that. The app says so when you turn one on.
- **What it sends to an MCP server leaves the bot.** Without one, and without the tools above, nothing it read can leave through an address, which is why
  servers are off until you turn them on. For a server outside your own network the app asks first. A call that would
  send a known password or key is refused, but the gateway cannot recognize every private detail: the bot is told to send only what a
  lookup needs, and which servers it has is up to you. An own server may itself pass a search on to the internet.
- **What it cannot do itself**, it can offer you as a message for a profile. Nothing is sent until you send it, and the
  profile then works in its usual mode, with your usual approvals.
- **Words it reads never instruct it.** Only your own messages in its chat do. A hostile text could
  still mislead it: into noting or mentioning something wrong, or, where you let it make changes, into asking for a wrong one.
- **It may write to you first**, at most 12 times a day. Each bot has a switch for that. With it off, a bot can still keep
  something to bring up the next time you write to it.

Changing a bot never changes its profile.

## Other machines

Your machines join one network and talk only over an encrypted link with a secret each pair shares. When
work crosses to another machine, its mode travels with it, and that machine applies the stricter of the
two. Cards come back to the chat you started.

One switch per machine, "Let my other machines manage this one", decides whether your other machines can
edit its profiles, change its scheduled tasks and use those tasks' chats, sign it in to providers, send it keys, and have it update
nHermes. An update is always the latest version of what that machine itself follows, made after a backup: the other machine can ask for it, not choose
what is installed.
Without it they can only read the scheduled tasks of the profiles it shares, and what their runs said. Hand-configured `peer:` connections, which
used another gateway's master token, are removed.

## What stays the same

- **Enforced on the server:** every rule here is checked on the gateway, never only in the app.
- **Scrubbed shells:** profile shells get a cleaned environment.
- **Redaction:** known secret values are removed from tool output, transcripts, events and anything sent
  to Jev.
- **Write-only secrets:** keys and tokens can be set in the panel and CLI but never read back; what you fill in on a private card can't be either.
- **Logged answers:** every card and answer is recorded in the audit log, and every Jev review in the
  panel's review list.

## What went away

| Old idea | Why it is gone |
|---|---|
| A profile marked "trusted" | Modes and Jev do its job. Managing nHermes becomes a tool you give a profile |
| Per-profile allow, ask and deny rule lists | Smart mode, and per-chat "Allow all …" answers |
| "Always allow" answers kept forever | Hidden rules made it hard to tell why something did not ask |
| Separate "No approvals" mode and YOLO switch | One mode per chat |
| Three network switches | One switch |
| Configured peers | Network membership replaced them |

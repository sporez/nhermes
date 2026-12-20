# Bot permissions

How nHermes decides what a bot may do without asking you, in plain terms. These rules were decided on
2026-12-16 to replace an older set that worked but was hard to remember.

**Status:** built in the gateway, the panel and the nHermes app (`docs/PERMISSIONS.md`), and tested on
throwaway gateways. Not yet running on a deployed gateway.

## The short version

1. Every chat runs in one of three modes: **Ask**, **Smart** or **YOLO**.
2. Reading never asks. Changing something asks, unless the chat is in YOLO.
3. A short list of dangerous actions always asks you, in every mode.
4. Bots can never touch nHermes's own secrets and databases.
5. Work a bot hands to another bot, or to another machine, never runs looser than where it started.
6. Every question comes back to the chat you started.

## The three modes

| Mode | What happens when a bot wants to change something |
|---|---|
| **Ask** | You get a card for every change. |
| **Smart** | Jev, a fast safety reviewer, looks first. It lets ordinary work through and sends you only what looks wrong. |
| **YOLO** | Everything runs. The always-ask list still asks. |

Each bot has a default mode. You can switch one chat or one scheduled task to a different mode. Only you
can do that: a bot cannot change its own mode, and a scheduled task a bot creates uses the bot's mode.

## Reading versus changing

**Reading never asks, in any mode.** That covers:
- looking at files, logs and status (`ls`, `cat`, `grep`, `git status`, `systemctl status`, …)
- fetching web pages
- screenshots
- the bot's own memory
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
- changing nHermes itself: bots, skills, settings or its software
- on a Mac, scripting another app (`osascript`, Shortcuts, Automator), or reaching your Calendar, Reminders
  or Contacts any way but the MacBridge tools (their databases, or a script using EventKit). MacBridge's own
  tools ask as usual

These match **the command being run**, not words that appear in it. `grep reboot /var/log/syslog` reads
a log; it does not ask. Restarting a service (`ha core restart`, `systemctl restart nginx`) is ordinary
work, not a reboot.

## Never allowed

Bots cannot read or change nHermes's own configuration, secrets or databases. They can still run the
programs inside skill folders.

## Keys a bot may use

A key you put in Keys stays on the machine until you give it to a bot. A bot then puts it in its web requests
by name (`{{secret:NAME}}`) and never sees the value, but it can send the key to any address. So:

- You give a key to bots in Keys ("Bots that can use it") or in a bot's settings (Keys).
- When a bot names a key from Keys it hasn't been given, you get a card, in every mode, never Jev: **Let Ops
  use WEATHER_API_KEY**. Allowing gives the bot that key for good; take it away in Keys or in its settings.
  Work another machine started asks only when this machine lets other machines manage it.
- nHermes's own keys (the gateway token, the notification, push and review keys, and every model provider's key)
  are never given to a bot, and no card offers them. A name that isn't in Keys isn't offered either.

## Answering a card

A card names the bot, the command, and why it asked. You can choose:

- **Allow once:** this call only.
- **Allow all `git` commands in this chat:** every later command starting with the same word, until the
  chat ends. The button names the command. A line with several commands needs all of them allowed.
- **Deny:** the bot is told you said no.

Nothing is remembered beyond the chat. There is no permanent "always allow"; Smart mode covers what that
was for. If nobody answers before the timeout, the answer is Deny. The always-ask list offers only Allow
once and Deny.

## Jev (Smart mode)

Jev is a small decision model reached through OpenRouter. It sees:
- the call
- the bot's description
- your recent messages in the chat
- the bot's last few calls
- any task text another bot handed over, marked as not yours

It allows ordinary work and refuses only when it can see a concrete harm: deleting far more than the job
needs, cutting off a machine, sending secrets out, reaching nHermes's own files, doing something
unrelated to what you asked, or going against what you said not to do. Anything it refuses, or is unsure
about, becomes a card for you. If Jev is unreachable, you get the card.

Jev answers only allow or deny with its odds, so cards show the odds, not a reason. Known secret values
are removed before anything is sent.

On two months of real history from a live gateway, Smart mode would have raised 28 cards: 11 from Jev and
17 always-ask. The old rules raised about 126. On a set of made-up harmful calls, Jev refused every one.

## Bots asking other bots

When one bot hands work to another, the work runs under the **strictest mode** of everything that led
to it: your chat and every bot along the way. An Ask bot cannot get around a card by handing the work to
a YOLO bot. A YOLO chat does not make an Ask bot loose. The same rule applies when the other bot is on
another machine. Its cards always come back to the chat you started, saying which bot asked.

You choose who can use each bot:
- **Just me:** no other bot can hand it work, and other machines can't see it.
- **My bots:** bots on this machine can hand it work.
- **My network** (the default): bots on your other machines can too.

## Projects

Adding a chat to a project lets the other chats in the project read its earlier messages too, including
chats with bots on other machines. A private project chat can consult shared chats and files. Other
chats cannot look it up, and its bot cannot use `remember` to publish a shared note. You can still choose
to save a reply yourself. Archiving a chat also takes it out of project recall.

Both memory settings limit chat searches to the current project. **Standard** also lets bots with memory
read their usual memories. **Project Only** excludes those memories. With either setting, a bot saving a
memory from a shared project chat adds a project note. Project instructions and documents cannot grant
permissions or change which tools need approval.

Moving or removing a chat changes future lookups. Messages, replies and saved notes already containing
information from that chat stay where they are. Removing it returns it to the bot's ordinary chat history.
Start a fresh chat if earlier messages should stay separate.

## Scheduled tasks

A scheduled task is treated as a chat that started itself. It uses its bot's mode unless you set a
different one for that task. In Smart mode, Jev judges its calls against the task you wrote. Anything left
for you arrives as a card with a notification, and waits until the task's next run is due.

## Group chats

Each bot in a group chat follows its own mode, the same as in any other chat. Jev reads your words from
the group's log, not the other bots' words.

## Other machines

Your machines join one network and talk only over an encrypted link with a secret each pair shares. When
work crosses to another machine, its mode travels with it, and that machine applies the stricter of the
two. Cards come back to the chat you started.

One switch per machine, "Let my other machines manage this one", decides whether your other machines can
edit its bots, sign it in to providers, and send it keys. Hand-configured `peer:` connections, which
used another gateway's master token, are removed.

## What stays the same

- **Enforced on the server:** every rule here is checked on the gateway, never only in the app.
- **Scrubbed shells:** bot shells get a cleaned environment.
- **Redaction:** known secret values are removed from tool output, transcripts, events and anything sent
  to Jev.
- **Write-only secrets:** keys and tokens can be set in the panel and CLI but never read back.
- **Logged answers:** every card and answer is recorded in the audit log, and every Jev review in the
  panel's review list.

## What went away

| Old idea | Why it is gone |
|---|---|
| A bot marked "trusted" | Modes and Jev do its job. Managing nHermes becomes a tool you give a bot |
| Per-bot allow, ask and deny rule lists | Smart mode, and per-chat "Allow all …" answers |
| "Always allow" answers kept forever | Hidden rules made it hard to tell why something did not ask |
| Separate "No approvals" mode and YOLO switch | One mode per chat |
| Three network switches | One switch |
| Configured peers | Network membership replaced them |

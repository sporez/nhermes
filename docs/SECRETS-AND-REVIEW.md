# Secrets in the panel, and Jev permission review (plan)

Status: implemented (S1–S6); decisions recorded at the end.

Since then (2026-12-16) the permission model this plan worked within was replaced (`docs/PERMISSIONS.md`, in
plain words `docs/SECURITY.md`): in Smart mode the review answers every change, not a pattern list; `trusted`
profiles, configured peers (and their `tokenEnv`) and "accept keys from network members" are gone, the last folded
into the one switch "Let my other machines manage this one". Since 2026-12-19 a key is given to profiles from Keys or a
profile's settings, or by allowing a request for one (`docs/API.md` "Keys for profiles and bots"), and goes only to the sites the owner allowed; before, a profile's `secrets:`
list could only be edited in `config.yaml`. The sections below keep their history.

## Goal

1. Manage each gateway's environment variables (API keys, tokens) from the web panel and the CLI,
   without editing `secrets.env` by hand and without the panel ever showing a value.
2. Use those keys for the first feature that needs a new one: a Jev permission reviewer in the
   approval guard, adapted from the owner's OpenChamber plugin
   (`~/.config/opencode/local-plugins/opencode-auto-permissions-jev`, MIT, from hueyexe's
   opencode-auto-permissions). It lets the guard ask about many more commands while sending only the
   ones that do not fit the owner's request to an approval card.

## Where we start

- Secrets live in `secrets.env` next to `config.yaml`, loaded at startup (`loadEnvFile`,
  `src/config.ts`): each value is registered for log redaction and its name is kept out of profile shells
  (`secretEnvNames`, `scrubbedShellEnv`). Values do not override variables already set in the
  environment.
- Readers: `NHERMES_TOKEN` (startup), `PUSHOVER_*` (startup), provider keys referenced from Pi's
  `models.json` as `$NAME` and catalog provider keys such as `NEURALWATT_API_KEY` (read when Pi
  resolves the provider; setting or removing a catalog key also adds or withdraws its models), a profile's `secrets:` list for
  `http_request` (`{{secret:NAME}}`, at call time).
- `GET /api/env` listed a fixed set of names for Vory with redacted values; nothing could change them. It went
  with the Hermes layer; the nHermes app uses `keys.list`, `keys.set` and `keys.delete` (`docs/API.md`), which
  never return a value.
- The approval guard (`src/core/policy.ts`, `guardExtension`) asks for about 20 high-impact command
  patterns and lets everything else run. Tonight's two incidents (ops reading `app.sqlite`, a disk
  check that froze the Mac) were commands outside that list.
- Neither gateway has an `OPENROUTER_API_KEY`; OpenChamber keeps its own OpenRouter connection, which
  the gateways cannot read.

## Steps

- [x] S1. Secrets service and CLI · `ec8a150`
- [x] S2. Secrets screen in the panel · `40bbd68`, `8df3272`
- [x] S3. Optional: set a key on other members too · `40bbd68`, `8df3272`
- [x] S4. Jev permission review in the guard · `84cef8a`
- [x] S5. Wider ask list, reviewed by Jev · `84cef8a`
- [x] S6. Review log in the panel · `965ef27`, `8df3272`

### S1. Secrets service and CLI

- `src/core/secrets.ts`: list names (never values), set, replace and remove a variable in
  `secrets.env`. Writes keep comments and order, go through a temp file and a rename, and keep mode
  `0600`.
- A set applies at once: `process.env`, log redaction, and the profile-shell exclusion list. A removal
  unsets it. Variables read only at startup (`NHERMES_TOKEN`, `PUSHOVER_*`) report "takes effect
  after a restart", like config edits do.
- A catalogue of known names, each with a description and where it is used: the built-ins above,
  `$NAME` references found in `models.json`, the keys of the catalog providers (`src/models/`), every profile's `secrets:` list, and
  `OPENROUTER_API_KEY` (S4). Unknown names in the file are listed as "not used by anything".
- Each entry shows: set or not, set in `secrets.env` or by the process environment (then read-only
  here), last changed, and the last four characters only when the owner asks to identify a key.
- `NHERMES_TOKEN` gets a "generate a new token" action: the new value is shown once, with a warning
  that every client (the nHermes app, the CLI) needs it.
- CLI: `nhermes secret list`, `nhermes secret set NAME` (reads the value without echoing it),
  `nhermes secret rm NAME`. Admin API under `/admin/secrets`.
- Backups keep excluding `secrets.env` unless `--secrets`.
- Tests: set/replace/remove keep comments and mode; live effect on redaction and shell scrubbing;
  restart-only names reported; values never appear in any response.

### S2. Secrets screen in the panel

- New "Keys" tab: the catalogue with status and where each key is used; Set, Replace, Remove, and
  "Generate new token". Values are write-only: inputs are password fields, and no endpoint returns a
  value (the identify action returns the last four characters).
- A profile's editor links to the keys its `secrets:` list names; the Gateway screen links to the review
  key (S4).
- `keys.list` on the client API reads the same catalogue (read-only: names, whether set, what uses them, a hint,
  never a value). `keys.set` and `keys.delete` write to it; `keys.set` refuses the gateway's own token.
- Access: decision for the owner (open question 1).

### S3. Optional: set a key on other members too

- "Also set on" picks members; the value goes over the member link to their `/federation/secrets`.
- "Send to…" on a key that is already set sends it the same way without typing it again: the gateway
  reads the value itself (`POST /panel/api/secrets/:name/send`), so it never reaches the browser. The
  gateway token is never sent.
- Off by default on the receiving side: a gateway accepts keys from members only when its owner turns
  on "accept keys from network members" (per gateway). Every received key is logged with the sender.
- Values travel to members over TLS-PSK (`docs/FEDERATION.md`, "Encrypted links"); there is no
  unencrypted path to a member.

### S4. Jev permission review in the guard

- When the guard would ask, it first asks Jev (`~typesafe/jev-latest` through OpenRouter's
  `/api/alpha/decisions`, key `OPENROUTER_API_KEY`) to choose allow or deny, with:
  - the owner's recent messages from the chat where the work started (human authorization);
  - the delegation chain's task texts, marked as delegated, not human authorization;
  - the profile, its machine, and the exact tool call.
- A confident allow (default ≥ 0.8) runs without a card. Deny, low confidence, an error, no key, or
  no answer within 3 s gives the normal card, with Jev's recommendation in its description.
- Never sent to Jev (always a card): deny rules; the destructive group (`rm -rf /` or `~`, `mkfs`,
  disk wipes and checks, power, credentials, firewall flush, fork bomb); writes to sensitive paths;
  work another machine's profile started (its human is not here; the card goes back to the caller's chat as
  today); scheduled jobs set to "ask". The owner's own chat relayed from their client on a member
  (source `member:<id>:owner`, set by the PSK-authenticated member) is reviewed like a local chat: the
  owner is present and the human messages Jev reads are theirs.
- The reviewer's instructions start from the plugin's decision rules and add this gateway's: never
  approve reading or using the gateway's own config, secrets or databases; never approve reaching
  other machines or profiles outside `delegate`; heavy maintenance only when the human asked for that
  specific thing.
- As changed later (owner, 2026-10-31): the reviewer judges what a call does, not its route. The rule
  against reaching other machines now covers only work that is not trusted end to end: trusted profiles
  manage machines over ssh, read-only or not, and Jev looks for disasters (mass deletion, lockouts,
  secrets leaving, login guessing, work unrelated to the request). Before this, no ssh call in the
  live review log (42 of them) had been auto-allowed. Jev also gets the profile's reply just before the
  owner's latest message, so "yes, option 1" has a meaning; it authorizes nothing, and it predates the
  owner's message so a profile cannot write itself context for the call it is about to make.
- Known secret values are redacted from everything sent. Commands leave the machine for OpenRouter
  and TypeSafe; the Gateway screen says so where the review is turned on.
- Config: `review: { jev: { enabled, keyEnv, allowThreshold, timeoutMs, shadow } }`. Shadow mode
  logs what Jev would have done and changes nothing, for a trial period.
- Tests with a fake decisions endpoint: approve skips the card; deny, low confidence, timeout, error
  and missing key give the card; the never-reviewed groups never call it; nothing secret is sent.
  Then a live check of tonight's two incidents and a set of everyday commands.

### S5. Wider ask list, reviewed by Jev

- With Jev in front, asking about more costs little. Add patterns modelled on the owner's OpenCode
  config: `rm`, `chmod`/`chown`, `git` writes, `ssh`/`scp`/`rsync`, `bash -c`/`sh -c`, inline scripts
  (`python3 -`, `python3 -c`, `node -e`, heredocs into an interpreter), `curl`/`wget` to `| sh`,
  `docker`/`kubectl`/`terraform` changes, publish commands; plus anything naming the gateway's own
  folders, `secrets.env`, `app.sqlite`, `durable.sqlite`, `auth.json`.
- Without a review key these stay as they are today (the list grows only with review on), so a
  gateway without Jev does not start nagging.
- As built: the wider list applies to trusted profiles too (Jev answers it). Touching the gateway's own
  folders and files asks always, review or not (profiles' workspaces excluded); a write or edit there is
  never left to Jev, a read or a shell command may be.

### S6. Review log in the panel

- Each review is recorded (audit table): profile, chat, command, Jev's probabilities, outcome, time.
- Status screen: recent reviews, with the ones that became cards first; a filter for "auto-approved".

## Security notes

- The panel never returns a secret value. With no panel password, anyone on the LAN can still set or
  replace keys (open question 1).
- A profile's shell runs as the gateway's user and can read `secrets.env` directly. S1 does not change
  that; the ground rules, the guard (S5 asks for anything naming the file) and, for a hard boundary,
  a separate OS user for the gateway do.
- Jev is a reviewer, not a sandbox: it judges the command text it is shown.

## Decisions (owner, 2026-10-15)

1. The Keys tab follows the panel's own access setting; no extra password.
2. S3 is wanted: setting a key on other machines from one panel.
3. Jev review goes live at once (no shadow period). Its decisions must be visible in the panel (S6).

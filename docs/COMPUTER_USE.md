# Computer use

## Browser (`browser` tool group)

Playwright drives Chrome/Chromium. Each profile has its own persistent profile in `data/browser/<profile>/profile`
(cookies and logins persist; profiles are never shared between profiles), started on first use, closed after
10 idle minutes. Set `browserExecutable: /usr/bin/google-chrome` to use an installed Chrome, otherwise
Playwright's own build (`npx playwright-core install --with-deps chromium`). A profile can attach to a browser
elsewhere instead with `browser: { cdpUrl: http://host:9222 }`.

The model reads pages through Playwright's AI accessibility snapshot (`[ref=e12]` element refs) and acts
with `browser_click/type/select/press/scroll/back/wait`; each action returns the new snapshot.
`browser_tabs` lists and switches tabs (links that open a new tab switch to it). `browser_screenshot`
returns an image to vision-capable models and saves it under `data/browser/<profile>/shots` (not sent
anywhere else). Operations of one profile are serialized; two chats of one profile share its tabs.

Verified: `test/computer/browser.test.ts` (search form → results → new tab → JS button → screenshot →
tabs → cookie persists across a browser restart), and live with a real model on Wikipedia.

## Spaces (`spaces` tool group)

A profile with the `spaces` group opens a disposable Linux desktop on the gateway host (a space, run by Cua; setup,
isolation and limits in `docs/SPACES.md`), uses it and throws it away.

| Tool | Does |
|---|---|
| `space_open` | opens a space (a few seconds) and returns its id |
| `space_list`, `space_close` | the profile's open spaces; delete one |
| `space_shell {space, command, timeout?}` | runs a shell line in the space as the user `cua`; output is cut to the last 20,000 characters, the exit code is shown |
| `space_copy {space, from, to, direction}` | copies one file (up to 100 MB) between the space and the profile's own machine, `to_space` or `from_space` |
| `space_view {space, caption?}` | gives the owner a card to watch the space live and take control of it; the profile carries on. While the owner has control, the profile can neither use nor look at the desktop and browser there |
| `browser_*` with `space` | the browser tools above, on the Chromium in the space (`docs/SPACES.md` "Browser") |
| `browser_upload {space, ref\|selector\|text, files}` | gives a page files that are in the space; downloads go to `~/Downloads` there |
| `request_secret` with `space` | asks the owner for a login that works on one site in that space's browser only |

Every desktop tool takes the `space` it acts in, on its desktop (display `:1`). There is no desktop to use outside a space:
the separate Desktop group, for the gateway host's or an SSH host's own X11 desktop, was removed on 2026-12-30 because spaces do its
work without reaching the host. A `config.yaml` that still lists it is cleaned at startup.

| Tool | Uses (all in the space's image) |
|---|---|
| `desktop_screenshot` | ImageMagick `import -window root` (returned as an image, screen pixels) |
| `desktop_click`, `desktop_scroll` | `xdotool mousemove/click` |
| `desktop_type`, `desktop_key` | `xdotool type/key` |
| `desktop_windows`, `desktop_focus` | `wmctrl` |
| `desktop_launch` | starts an installed program detached (reports when it is not installed) |
| `desktop_accessibility` | AT-SPI tree with roles, names, positions and text of text widgets |

Apps that do not expose AT-SPI (some Electron and Java apps) only show in screenshots.

The browser tools take an optional `space`: with it they use the browser there, without it the profile's own, which needs the `browser`
group. A profile with only `spaces` has none outside its spaces. A screenshot taken in a space offers itself to `show` like any
other, so the owner can be shown a picture of it, and `space_view` lets the owner watch it live, through the
gateway the app is connected to, wherever the profile runs (`docs/API.md` "Watching a space"; the panel's Status tab
has Watch and Take control too). A space is deleted when the profile closes it, after `spaces.idleMinutes` unused
(never while a call is using it or the owner is watching it), or when the gateway stops. Each profile has its own
spaces; the limits are `spaces.perProfile` and `spaces.total`.

## Safety

Desktop and browser actions are ordinary tool calls: they show in the nHermes app as tool calls (turn items, `docs/API.md`), can be stopped
with Stop, and pass the approval policy. `approvals: manual` on a profile asks before every click/type.
Content read from pages and screens is untrusted: it never changes policy.

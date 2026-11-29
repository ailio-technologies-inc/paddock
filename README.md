# paddock

Shared desktops for agents and people. A **space** is a remote desktop (a
logged-in Chrome, plus any other Linux app) that several agents use at once,
from any machine, while you watch and take over live.

- Agents drive a space with [cua-driver](https://github.com/trycua/cua). Its
  tools come through unchanged, plus a few `paddock_*` tools.
- People watch and drive it through [screen-relay](https://github.com/vercel-labs/screen-relay):
  a live H.264 view in any browser, or in a [Herdr](https://herdr.dev) tab.
- paddock adds what neither has on its own: one address and token per space,
  leases so two agents never drive the same tab or window, a pause switch
  for people, an activity log, and login import from your Chrome.

```
 your Mac                      compute machine (tailnet)
 ─────────                     ─────────────────────────────────────────────
 Claude Code ──MCP──┐          ┌ paddockd :7700 (token) ──────────────────┐
 paddock open ──────┼─────────▶│  /mcp  → one cua-driver session per agent │
 Herdr tab ─────────┘          │  /     → screen-relay viewer, /input      │
                               │  /_paddock/api → leases, pause, log      │
 Claude on another box ──MCP──▶│                                          │
                               │  XFCE desktop · Chromium (persistent)    │
                               │  cua-driver daemon · AT-SPI              │
                               └──────────────────────────────────────────┘
```

## Quick start

```sh
paddock build                      # build the space image (once per machine)
paddock up work --tailnet          # start space "work", reachable on your tailnet
paddock open work                  # watch it in your browser; click and type to take over
paddock join work --agent main     # give Claude Code this space (new sessions see it)
paddock share work                 # prints the command that adds it on another machine
paddock logins work --sites github.com,vercel.com -y   # copy those Chrome logins in
paddock log work -f                # who did what, live
```

`paddock help` lists everything. Spaces this machine knows are in
`~/.config/paddock/spaces.json` (private to you: it holds tokens).

## How agents share a space

- **Browser tabs run in parallel.** Each agent works in its own tab
  (`paddock_open app=browser url=…`). The first action on a tab leases it to
  that agent for 2 minutes, renewed with each action. Another agent acting on
  it is refused and told who holds it. A tab paddock cannot identify is
  refused too, never let through.
- **Other apps take turns.** One desktop has one keyboard focus, so acting on
  a window leases that window. Use `paddock_lease` for longer holds or named
  resources (`app:slack`).
- **People come first.** *Pause agents* (on the page, in the Herdr tab, or
  `paddock pause`) refuses every agent input call until you resume. Reads
  keep working.
- **Everything is logged:** joins, tool calls (typed text redacted to its
  length), refusals, leases, notes and imported logins.

## Herdr

`herdr/` is a Herdr plugin. Link it with `herdr plugin link ./herdr`, then run
the *Paddock: open space in a tab* action. The tab shows the desktop with
Kitty graphics. Press `i` to interact (every key and click goes to the
desktop; `Ctrl-]` to stop), `p` to pause or resume agents, `q` to quit.
`herdr/pane.js` runs in any terminal with Kitty graphics, not just Herdr.

## Security notes

- A space's token is full control of its desktop and every login in it. It
  is stored mode 600 and sent only as a bearer header or an HttpOnly cookie.
- `paddock up` binds to loopback, or to your tailnet address with `--tailnet`.
  Don't publish a space on a public interface.
- Chromium keeps its sandbox. `space/seccomp-chromium.json` is Docker's
  default profile plus the namespace syscalls the sandbox needs, instead of
  `--no-sandbox` or `seccomp=unconfined`.
- Importing logins lets every agent in the space act as you on those sites.
  paddock asks for `-y` and copies only the sites you name.
- cua-driver telemetry is turned off inside spaces.

## Status

Prototype. Validated on an arm64 Linux compute machine: two agents on
different machines working in their own tabs at once, cross-agent refusals
(including when one agent's view of a tab is stale), pause and resume, Herdr
tab typing into a space app, and login import into the space browser. Mac
spaces (macOS apps) and a k3s deployment are next.

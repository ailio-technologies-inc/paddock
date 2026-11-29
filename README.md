<p align="center"><img src="brand/icon.svg" width="96" height="96" alt=""></p>

<h1 align="center">paddock</h1>

<p align="center"><strong>Shared desktops for agents and people.</strong><br>
A logged-in Google Chrome that many agents drive at once, from any machine. You watch it live and take over any time.</p>

<p align="center">
  <a href="#install"><strong>Install</strong></a> ·
  <a href="https://paddock.ailio.dev">paddock.ailio.dev</a> ·
  <a href="#connect-an-agent">Connect an agent</a> ·
  <a href="https://github.com/ailio-technologies-inc/paddock/releases">Releases</a>
</p>

<p align="center"><img src="docs/screenshots/space.jpg" width="720" alt="A paddock space: Google Chrome on the space's desktop, showing paddock.ailio.dev."></p>

A **space** is a remote desktop with Google Chrome (and any other Linux app) that several agents use at once while you watch. Agents drive it with [cua-driver](https://github.com/trycua/cua), so they use tools they already know; you watch it through [screen-relay](https://github.com/vercel-labs/screen-relay)'s H.264 stream in a browser, any terminal with Kitty graphics, or a [Herdr](https://herdr.dev) tab. paddock adds what neither has on its own: pairing, so only agents you approve can join; leases, so two agents never drive the same tab; a pause switch; an activity log; and login import from your Chrome.

<table>
<tr>
<td width="50%" valign="top"><img src="docs/screenshots/page.jpg" alt="A space's page: the live desktop, with agents, leases and the activity log beside it."><br><sub><b>The space's page.</b> The live desktop beside who is connected, what each agent holds and what they did.</sub></td>
<td width="50%" valign="top"><pre><code>$ paddock code work --agent builder
Pairing code for work: 482 913
  (one use, 5 minutes)

$ paddock join work@100.64.0.7 \
    --code 482913 --agent builder
joined work as builder
Claude Code now has MCP server
paddock-work

$ paddock watch work
work · watch · 1 agent
  i interact · p pause · c code</code></pre><sub><b>Pair, join, watch.</b> Nothing joins without a code; <code>paddock watch</code> streams the desktop into your terminal.</sub></td>
</tr>
</table>

```
 your Mac                            compute machine (tailnet)
 ────────                            ──────────────────────────────────────────────
 paddock watch / Herdr tab ─┐        ┌ paddockd :7700 ─────────────────────────────┐
 paddock open (browser)  ───┼───────▶│  /mcp   one cua-driver session per agent    │
 Claude Code (agent key) ───┘        │  /      screen-relay viewer, /stream, /input │
                                     │  /_paddock/api  pairing, leases, pause, log │
 an agent on another box ──MCP──────▶│                                             │
                                     │  XFCE · Google Chrome · cua-driver · AT-SPI │
                                     └─────────────────────────────────────────────┘
```

## Install

```sh
curl -fsSL https://paddock.ailio.dev/install.sh | sh
# or: npm install -g github:ailio-technologies-inc/paddock#v0.1.0
```

Needs Node 22+, Docker where spaces run, and ffmpeg where you watch. The
space image is published for amd64 and arm64 as
`ghcr.io/ailio-technologies-inc/paddock-space`; `paddock build` builds it
locally instead.

## Quick start

```sh
paddock up work --tailnet            # start space "work", reachable on your tailnet
paddock watch work                   # live video in this terminal (i to interact)
paddock open work                    # or in your browser
paddock herdr                        # add paddock to the Herdr app
```

## Connect an agent

Always with a pairing code:

```sh
paddock code work --agent builder    # on the owner's machine: a one-use 6-digit code (5 min)
paddock join work@100.x.y.z --code 482913 --agent builder   # on the agent's machine
```

Or run `paddock join` with no code: it finds spaces on your tailnet, shows a
code and waits until the owner approves it (on the space's page, in Herdr,
or `paddock approve work 482913`). `paddock help` lists everything.

## How agents share a space

- **Pairing.** Nothing joins without a code: one the owner made, or one the
  agent shows and the owner approves. Five wrong codes cancel every open one.
  Each agent gets its own revocable key that can use the agent tools only:
  not the live view, raw input, pause, logins or approvals.
- **Browser tabs run in parallel.** Each agent works in its own tab. Acting
  on a tab leases it for 2 minutes (renewed as it works); another agent is
  refused and told who holds it. A tab paddock cannot identify is refused,
  never let through.
- **Other apps take turns.** One desktop has one keyboard focus, so acting on
  a window leases that window. `paddock_lease` holds things longer.
- **People come first.** Pause agents (page, Herdr, `p` in `paddock watch`,
  or `paddock pause`) refuses every agent input until you resume.
- **Everything is logged**, with typed text redacted to its length.

## Watching

`paddock watch` decodes the H.264 stream with ffmpeg and draws it with Kitty
graphics: full frames double-buffered, then only the changed region as small
patches. Press `i` to interact (keys, clicks, drags and scrolling go to the
desktop over the stream's own connection; `Ctrl-]` stops). In watch mode:
`p` pause, `c` pairing code, `a`/`d` approve or deny a join, `b` browser view.

In Herdr: `paddock herdr` installs a `paddock` command and a mod. From the
command palette, *Paddock: live video of a space* opens a video tab and
*Paddock: space controls* the agents and pairing pane.

## Display

Spaces have no GPU, so Chrome draws in software (WebGL through SwiftShader).
The default is 2400x1500 at 1.5x: pages lay out like 1600x1000 but stay sharp
on Retina screens. Measured while scrolling: 1x about 45 fps but soft, 1.5x
about 25 fps, 2x about 9 fps. Pick with `paddock up <space> --resolution
1600x1000 --scale 1`.

## Security notes

- The space token is full control of its desktop and every login in it.
  It is stored mode 600 and sent only as a bearer header or an HttpOnly
  cookie. Agents get their own keys instead.
- `paddock up` binds to loopback, or to your tailnet address with
  `--tailnet`. Don't publish a space on a public interface.
- Chrome keeps its sandbox: `space/seccomp-chromium.json` is Docker's default
  profile plus the namespace syscalls the sandbox needs.
- Importing logins lets every agent in the space act as you on those sites;
  paddock asks for `-y` and copies only the sites you name.
- cua-driver telemetry is turned off inside spaces.

## Status

Prototype. Validated on an arm64 Linux compute machine: agents on two machines
in their own tabs at once, cross-agent refusals (including stale views of a
tab), pause, pairing (codes, approvals, guess limits, revocation), live video
and input in Herdr and the browser. Next: spaces on a real desktop (a Mac's
own screen and GPU) and on k3s.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

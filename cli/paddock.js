#!/usr/bin/env node
// paddock: run shared desktops ("spaces") that agents and people use together.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import * as logins from "./logins.js";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..");
const registryFile = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "paddock", "spaces.json");
const DEFAULT_IMAGE = process.env.PADDOCK_IMAGE ?? "paddock-space:dev";

// ---- registry ------------------------------------------------------------------
// ~/.config/paddock/spaces.json maps a space name to its URL and token. It
// holds tokens, so it is kept private to the user.

function readRegistry() {
  try { return JSON.parse(readFileSync(registryFile, "utf8")); } catch { return { spaces: {} }; }
}
function writeRegistry(r) {
  mkdirSync(dirname(registryFile), { recursive: true, mode: 0o700 });
  writeFileSync(registryFile, JSON.stringify(r, null, 2) + "\n", { mode: 0o600 });
  chmodSync(registryFile, 0o600);
}
function space(name) {
  const s = readRegistry().spaces[name];
  if (!s) die(`no space named ${name}. \`paddock ls\` lists them; \`paddock up ${name}\` starts one here.`);
  return { name, ...s };
}

// ---- helpers --------------------------------------------------------------------

function die(msg, code = 1) { console.error(`paddock: ${msg}`); process.exit(code); }
const isLoopback = (u) => ["127.0.0.1", "localhost", "[::1]"].includes(new URL(u).hostname);
const valid = (n) => /^[a-z0-9][a-z0-9-]{0,40}$/.test(n) || die(`space names use a-z, 0-9 and '-' (got ${JSON.stringify(n)})`);

async function call(s, path, init = {}) {
  const r = await fetch(new URL(path, s.url), { ...init, headers: { authorization: `Bearer ${s.token}`, "content-type": "application/json", "x-paddock-agent": init.agent ?? "person", ...(init.headers ?? {}) } });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error ?? `${r.status} ${r.statusText}`);
  return body;
}

// PADDOCK_DOCKER overrides the docker command, e.g. "sudo docker" on a host
// where your user is not in the docker group.
const dockerCmd = (process.env.PADDOCK_DOCKER ?? "docker").split(/\s+/).filter(Boolean);
function docker(args, opts = {}) {
  const r = spawnSync(dockerCmd[0], [...dockerCmd.slice(1), ...args], { encoding: "utf8", ...opts });
  if (r.status !== 0 && !opts.allowFail) die(`docker ${args[0]} failed: ${(r.stderr || r.stdout).trim()}`);
  return r;
}

async function freePort(host, start) {
  for (let p = start; p < start + 200; p++) {
    const ok = await new Promise((res) => {
      const s = net.createServer().once("error", () => res(false)).once("listening", () => s.close(() => res(true)));
      s.listen(p, host);
    });
    if (ok) return p;
  }
  die("no free port found");
}

function tailnetIp() {
  try { return execFileSync("tailscale", ["ip", "-4"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n")[0]; } catch { return null; }
}

function openUrl(u) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
  spawn(cmd, [u], { stdio: "ignore", detached: true, shell: process.platform === "win32" }).unref();
}

// ---- commands ---------------------------------------------------------------------

const commands = {
  async up(argv) {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
      tailnet: { type: "boolean" }, port: { type: "string" }, image: { type: "string" }, resolution: { type: "string" },
    } });
    const name = positionals[0] ?? die("usage: paddock up <space> [--tailnet] [--port N] [--resolution 1600x1000]");
    valid(name);
    const container = `paddock-${name}`;
    const existing = docker(["inspect", "-f", "{{.State.Running}}", container], { allowFail: true });
    if (existing.status === 0) {
      if (existing.stdout.trim() !== "true") docker(["start", container]);
    } else {
      const bind = values.tailnet ? (tailnetIp() ?? die("--tailnet: tailscale has no IPv4 address on this machine")) : "127.0.0.1";
      const port = values.port ? Number(values.port) : await freePort(bind, 7700);
      const seccomp = join(repo, "space", "seccomp-chromium.json");
      docker(["run", "-d", "--name", container, "--hostname", name, "--restart", "unless-stopped",
        "--label", `paddock.space=${name}`,
        "--security-opt", `seccomp=${seccomp}`,
        "-e", `PADDOCK_SPACE=${name}`,
        ...(values.resolution ? ["-e", `PADDOCK_RESOLUTION=${values.resolution}`] : []),
        "-p", `${bind}:${port}:7700`,
        "-v", `${container}-data:/data`,
        values.image ?? DEFAULT_IMAGE]);
    }
    const portLine = docker(["port", container, "7700/tcp"]).stdout.trim().split("\n")[0];
    const [host, port] = [portLine.slice(0, portLine.lastIndexOf(":")), portLine.slice(portLine.lastIndexOf(":") + 1)];
    const url = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`;
    process.stdout.write(`starting ${name} `);
    for (let i = 0; i < 90; i++) {
      try { const r = await fetch(new URL("/_paddock/healthz", url)); if (r.ok) break; } catch {}
      process.stdout.write(".");
      await new Promise((r) => setTimeout(r, 1000));
    }
    const token = docker(["exec", container, "cat", "/data/paddock/token"]).stdout.trim();
    const reg = readRegistry();
    reg.spaces[name] = { url, token, local: { container } };
    writeRegistry(reg);
    console.log(`\n${name} is up at ${url}`);
    console.log(`  watch:   paddock open ${name}`);
    console.log(`  agents:  paddock join ${name}`);
    if (isLoopback(url)) console.log(`  (only this machine can reach it; \`paddock rm ${name}\` then \`paddock up ${name} --tailnet\` to share it)`);
    else console.log(`  share:   paddock share ${name}`);
  },

  async add(argv) {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { token: { type: "string" } } });
    const [name, url] = positionals;
    if (!name || !url) die("usage: paddock add <space> <url> --token <token>   (or pipe the token on stdin)");
    valid(name);
    let token = values.token;
    if (!token) {
      if (process.stdin.isTTY) die("give --token, or pipe the token on stdin");
      const chunks = [];
      for await (const c of process.stdin) chunks.push(c);
      token = Buffer.concat(chunks).toString("utf8").trim();
    }
    const s = { name, url: url.replace(/\/$/, ""), token };
    await call(s, "/_paddock/api/status").catch((e) => die(`could not reach ${name} at ${url}: ${e.message}`));
    const reg = readRegistry();
    reg.spaces[name] = { url: s.url, token };
    writeRegistry(reg);
    console.log(`added ${name} (${s.url})`);
  },

  async ls() {
    const reg = readRegistry();
    const names = Object.keys(reg.spaces);
    if (!names.length) return console.log("no spaces yet. `paddock up <space>` starts one.");
    for (const n of names) {
      const s = { name: n, ...reg.spaces[n] };
      let line = `${n.padEnd(20)} ${s.url.padEnd(28)}`;
      try {
        const st = await call(s, "/_paddock/api/status");
        line += ` up · ${st.agents.length} agent${st.agents.length === 1 ? "" : "s"} · ${st.leases.length} lease${st.leases.length === 1 ? "" : "s"}${st.paused ? " · PAUSED" : ""}`;
      } catch { line += " unreachable"; }
      console.log(line + (s.local ? "" : "  (remote)"));
    }
  },

  async status(argv) {
    const s = space(argv[0] ?? die("usage: paddock status <space>"));
    const st = await call(s, "/_paddock/api/status");
    console.log(JSON.stringify(st, null, 2));
  },

  async open(argv) {
    const s = space(argv[0] ?? die("usage: paddock open <space>"));
    // The viewer decodes video with WebCodecs, which browsers allow only on
    // HTTPS or loopback pages. A remote space is forwarded to a loopback port.
    let base = s.url;
    if (!isLoopback(s.url)) {
      const target = new URL(s.url);
      const server = net.createServer((c) => {
        const up = net.connect(Number(target.port || 80), target.hostname);
        c.pipe(up).pipe(c);
        const end = () => { c.destroy(); up.destroy(); };
        c.on("error", end); up.on("error", end);
      });
      const port = await freePort("127.0.0.1", 17700);
      await new Promise((r) => server.listen(port, "127.0.0.1", r));
      base = `http://127.0.0.1:${port}`;
      console.log(`forwarding ${base} -> ${s.url} (Ctrl-C to stop)`);
    }
    openUrl(`${base}/_paddock/login?token=${encodeURIComponent(s.token)}`);
    if (base === s.url) console.log(`opened ${s.name} in your browser`);
  },

  async join(argv) {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
      agent: { type: "string" }, client: { type: "string", default: "claude" }, scope: { type: "string", default: "user" },
    } });
    const s = space(positionals[0] ?? die("usage: paddock join <space> [--agent NAME] [--client claude|codex|json] [--scope user|project|local]"));
    const agent = values.agent ?? `${hostname().split(".")[0]}`;
    const url = `${s.url}/mcp`;
    const server = `paddock-${s.name}`;
    if (values.client === "claude") {
      spawnSync("claude", ["mcp", "remove", "-s", values.scope, server], { stdio: "ignore" });
      const r = spawnSync("claude", ["mcp", "add", "--transport", "http", "-s", values.scope, server, url,
        "-H", `Authorization: Bearer ${s.token}`, "-H", `X-Paddock-Agent: ${agent}`], { encoding: "utf8" });
      if (r.status !== 0) die(`claude mcp add failed: ${(r.stderr || r.stdout).trim()}`);
      console.log(`Claude Code now has MCP server ${server} (agent name "${agent}", scope ${values.scope}). New Claude sessions see it; tools are cua-driver's plus paddock_*.`);
    } else if (values.client === "codex") {
      console.log(`# add to ~/.codex/config.toml\n[mcp_servers.${server.replace(/-/g, "_")}]\nurl = "${url}"\nhttp_headers = { "Authorization" = "Bearer ${s.token}", "X-Paddock-Agent" = "${agent}" }`);
    } else {
      console.log(JSON.stringify({ mcpServers: { [server]: { type: "http", url, headers: { Authorization: `Bearer ${s.token}`, "X-Paddock-Agent": agent } } } }, null, 2));
    }
  },

  async share(argv) {
    const s = space(argv[0] ?? die("usage: paddock share <space>"));
    if (isLoopback(s.url)) die(`${s.name} listens on this machine only. Recreate it with \`paddock up ${s.name} --tailnet\` to share it.`);
    console.error(`Run this on the other machine. It contains the space's token: anyone with it can see and drive ${s.name}. Send it only over a private channel.\n`);
    console.log(`echo '${s.token}' | paddock add ${s.name} ${s.url}`);
  },

  async pause(argv) {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { reason: { type: "string" } } });
    const s = space(positionals[0] ?? die("usage: paddock pause <space> [--reason TEXT]"));
    await call(s, "/_paddock/api/pause", { method: "POST", body: JSON.stringify({ by: `person@${hostname().split(".")[0]}`, reason: values.reason }) });
    console.log(`paused agents in ${s.name}`);
  },

  async resume(argv) {
    const s = space(argv[0] ?? die("usage: paddock resume <space>"));
    await call(s, "/_paddock/api/resume", { method: "POST" });
    console.log(`resumed agents in ${s.name}`);
  },

  async note(argv) {
    const [name, ...words] = argv;
    const s = space(name ?? die("usage: paddock note <space> <text>"));
    await call(s, "/_paddock/api/note", { method: "POST", body: JSON.stringify({ text: words.join(" "), agent: `person@${hostname().split(".")[0]}` }) });
  },

  async log(argv) {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { follow: { type: "boolean", short: "f" }, limit: { type: "string", default: "50" } } });
    const s = space(positionals[0] ?? die("usage: paddock log <space> [-f]"));
    const fmt = (e) => {
      const t = new Date(e.at).toLocaleTimeString();
      const who = e.agent ?? e.app ?? "space";
      const rest = e.kind === "call" ? `${e.ok ? "" : "FAILED "}${e.tool} ${JSON.stringify(e.args)}`
        : e.kind === "note" ? `“${e.text}”`
        : Object.entries(e).filter(([k]) => !["at", "kind", "agent"].includes(k)).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(" ");
      return `${t}  ${who.padEnd(16)} ${e.kind.padEnd(16)} ${rest}`;
    };
    for (const e of await call(s, `/_paddock/api/activity?limit=${values.limit}`)) console.log(fmt(e));
    if (!values.follow) return;
    const r = await fetch(new URL("/_paddock/api/events", s.url), { headers: { authorization: `Bearer ${s.token}` } });
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = block.match(/^event: (.*)$/m)?.[1];
        const data = block.match(/^data: (.*)$/m)?.[1];
        if (ev === "activity" && data) console.log(fmt(JSON.parse(data)));
      }
    }
  },

  async logins(argv) {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
      profile: { type: "string" }, sites: { type: "string" }, list: { type: "boolean" }, profiles: { type: "boolean" }, yes: { type: "boolean", short: "y" },
    } });
    if (process.platform !== "darwin") die("importing logins reads Google Chrome on macOS; on other systems sign in through `paddock open`.");
    if (values.profiles) {
      for (const p of logins.listProfiles()) console.log(`${p.dir.padEnd(12)} ${p.name}${p.email ? ` <${p.email}>` : ""}`);
      return;
    }
    const profile = logins.resolveProfile(values.profile) ?? die(`no Chrome profile ${values.profile ?? ""}; \`paddock logins --profiles\` lists them`);
    if (values.list) {
      console.log(`sites with logins in Chrome profile "${profile.name}" (${profile.dir}):`);
      for (const s of logins.listSites(profile.dir).slice(0, 200)) console.log(`  ${s.site.padEnd(36)} ${s.cookies} cookies`);
      return;
    }
    const s = space(positionals[0] ?? die("usage: paddock logins <space> --sites github.com,vercel.com [--profile NAME]\n       paddock logins --list [--profile NAME]   |   paddock logins --profiles"));
    const sites = (values.sites ?? die("choose the sites to share with --sites a.com,b.com (`paddock logins --list` shows them). Every agent in the space can act as you on these sites."))
      .split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
    if (!values.yes) {
      console.error(`Every agent in space ${s.name} will be able to act as you on: ${sites.join(", ")}`);
      console.error(`macOS may ask to let paddock read "Chrome Safe Storage" from your keychain; that is Chrome's cookie key.`);
      console.error(`Re-run with -y to go ahead.`);
      process.exit(2);
    }
    const cookies = logins.readCookies(profile.dir, sites);
    if (!cookies.length) die(`Chrome profile "${profile.name}" has no cookies for ${sites.join(", ")}`);
    const r = await call(s, "/_paddock/api/cookies", { method: "POST", body: JSON.stringify({ cookies }), agent: `person@${hostname().split(".")[0]}` });
    console.log(`imported ${r.imported} cookies into ${s.name} for ${r.sites.join(", ")}`);
  },

  async down(argv) {
    const s = space(argv[0] ?? die("usage: paddock down <space>"));
    if (!s.local) die(`${s.name} runs on another machine; stop it there.`);
    docker(["stop", s.local.container]);
    console.log(`stopped ${s.name} (its data is kept; \`paddock up ${s.name}\` starts it again)`);
  },

  async rm(argv) {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { purge: { type: "boolean" } } });
    const s = space(positionals[0] ?? die("usage: paddock rm <space> [--purge]"));
    if (s.local) {
      docker(["rm", "-f", s.local.container], { allowFail: true });
      if (values.purge) docker(["volume", "rm", `${s.local.container}-data`], { allowFail: true });
    }
    const reg = readRegistry();
    delete reg.spaces[s.name];
    writeRegistry(reg);
    console.log(`removed ${s.name}${s.local ? (values.purge ? " and its data (logins, profiles, log)" : " (data volume kept; --purge deletes it)") : " from this machine's list"}`);
  },

  async build() {
    const r = spawnSync(dockerCmd[0], [...dockerCmd.slice(1), "build", "-t", DEFAULT_IMAGE, join(repo, "space")], { stdio: "inherit" });
    process.exit(r.status ?? 1);
  },

  help() {
    console.log(`paddock: shared desktops for agents and people

  paddock build                         build the space image
  paddock up <space> [--tailnet]        start a space here (--tailnet: reachable from your tailnet)
  paddock ls                            spaces this machine knows, with agents and leases
  paddock open <space>                  watch and take over in your browser
  paddock join <space> [--agent NAME]   give Claude Code (or --client codex|json) this space's tools
  paddock share <space>                 the command that adds this space on another machine
  paddock add <space> <url>             add a space shared with you (token on stdin)
  paddock logins <space> --sites a,b    copy your Chrome logins for those sites into the space
  paddock logins --list | --profiles    sites with logins / Chrome profiles on this Mac
  paddock pause|resume <space>          stop or restart agent input
  paddock note <space> <text>           write to the activity log
  paddock log <space> [-f]              activity: who did what
  paddock status <space>                everything as JSON
  paddock down <space>                  stop (keeps data)    paddock rm <space> [--purge]`);
  },
};

const [cmd, ...rest] = process.argv.slice(2);
const fn = commands[cmd ?? "help"] ?? commands[{ "-h": "help", "--help": "help" }[cmd]];
if (!fn) die(`unknown command ${cmd}. \`paddock help\` lists them.`);
try { await fn(rest); } catch (e) { die(e.message); }

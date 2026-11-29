#!/usr/bin/env node
// paddock: run shared desktops ("spaces") that agents and people use together.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import * as logins from "./logins.js";
import { watch } from "./watch.js";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..");
const registryFile = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "paddock", "spaces.json");
const VERSION = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).version;
// The published image for this version (amd64 and arm64); `paddock build`
// builds the same image locally from space/.
const DEFAULT_IMAGE = process.env.PADDOCK_IMAGE ?? `ghcr.io/ailio-technologies-inc/paddock-space:${VERSION}`;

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
  writeCurlConfigs(r);
}

// One curl config per space (header with its token), so other tools such as
// the Herdr app mod can fetch from a space without the token on a command line.
function writeCurlConfigs(r) {
  const dir = join(dirname(registryFile), "curl");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  for (const [name, s] of Object.entries(r.spaces)) {
    const f = join(dir, `${name}.conf`);
    writeFileSync(f, `header = "Authorization: Bearer ${s.token}"\n`, { mode: 0o600 });
    chmodSync(f, 0o600);
  }
  for (const f of readdirSync(dir)) if (f.endsWith(".conf") && !r.spaces[f.slice(0, -5)]) rmSync(join(dir, f), { force: true });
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
// `--on <ssh target>` runs the space on another machine's Docker over ssh
// (DOCKER_HOST=ssh://…), such as a machine with a GPU.
function docker(args, opts = {}) {
  const { host, ...rest } = opts;
  const env = host ? { ...process.env, DOCKER_HOST: `ssh://${host}` } : process.env;
  const cmd = host ? ["docker"] : dockerCmd;
  const r = spawnSync(cmd[0], [...cmd.slice(1), ...args], { encoding: "utf8", env, ...rest });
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

function tailnetIp(host) {
  const [cmd, args] = host ? ["ssh", ["-o", "BatchMode=yes", host, "tailscale ip -4"]] : ["tailscale", ["ip", "-4"]];
  try { return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n")[0] || null; } catch { return null; }
}

/** Ports the host's containers already publish (for picking one on another machine). */
function usedPorts(host) {
  const out = docker(["ps", "-a", "--format", "{{.Ports}}"], { host, allowFail: true }).stdout ?? "";
  return new Set([...out.matchAll(/:(\d+)->/g)].map((m) => Number(m[1])));
}

/** Which GPU a host can pass to a space: "nvidia", "dri" or "off". */
function detectGpu(host) {
  const info = docker(["info", "--format", "{{range $k, $v := .Runtimes}}{{$k}} {{end}}"], { host, allowFail: true }).stdout ?? "";
  if (/\bnvidia\b/.test(info)) return "nvidia";
  const dri = host
    ? spawnSync("ssh", ["-o", "BatchMode=yes", host, "ls /dev/dri"], { encoding: "utf8" }).stdout ?? ""
    : (existsSync("/dev/dri") ? readdirSync("/dev/dri").join("\n") : "");
  return /renderD\d+/.test(dri) ? "dri" : "off";
}

/** docker run flags for a GPU. */
function gpuFlags(mode, host) {
  if (mode === "nvidia") return ["--gpus", "all", "-e", "NVIDIA_DRIVER_CAPABILITIES=all"];
  if (mode === "dri") {
    // The render node's group, so the space's user may open it.
    const gid = (host ? spawnSync("ssh", ["-o", "BatchMode=yes", host, "stat -c %g /dev/dri/renderD128"], { encoding: "utf8" }).stdout : spawnSync("stat", ["-c", "%g", "/dev/dri/renderD128"], { encoding: "utf8" }).stdout)?.trim();
    return ["--device", "/dev/dri", ...(gid ? ["--group-add", gid] : [])];
  }
  return [];
}

/** The identity settings from up/set flags, checked. */
function identityBody(values) {
  const body = {};
  if (values.tz) {
    try { new Intl.DateTimeFormat("en", { timeZone: values.tz }); } catch { die(`unknown timezone ${values.tz} (an IANA name such as America/Vancouver)`); }
    body.tz = values.tz;
  }
  if (values.lang) {
    try { Intl.getCanonicalLocales(values.lang); } catch { die(`not a language tag: ${values.lang} (such as en-CA)`); }
    body.lang = values.lang;
  }
  const routes = [values.proxy && "proxy", values["exit-node"] && "exit-node", values.direct && "direct"].filter(Boolean);
  if (routes.length > 1) die("give one of --proxy, --exit-node or --direct");
  if (values.direct) body.egress = { kind: "direct" };
  if (values.proxy) {
    const url = values.proxy === "-" ? readFileSync(0, "utf8").trim() : values.proxy;
    try { const u = new URL(url); if (!/^(https?|socks5h?):$/.test(u.protocol)) throw 0; } catch { die("--proxy takes http://[user:pass@]host:port, https://… or socks5://… (or - to read it from stdin)"); }
    body.egress = { kind: "proxy", url };
  }
  if (values["exit-node"]) {
    body.egress = { kind: "exit-node", node: values["exit-node"] };
    const f = values["ts-authkey-file"];
    if (f) body.egress.authKey = readFileSync(f === "-" ? 0 : f, "utf8").trim();
    else if (process.env.TS_AUTHKEY) body.egress.authKey = process.env.TS_AUTHKEY;
  }
  return body;
}

const identityOptions = {
  tz: { type: "string" }, lang: { type: "string" }, proxy: { type: "string" }, "exit-node": { type: "string" },
  "ts-authkey-file": { type: "string" }, direct: { type: "boolean" },
};

function printIdentity(d) {
  const e = d.egress;
  const route = e.kind === "direct" ? "direct (the host's own address)"
    : e.kind === "proxy" ? `proxy ${e.proxy ?? "(not set: the browser is held)"}`
    : `exit node ${e.node}${e.exitOnline ? " (connected)" : ` (NOT connected: ${e.problem ?? "starting"})`}`;
  console.log(`  timezone  ${d.tz}\n  language  ${d.lang}\n  egress    ${route}${d.ready ? "" : "  — the browser's traffic is refused until it is ready"}\n  gpu       ${d.gpu.mode}${d.gpu.note ? ` (${d.gpu.note})` : ""}`);
}

function openUrl(u) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
  spawn(cmd, [u], { stdio: "ignore", detached: true, shell: process.platform === "win32" }).unref();
}

// ---- joining ------------------------------------------------------------------------

/** Tailnet IP -> "host (owner)", to say who is really asking to join. */
function tailnetNames() {
  try {
    const st = JSON.parse(execFileSync("tailscale", ["status", "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
    const users = st.User ?? {};
    const out = {};
    for (const n of [st.Self, ...Object.values(st.Peer ?? {})]) for (const ip of n?.TailscaleIPs ?? []) out[ip] = `${(n.HostName || ip)}${users[n.UserID]?.LoginName ? ` (${users[n.UserID].LoginName})` : n.Tags?.length ? ` (${n.Tags.join(",")})` : ""}`;
    return out;
  } catch { return {}; }
}

/** Spaces on the tailnet: every online peer (and this machine) on ports 7700-7703. */
async function discover() {
  let st;
  try { st = JSON.parse(execFileSync("tailscale", ["status", "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })); } catch { st = null; }
  const hosts = [];
  const add = (n) => { const ip = (n?.TailscaleIPs ?? []).find((x) => x.includes(".")); if (ip && (n.Online !== false)) hosts.push({ ip, host: (n.HostName || n.DNSName || ip).split(".")[0] }); };
  if (st) { add({ ...st.Self, Online: true }); for (const p of Object.values(st.Peer ?? {})) add(p); }
  hosts.push({ ip: "127.0.0.1", host: "this machine" });
  const known = new Set(Object.values(readRegistry().spaces).map((x) => x.url));
  const probes = hosts.flatMap((h) => [7700, 7701, 7702, 7703].map(async (port) => {
    const url = `http://${h.ip}:${port}`;
    try {
      const r = await fetch(`${url}/_paddock/healthz`, { signal: AbortSignal.timeout(900) });
      const j = await r.json();
      return j?.paddock ? { space: j.space, url, host: h.host, known: known.has(url) } : null;
    } catch { return null; }
  }));
  const seen = new Set();
  return (await Promise.all(probes)).filter(Boolean).filter((f) => !seen.has(f.space + f.url) && seen.add(f.space + f.url));
}

/** Ask a space to let this agent in: with a code a person made it is immediate; otherwise show our code and wait for approval. */
async function pairWith(url, agent, code) {
  const body = { agent, machine: hostname().split(".")[0], client: `paddock-cli ${process.version}`, code: code || undefined };
  const r = await fetch(`${url}/_paddock/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) die(j.error ?? `the space refused: ${r.status}`);
  if (j.status === "approved") { console.error(`joined ${j.space} as ${j.agent}`); return j.key; }
  console.error(`Asked ${j.space} to let ${agent} in. Code: ${j.code}`);
  console.error(`Approve it on the space's page, in the Herdr pane, or with: paddock approve ${j.space} ${j.code}`);
  const end = Date.now() + (j.expiresIn ?? 600) * 1000;
  while (Date.now() < end) {
    await new Promise((res) => setTimeout(res, 2000));
    const p = await fetch(`${url}/_paddock/pair/${j.id}?secret=${j.secret}`).then((x) => x.json()).catch(() => ({ status: "pending" }));
    if (p.status === "approved") { console.error(`approved: ${agent} is in ${j.space}`); return p.key; }
    if (p.status === "denied") die("the request was denied");
    if (p.status === "expired") die("the request expired before anyone approved it");
  }
  die("nobody approved the request in time");
}

async function decideCli(argv, approve) {
  const [name, which] = argv;
  const s = space(name ?? die(`usage: paddock ${approve ? "approve" : "deny"} <space> [code]`));
  let id = which;
  if (!id) {
    const { pending } = await call(s, "/_paddock/api/pair");
    if (pending.length !== 1) die(pending.length ? `${pending.length} requests are waiting; give the code (\`paddock requests ${s.name}\`)` : `nobody is waiting to join ${s.name}`);
    id = pending[0].id;
  }
  const r = await call(s, `/_paddock/api/pair/${encodeURIComponent(id)}/${approve ? "approve" : "deny"}`, { method: "POST", agent: `person@${hostname().split(".")[0]}` });
  console.log(`${approve ? "approved" : "denied"} ${r.agent}`);
}

function configureClient(client, scope, name, url, key) {
  const server = `paddock-${name}`;
  const mcp = `${url}/mcp`;
  if (client === "claude") {
    spawnSync("claude", ["mcp", "remove", "-s", scope, server], { stdio: "ignore" });
    const r = spawnSync("claude", ["mcp", "add", "--transport", "http", "-s", scope, server, mcp, "-H", `Authorization: Bearer ${key}`], { encoding: "utf8" });
    if (r.status !== 0) die(`claude mcp add failed: ${(r.stderr || r.stdout).trim()}`);
    console.log(`Claude Code now has MCP server ${server} (scope ${scope}). New Claude sessions get the space's tools.`);
  } else if (client === "codex") {
    console.log(`# add to ~/.codex/config.toml\n[mcp_servers.${server.replace(/-/g, "_")}]\nurl = "${mcp}"\nhttp_headers = { "Authorization" = "Bearer ${key}" }`);
  } else {
    console.log(JSON.stringify({ mcpServers: { [server]: { type: "http", url: mcp, headers: { Authorization: `Bearer ${key}` } } } }, null, 2));
  }
}

// ---- commands ---------------------------------------------------------------------

const commands = {
  async up(argv) {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
      tailnet: { type: "boolean" }, port: { type: "string" }, image: { type: "string" }, resolution: { type: "string" }, scale: { type: "string" },
      on: { type: "string" }, gpu: { type: "string" }, ...identityOptions,
    } });
    const name = positionals[0] ?? die("usage: paddock up <space> [--tailnet] [--on user@host] [--gpu auto|nvidia|dri|off] [--tz Area/City] [--lang en-CA] [--proxy URL | --exit-node NODE]");
    valid(name);
    const host = values.on;
    const container = `paddock-${name}`;
    const ident = identityBody(values);
    const existing = docker(["inspect", "-f", "{{.State.Running}}", container], { host, allowFail: true });
    if (existing.status === 0) {
      if (existing.stdout.trim() !== "true") docker(["start", container], { host });
    } else {
      const bind = values.tailnet || host ? (tailnetIp(host) ?? die(`--tailnet: tailscale has no IPv4 address on ${host ?? "this machine"}`)) : "127.0.0.1";
      const gpuWanted = values.gpu ?? "auto";
      if (!["auto", "nvidia", "dri", "off"].includes(gpuWanted)) die("--gpu is auto, nvidia, dri or off");
      const gpu = gpuWanted === "auto" ? detectGpu(host) : gpuWanted;
      // A new space takes this machine's timezone and language unless told otherwise.
      const local = Intl.DateTimeFormat().resolvedOptions();
      const tz = ident.tz ?? local.timeZone ?? "UTC";
      const lang = ident.lang ?? (local.locale && local.locale !== "und" ? local.locale : "en-US");
      const egress = ident.egress?.kind ?? "direct";
      const seccomp = join(repo, "space", "seccomp-chromium.json");
      const used = host ? usedPorts(host) : new Set();
      let port = values.port ? Number(values.port) : host ? 7700 : await freePort(bind, 7700);
      while (used.has(port) && !values.port) port++;
      for (let attempt = 0; ; attempt++) {
        const r = docker(["run", "-d", "--name", container, "--hostname", name, "--restart", "unless-stopped",
          "--label", `paddock.space=${name}`,
          "--security-opt", `seccomp=${seccomp}`,
          "-e", `PADDOCK_SPACE=${name}`, "-e", `PADDOCK_TZ=${tz}`, "-e", `PADDOCK_LANG=${lang}`, "-e", `PADDOCK_GPU=${gpu}`,
          "-e", `PADDOCK_EGRESS=${egress}`, ...(ident.egress?.node ? ["-e", `PADDOCK_EXIT_NODE=${ident.egress.node}`] : []),
          ...gpuFlags(gpu, host),
          ...(values.resolution ? ["-e", `PADDOCK_RESOLUTION=${values.resolution}`] : []),
          ...(values.scale ? ["-e", `PADDOCK_SCALE=${values.scale}`] : []),
          ...(process.env.PADDOCK_BROWSER_ARGS ? ["-e", `PADDOCK_BROWSER_ARGS=${process.env.PADDOCK_BROWSER_ARGS}`] : []),
          "-p", `${bind}:${port}:7700`,
          "-v", `${container}-data:/data`,
          values.image ?? DEFAULT_IMAGE], { host, allowFail: true });
        if (r.status === 0) break;
        const err = (r.stderr || r.stdout).trim();
        docker(["rm", "-f", container], { host, allowFail: true });
        if (/port is already allocated|address already in use/i.test(err) && !values.port && attempt < 50) { port++; continue; }
        die(`docker run failed: ${err}`);
      }
      if (gpu !== "off") console.log(`GPU: ${gpu}${gpuWanted === "auto" ? " (found on the host)" : ""}`);
    }
    const portLine = docker(["port", container, "7700/tcp"], { host }).stdout.trim().split("\n")[0];
    const [bound, port] = [portLine.slice(0, portLine.lastIndexOf(":")), portLine.slice(portLine.lastIndexOf(":") + 1)];
    const url = `http://${bound === "0.0.0.0" ? "127.0.0.1" : bound}:${port}`;
    process.stdout.write(`starting ${name} `);
    for (let i = 0; i < 90; i++) {
      try { const r = await fetch(new URL("/_paddock/healthz", url)); if (r.ok) break; } catch {}
      process.stdout.write(".");
      await new Promise((r) => setTimeout(r, 1000));
    }
    const token = docker(["exec", container, "cat", "/data/paddock/token"], { host }).stdout.trim();
    const reg = readRegistry();
    reg.spaces[name] = { url, token, local: { container, ...(host ? { host } : {}) } };
    writeRegistry(reg);
    // Secrets (a proxy URL, a Tailscale auth key) go through the API, never the container's environment.
    if (Object.keys(ident).length) await call({ url, token }, "/_paddock/api/identity", { method: "POST", body: JSON.stringify(ident) }).catch((e) => console.log(`\ncould not apply the settings: ${e.message}`));
    console.log(`\n${name} is up at ${url}${host ? ` (on ${host})` : ""}`);
    printIdentity(await call({ url, token }, "/_paddock/api/identity").catch(() => ({ tz: "?", lang: "?", egress: { kind: "?" }, gpu: { mode: "?" }, ready: true })));
    console.log(`  watch:   paddock open ${name}`);
    console.log(`  agents:  paddock join ${name}`);
    console.log(`  check:   paddock check ${name}   (how sites see it)`);
    if (isLoopback(url)) console.log(`  (only this machine can reach it; \`paddock rm ${name}\` then \`paddock up ${name} --tailnet\` to share it)`);
    else console.log(`  share:   paddock share ${name}`);
  },

  async set(argv) {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: identityOptions });
    const s = space(positionals[0] ?? die("usage: paddock set <space> [--tz Area/City] [--lang en-CA] [--proxy URL|- | --exit-node NODE [--ts-authkey-file F] | --direct]"));
    const body = identityBody(values);
    if (!Object.keys(body).length) die("nothing to set: give --tz, --lang, --proxy, --exit-node or --direct");
    const d = await call(s, "/_paddock/api/identity", { method: "POST", body: JSON.stringify(body) });
    console.log(`${s.name}: browser restarted${d.browser?.reopened ? ` with its ${d.browser.reopened} pages` : ""}`);
    printIdentity(d);
  },

  async identity(argv) {
    const s = space(argv[0] ?? die("usage: paddock identity <space>"));
    console.log(s.name);
    printIdentity(await call(s, "/_paddock/api/identity"));
  },

  async check(argv) {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { json: { type: "boolean" } } });
    const s = space(positionals[0] ?? die("usage: paddock check <space> [--json]"));
    process.stderr.write(`checking ${s.name}: opening the bot tests in its browser (about 30 s)…\n`);
    const r = await call(s, "/_paddock/api/check", { method: "POST", body: "{}" });
    if (values.json) return console.log(JSON.stringify(r, null, 2));
    const v = r.seen ?? {};
    console.log(`\n${s.name} as sites see it`);
    if (v.error) console.log(`  (could not read: ${v.error})`);
    else {
      const ip = v.ip ?? {};
      console.log(`  address   ${ip.address ?? "?"}  ${[ip.city, ip.region, ip.country].filter(Boolean).join(", ")}  ${ip.org ?? ""}`);
      console.log(`  timezone  ${v.timezone} (address: ${ip.timezone ?? "?"})`);
      console.log(`  language  ${(v.languages ?? []).join(", ")}`);
      console.log(`  browser   ${(v.brands ?? []).find((b) => /Chrome/.test(b)) ?? v.userAgent} on ${v.platform} ${v.platformVersion ?? ""}`);
      console.log(`  webgl     ${v.webgl ? `${v.webgl.vendor} · ${v.webgl.renderer}` : "none"}`);
      const rtc = Array.isArray(v.webrtc) ? v.webrtc : [];
      console.log(`  webrtc    ${rtc.length ? [...new Set(rtc.map((c) => `${c.type} ${c.address}`))].join(", ") : "no candidates"}`);
      console.log(`  screen    ${v.screen} · ${v.cores} cores · webdriver ${v.webdriver}`);
    }
    const t = r.tests ?? {};
    console.log("\ntests");
    if (t.sannysoft) console.log(`  bot.sannysoft.com          ${t.sannysoft.error ? `error: ${t.sannysoft.error}` : `${t.sannysoft.passed}/${t.sannysoft.total} passed${t.sannysoft.failed?.length ? `; failed: ${t.sannysoft.failed.join("; ")}` : ""}${t.sannysoft.warn?.length ? `; warn: ${t.sannysoft.warn.join(", ")}` : ""}`}`);
    if (t.rebrowser) console.log(`  bot-detector.rebrowser.net ${t.rebrowser.error ? `error: ${t.rebrowser.error}` : t.rebrowser.tests?.length ? (t.rebrowser.detected.length ? `DETECTED: ${t.rebrowser.detected.join(", ")}` : `no detection (${t.rebrowser.tests.filter((x) => x.status === "ok").length} tests ok)`) : "could not read the results"}`);
    if (t.browserscan) console.log(`  browserscan.net            ${t.browserscan.error ? `error: ${t.browserscan.error}` : t.browserscan.verdict ? `${t.browserscan.verdict}${t.browserscan.abnormal?.length ? `; abnormal: ${t.browserscan.abnormal.join(", ")}` : ""}` : "could not read the verdict"}`);
    if (r.notes?.length) { console.log("\nnotes"); for (const n of r.notes) console.log(`  - ${n}`); }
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
      // A detached forwarder, so this command can return (Herdr's Live view
      // runs it) while the viewer keeps working.
      const port = await freePort("127.0.0.1", 17700);
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "forward", s.name, "--port", String(port)], { detached: true, stdio: "ignore" });
      child.unref();
      base = `http://127.0.0.1:${port}`;
      for (let i = 0; i < 50; i++) {
        const up = await new Promise((res) => { const c = net.connect(port, "127.0.0.1", () => { c.end(); res(true); }).on("error", () => res(false)); });
        if (up) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      console.log(`opened ${s.name} through ${base} (the forward stops after 10 idle minutes)`);
    }
    openUrl(`${base}/_paddock/login?token=${encodeURIComponent(s.token)}`);
    if (base === s.url) console.log(`opened ${s.name} in your browser`);
  },

  async discover() {
    const found = await discover();
    if (!found.length) return console.log("no paddock spaces found on your tailnet (ports 7700-7703).");
    for (const f of found) console.log(`${f.space.padEnd(20)} ${f.url.padEnd(28)} on ${f.host}${f.known ? "  (known here)" : ""}`);
  },

  async forward(argv) {
    // Loopback forward to a remote space for the browser viewer (WebCodecs
    // needs HTTPS or loopback). Exits after 10 minutes without connections.
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { port: { type: "string" } } });
    const s = space(positionals[0] ?? die("usage: paddock forward <space> --port N"));
    const target = new URL(s.url);
    let open = 0, idle;
    const arm = () => { clearTimeout(idle); if (!open) idle = setTimeout(() => process.exit(0), 10 * 60 * 1000); };
    const server = net.createServer((c) => {
      open++; clearTimeout(idle);
      const up = net.connect(Number(target.port || 80), target.hostname);
      c.pipe(up).pipe(c);
      let done = false;
      const end = () => { if (done) return; done = true; open--; c.destroy(); up.destroy(); arm(); };
      c.on("close", end); up.on("close", end); c.on("error", end); up.on("error", end);
    });
    server.listen(Number(values.port ?? die("--port is required")), "127.0.0.1", arm);
    await new Promise(() => {});
  },

  async join(argv) {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
      agent: { type: "string" }, client: { type: "string", default: "claude" }, scope: { type: "string", default: "user" },
      code: { type: "string" }, "no-client": { type: "boolean" },
    } });
    const agent = values.agent ?? hostname().split(".")[0];
    const target = positionals[0];
    const reg = readRegistry();
    let name, url, key;

    // Every join goes through a pairing code: one a person made (--code), or
    // one this agent shows and a person approves.
    const at = target?.match(/^([a-z0-9-]+)@([\w.-]+(?::\d+)?)$/); // space@host[:port]
    if (at) {
      name = at[1]; url = `http://${at[2].includes(":") ? at[2] : `${at[2]}:7700`}`;
      key = await pairWith(url, agent, values.code);
    } else if (target && reg.spaces[target]) {
      const s = { name: target, ...reg.spaces[target] };
      name = target; url = s.url;
      if (s.role === "agent" && !values.code) key = s.token;
      else if (s.role === "agent") key = await pairWith(url, agent, values.code);
      else {
        // You own this space: make a code and pair with it, the same way
        // another machine would.
        const c = values.code ? { code: values.code } : await call(s, "/_paddock/api/codes", { method: "POST", body: JSON.stringify({ agent }) });
        if (!values.code) console.error(`pairing ${agent} with ${name} using code ${c.code}`);
        key = await pairWith(url, agent, c.code);
      }
    } else {
      // Find spaces on the tailnet. Others may run spaces there too, so the
      // space's owner still has to give or approve a code.
      const found = (await discover()).filter((f) => !target || f.space === target);
      if (!found.length) die(target ? `no space named ${target} found on your tailnet (try ${target}@<host>)` : "no paddock spaces found on your tailnet. Is one running with --tailnet?");
      if (found.length > 1) die(`several spaces found; say which:\n${found.map((f) => `  paddock join ${f.space}@${new URL(f.url).host}    (on ${f.host})`).join("\n")}`);
      name = found[0].space; url = found[0].url;
      key = await pairWith(url, agent, values.code);
    }

    if (!reg.spaces[name] || reg.spaces[name].role === "agent") {
      reg.spaces[name] = { url, token: key, role: "agent", agent };
      writeRegistry(reg);
    }
    if (values["no-client"]) return console.log(`${agent} can use ${name}. Its key is in ${registryFile}.`);
    configureClient(values.client, values.scope, name, url, key);
  },

  async code(argv) {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { agent: { type: "string" } } });
    const s = space(positionals[0] ?? die("usage: paddock code <space> [--agent NAME]"));
    if (s.role === "agent") die(`you joined ${s.name} as an agent; only its owner can make pairing codes.`);
    const r = await call(s, "/_paddock/api/codes", { method: "POST", body: JSON.stringify({ agent: values.agent }) });
    const host = new URL(s.url).host;
    console.error(`Pairing code for ${s.name}: ${r.code.slice(0, 3)} ${r.code.slice(3)}  (one use, ${Math.round(r.expiresIn / 60)} minutes)`);
    console.log(`paddock join ${s.name}@${host} --code ${r.code}${values.agent ? ` --agent ${values.agent}` : ""}`);
  },

  async requests(argv) {
    const s = space(argv[0] ?? die("usage: paddock requests <space>"));
    const { pending } = await call(s, "/_paddock/api/pair");
    if (!pending.length) return console.log(`nobody is waiting to join ${s.name}`);
    const names = tailnetNames();
    for (const r of pending) console.log(`${r.code}  ${r.agent}${r.machine ? ` on ${r.machine}` : ""}${r.from ? ` from ${names[r.from] ?? r.from}` : ""}${r.client ? ` (${r.client})` : ""}   paddock approve ${s.name} ${r.code}`);
  },

  async approve(argv) { await decideCli(argv, true); },
  async deny(argv) { await decideCli(argv, false); },

  async agents(argv) {
    const s = space(argv[0] ?? die("usage: paddock agents <space>"));
    const { keys } = await call(s, "/_paddock/api/agents");
    if (!keys.length) return console.log(`no agent keys for ${s.name}`);
    for (const k of keys) console.log(`${k.id}  ${k.name.padEnd(20)} ${(k.machine || "").padEnd(18)} since ${k.created.slice(0, 16)}${k.lastSeen ? `  last seen ${k.lastSeen.slice(0, 16)}` : ""}`);
  },

  async revoke(argv) {
    const [name, id] = argv;
    const s = space(name ?? die("usage: paddock revoke <space> <key id or agent name>"));
    const r = await call(s, `/_paddock/api/agents/${encodeURIComponent(id ?? die("which key? `paddock agents <space>` lists them"))}`, { method: "DELETE" });
    console.log(`revoked ${r.revoked}'s key for ${s.name}; its open sessions were closed`);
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
    docker(["stop", s.local.container], { host: s.local.host });
    console.log(`stopped ${s.name} (its data is kept; \`paddock up ${s.name}\` starts it again)`);
  },

  async rm(argv) {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { purge: { type: "boolean" } } });
    const s = space(positionals[0] ?? die("usage: paddock rm <space> [--purge]"));
    if (s.local) {
      docker(["rm", "-f", s.local.container], { host: s.local.host, allowFail: true });
      if (values.purge) docker(["volume", "rm", `${s.local.container}-data`], { host: s.local.host, allowFail: true });
    }
    const reg = readRegistry();
    delete reg.spaces[s.name];
    writeRegistry(reg);
    console.log(`removed ${s.name}${s.local ? (values.purge ? " and its data (logins, profiles, log)" : " (data volume kept; --purge deletes it)") : " from this machine's list"}`);
  },

  async herdr() {
    // Install the Herdr app mod and make sure every space has its curl config.
    const appHome = process.env.HERDR_APP_HOME ?? join(homedir(), ".config", "herdr-app");
    if (!existsSync(appHome)) die(`the Herdr app's folder is not at ${appHome}`);
    const dest = join(appHome, "mods", "paddock");
    cpSync(join(repo, "herdr-app", "mods", "paddock"), dest, { recursive: true });
    // Tell the mod how to run this CLI (for the video stream and Live view).
    mkdirSync(join(appHome, "data", "paddock"), { recursive: true });
    writeFileSync(join(appHome, "data", "paddock", "config.json"), JSON.stringify({ node: process.execPath, cli: fileURLToPath(import.meta.url) }, null, 2));
    // A `paddock` command on PATH, so Herdr tabs can run `paddock watch`.
    const shim = join(homedir(), ".local", "bin", "paddock");
    const body = `#!/bin/sh\n# paddock (installed by \`paddock herdr\`)\nexec "${process.execPath}" "${fileURLToPath(import.meta.url)}" "$@"\n`;
    if (existsSync(shim) && !readFileSync(shim, "utf8").includes("installed by `paddock herdr`")) console.log(`left ${shim} alone: it is not paddock's`);
    else { mkdirSync(dirname(shim), { recursive: true }); writeFileSync(shim, body, { mode: 0o755 }); chmodSync(shim, 0o755); }
    writeRegistry(readRegistry());
    const r = spawnSync("herdr-app", ["check", dest], { encoding: "utf8" });
    if (r.error) console.log(`installed the mod at ${dest} (herdr-app not on PATH, so it was not checked)`);
    else if (r.status !== 0) die(`the mod failed Herdr's check:\n${(r.stderr || r.stdout).trim()}`);
    else console.log(`installed the Herdr mod at ${dest}. In Herdr, open the command palette: "Paddock: live video of a space" (smooth video) or "Paddock: space controls".`);
  },

  async watch(argv) {
    const reg = readRegistry();
    const owned = Object.entries(reg.spaces).filter(([, x]) => x.role !== "agent").map(([n]) => n);
    const name = argv[0] ?? (owned.length === 1 ? owned[0] : die(owned.length ? `which space? ${owned.join(", ")}` : "no spaces you own on this machine; `paddock up <space>` starts one"));
    const s = space(name);
    if (s.role === "agent") die("watching needs the space token; agent keys cannot watch");
    const c = (sp, path, init) => call(sp, path, init);
    c.open = (sp) => commands.open([sp.name]);
    await watch(s, { call: c });
  },

  async stream(argv) {
    // Decode a space's H.264 stream (screen-relay /stream?view=1) into JPEG
    // frames in --out, with --out/latest naming the newest. For viewers that
    // cannot decode video themselves, such as the Herdr app pane.
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
      out: { type: "string" }, seconds: { type: "string", default: "590" }, quality: { type: "string", default: "6" },
      width: { type: "string" },
    } });
    const s = space(positionals[0] ?? die("usage: paddock stream <space> --out DIR [--seconds N]"));
    if (s.role === "agent") die("the live stream needs the space token; agent keys cannot watch it");
    const out = values.out ?? die("--out DIR is required");
    mkdirSync(out, { recursive: true });
    const ws = new WebSocket(`${s.url.replace(/^http/, "ws")}/stream?view=1`, { protocols: ["nsl1"], headers: { authorization: `Bearer ${s.token}` } });
    ws.binaryType = "arraybuffer";
    const ff = spawn("ffmpeg", ["-hide_banner", "-loglevel", "fatal", "-max_error_rate", "1", "-err_detect", "ignore_err", "-flags", "low_delay", "-probesize", "32", "-analyzeduration", "0",
      "-f", "h264", "-i", "pipe:0", "-fps_mode", "passthrough", "-threads", "1",
      // Frames only as wide as the viewer draws them: smaller files load faster.
      ...(values.width ? ["-vf", `scale=${Math.max(320, Math.min(3840, Number(values.width) & ~1))}:-2:flags=fast_bilinear`] : []), "-f", "image2pipe", "-c:v", "mjpeg", "-strict", "unofficial", "-q:v", values.quality, "pipe:1"], { stdio: ["pipe", "pipe", "inherit"] });
    ff.on("error", (e) => die(`ffmpeg: ${e.message} (install ffmpeg)`));
    const AUD = Buffer.from([0, 0, 0, 1, 0x09, 0xf0]);
    let n = 0, buf = Buffer.alloc(0);
    const written = [];
    ff.stdout.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const start = buf.indexOf(Buffer.from([0xff, 0xd8]));
        if (start < 0) { buf = Buffer.alloc(0); return; }
        const end = buf.indexOf(Buffer.from([0xff, 0xd9]), start + 2);
        if (end < 0) { buf = buf.subarray(start); return; }
        const jpg = buf.subarray(start, end + 2);
        buf = buf.subarray(end + 2);
        const name = `f-${++n}.jpg`;
        writeFileSync(join(out, name), jpg);
        writeFileSync(join(out, "latest.tmp"), name);
        renameSync(join(out, "latest.tmp"), join(out, "latest"));
        written.push(name);
        while (written.length > 12) rmSync(join(out, written.shift()), { force: true });
      }
    });
    const header = (type, gen, seq, len) => {
      const h = Buffer.alloc(20);
      h.write("NSL1", 0, "ascii"); h.writeUInt8(1, 4); h.writeUInt8(type, 5); h.writeUInt32BE(gen, 8); h.writeUInt32BE(seq, 12); h.writeUInt32BE(len, 16);
      return h;
    };
    ws.onmessage = (ev) => {
      const m = Buffer.from(ev.data);
      if (m.length < 20 || m.toString("ascii", 0, 4) !== "NSL1") return;
      const type = m.readUInt8(5), gen = m.readUInt32BE(8), seq = m.readUInt32BE(12), len = m.readUInt32BE(16);
      if (type !== 1) return; // cursor and other messages: not needed here
      const p = m.subarray(20, 20 + len);
      writeFileSync(join(out, "size"), `${p.readUInt16BE(0)}x${p.readUInt16BE(2)}`);
      ff.stdin.write(p.subarray(12)); // after width, height and capture time: the H.264 access unit
      ff.stdin.write(AUD); // ends the access unit now, so ffmpeg emits it without waiting for the next one
      ws.send(header(2, gen, seq, 0)); // ACK in order so the server keeps sending
    };
    const stop = (code = 0) => { try { ws.close(); } catch {} ff.stdin.end(); setTimeout(() => process.exit(code), 200); };
    ws.onerror = () => { console.error(`paddock: could not stream ${s.name}`); stop(1); };
    ws.onclose = () => stop(0);
    setTimeout(() => stop(0), Number(values.seconds) * 1000);
    process.on("SIGTERM", () => stop(0));
    process.on("SIGINT", () => stop(0));
    await new Promise(() => {});
  },

  async watch(argv) {
    const reg = readRegistry();
    const owned = Object.entries(reg.spaces).filter(([, x]) => x.role !== "agent").map(([n]) => n);
    const name = argv[0] ?? (owned.length === 1 ? owned[0] : die(owned.length ? `which space? ${owned.join(", ")}` : "no spaces you own on this machine; `paddock up <space>` starts one"));
    const s = space(name);
    if (s.role === "agent") die("watching needs the space token; agent keys cannot watch");
    const c = (sp, path, init) => call(sp, path, init);
    c.open = (sp) => commands.open([sp.name]);
    await watch(s, { call: c });
  },

  async stream(argv) {
    // Decode a space's H.264 stream (screen-relay /stream?view=1) into JPEG
    // frames in --out, with --out/latest naming the newest. For viewers that
    // cannot decode video themselves, such as the Herdr app pane.
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
      out: { type: "string" }, seconds: { type: "string", default: "590" }, quality: { type: "string", default: "6" },
      width: { type: "string" },
    } });
    const s = space(positionals[0] ?? die("usage: paddock stream <space> --out DIR [--seconds N]"));
    if (s.role === "agent") die("the live stream needs the space token; agent keys cannot watch it");
    const out = values.out ?? die("--out DIR is required");
    mkdirSync(out, { recursive: true });
    const ws = new WebSocket(`${s.url.replace(/^http/, "ws")}/stream?view=1`, { protocols: ["nsl1"], headers: { authorization: `Bearer ${s.token}` } });
    ws.binaryType = "arraybuffer";
    const ff = spawn("ffmpeg", ["-hide_banner", "-loglevel", "fatal", "-max_error_rate", "1", "-err_detect", "ignore_err", "-flags", "low_delay", "-probesize", "32", "-analyzeduration", "0",
      "-f", "h264", "-i", "pipe:0", "-fps_mode", "passthrough", "-threads", "1",
      // Frames only as wide as the viewer draws them: smaller files load faster.
      ...(values.width ? ["-vf", `scale=${Math.max(320, Math.min(3840, Number(values.width) & ~1))}:-2:flags=fast_bilinear`] : []), "-f", "image2pipe", "-c:v", "mjpeg", "-strict", "unofficial", "-q:v", values.quality, "pipe:1"], { stdio: ["pipe", "pipe", "inherit"] });
    ff.on("error", (e) => die(`ffmpeg: ${e.message} (install ffmpeg)`));
    const AUD = Buffer.from([0, 0, 0, 1, 0x09, 0xf0]);
    let n = 0, buf = Buffer.alloc(0);
    const written = [];
    ff.stdout.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const start = buf.indexOf(Buffer.from([0xff, 0xd8]));
        if (start < 0) { buf = Buffer.alloc(0); return; }
        const end = buf.indexOf(Buffer.from([0xff, 0xd9]), start + 2);
        if (end < 0) { buf = buf.subarray(start); return; }
        const jpg = buf.subarray(start, end + 2);
        buf = buf.subarray(end + 2);
        const name = `f-${++n}.jpg`;
        writeFileSync(join(out, name), jpg);
        writeFileSync(join(out, "latest.tmp"), name);
        renameSync(join(out, "latest.tmp"), join(out, "latest"));
        written.push(name);
        while (written.length > 12) rmSync(join(out, written.shift()), { force: true });
      }
    });
    const header = (type, gen, seq, len) => {
      const h = Buffer.alloc(20);
      h.write("NSL1", 0, "ascii"); h.writeUInt8(1, 4); h.writeUInt8(type, 5); h.writeUInt32BE(gen, 8); h.writeUInt32BE(seq, 12); h.writeUInt32BE(len, 16);
      return h;
    };
    ws.onmessage = (ev) => {
      const m = Buffer.from(ev.data);
      if (m.length < 20 || m.toString("ascii", 0, 4) !== "NSL1") return;
      const type = m.readUInt8(5), gen = m.readUInt32BE(8), seq = m.readUInt32BE(12), len = m.readUInt32BE(16);
      if (type !== 1) return; // cursor and other messages: not needed here
      const p = m.subarray(20, 20 + len);
      writeFileSync(join(out, "size"), `${p.readUInt16BE(0)}x${p.readUInt16BE(2)}`);
      ff.stdin.write(p.subarray(12)); // after width, height and capture time: the H.264 access unit
      ff.stdin.write(AUD); // ends the access unit now, so ffmpeg emits it without waiting for the next one
      ws.send(header(2, gen, seq, 0)); // ACK in order so the server keeps sending
    };
    const stop = (code = 0) => { try { ws.close(); } catch {} ff.stdin.end(); setTimeout(() => process.exit(code), 200); };
    ws.onerror = () => { console.error(`paddock: could not stream ${s.name}`); stop(1); };
    ws.onclose = () => stop(0);
    setTimeout(() => stop(0), Number(values.seconds) * 1000);
    process.on("SIGTERM", () => stop(0));
    process.on("SIGINT", () => stop(0));
    await new Promise(() => {});
  },

  async build(argv) {
    const { values } = parseArgs({ args: argv, options: { on: { type: "string" } } });
    // Tagged as the published image, so `paddock up` uses this build.
    const r = docker(["build", "-t", DEFAULT_IMAGE, join(repo, "space")], { host: values.on, stdio: "inherit", allowFail: true });
    process.exit(r.status ?? 1);
  },

  version() { console.log(VERSION); },

  help() {
    console.log(`paddock ${VERSION}: shared desktops for agents and people

  paddock build [--on user@host]        build the space image (here, or on that machine)
  paddock herdr                         add the paddock pane to the Herdr app
  paddock up <space> [--tailnet]        start a space here (--tailnet: reachable from your tailnet)
      [--on user@host]                  …or on another machine's Docker, over ssh (implies --tailnet)
      [--gpu auto|nvidia|dri|off]       draw on the host's GPU (auto: when it has one)
      [--tz Area/City] [--lang en-CA]   what sites see (default: this machine's)
      [--proxy URL | --exit-node NODE]  where the browser leaves from: one proxy, or an exit node on
                                        your tailnet (--ts-authkey-file F logs the space in)
  paddock set <space> [same flags|--direct]  change the timezone, language or egress (restarts Chrome)
  paddock identity <space>              the space's timezone, language, egress and GPU
  paddock check <space>                 how sites see it: address, timezone, WebGL, and bot tests
                                        (bot.sannysoft.com, bot-detector.rebrowser.net, browserscan.net)
  paddock ls                            spaces this machine knows, with agents and leases
  paddock open <space>                  watch and take over in your browser
  paddock watch [space]                 live video in this terminal (Herdr, Ghostty, Kitty)
  paddock discover                      spaces on your tailnet
  paddock join [space|space@host]       connect an agent. Always with a pairing code: --code from the
                                        owner, or show one for the owner to approve. Sets up Claude Code
                                        (--client codex|json, --agent NAME, --no-client)
  paddock code <space> [--agent NAME]   a one-use pairing code (5 min) and the join command for it
  paddock requests|approve|deny <space> agents waiting to join; let them in or not
  paddock agents <space>                agent keys    paddock revoke <space> <key|name>
  paddock share <space>                 the owner command for another person's machine (space token)
  paddock add <space> <url>             add a space with its token (on stdin)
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
const fn = commands[cmd ?? "help"] ?? commands[{ "-h": "help", "--help": "help", "-v": "version", "--version": "version" }[cmd]];
if (!fn) die(`unknown command ${cmd}. \`paddock help\` lists them.`);
try { await fn(rest); } catch (e) { die(e.message); }

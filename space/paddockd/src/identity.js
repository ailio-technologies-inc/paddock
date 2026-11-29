// What a space looks like from the outside: its timezone, its languages, the
// address its browser leaves from, and whether it draws on a GPU.
//
// Settings come from `paddock up` (PADDOCK_TZ, PADDOCK_LANG, PADDOCK_EGRESS,
// PADDOCK_EXIT_NODE, PADDOCK_GPU) and are overridden by `paddock set`, which
// saves them in <data>/paddock/identity.json (mode 600: a proxy URL can hold a
// password). A secret (a proxy URL, a Tailscale auth key) never goes through the
// container's environment, so `docker inspect` never shows it.
//
// EGRESS. "direct": the host's own address. "proxy": every browser request goes
// through one upstream proxy (http, https or socks5, with or without a
// password). "exit-node": through a Tailscale exit node on your tailnet, such as
// your home network, so sites see that address. Either way one address per
// space: logged-in sites flag a session whose address keeps changing.
// Chrome talks to a forwarder on loopback, which adds the credentials Chrome
// cannot send itself. FAIL CLOSED: while the upstream is not ready (no proxy set
// yet, exit node offline) the forwarder refuses, so nothing leaves directly.
// WebRTC is held to the proxy by Chrome's managed policy (WebRtcIPHandling),
// which, unlike the command-line switch, keeps the host's address out of ICE
// candidates (measured by ailio-render, infra k8s/apps/ailio-render).
import { spawn, execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, chmodSync, mkdirSync, rmSync, readdirSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";
import { join } from "node:path";
import { promisify } from "node:util";
import { config } from "./config.js";
import * as state from "./state.js";

const run = promisify(execFile);
const file = join(config.state, "identity.json");
const POLICY_DIR = process.env.PADDOCK_POLICY_DIR ?? "/etc/opt/chrome/policies/managed";
export const FORWARDER_PORT = 7781;
const TS_SOCKS = 1055;
const tsSocket = join(config.run, "tailscaled.sock");
const tsState = join(config.data, "tailscale");

// ---- settings -----------------------------------------------------------------------

function load() {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; }
}
function save(s) {
  writeFileSync(file, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
  chmodSync(file, 0o600);
}

export function validTimezone(tz) {
  try { new Intl.DateTimeFormat("en", { timeZone: tz }); return existsSync(join("/usr/share/zoneinfo", tz)) || !existsSync("/usr/share/zoneinfo"); } catch { return false; }
}
export function validLang(l) {
  try { return Intl.getCanonicalLocales(l).length === 1; } catch { return false; }
}

/** A proxy URL's parts, or an error. http, https and socks5 (socks5h) only. */
export function parseProxy(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error("the proxy is not a URL (http://user:pass@host:port or socks5://host:port)"); }
  const scheme = u.protocol.replace(/:$/, "").replace(/^socks5h$/, "socks5");
  if (!["http", "https", "socks5"].includes(scheme)) throw new Error(`proxy scheme ${u.protocol} is not supported (http, https, socks5)`);
  const port = Number(u.port || { http: 80, https: 443, socks5: 1080 }[scheme]);
  return { scheme, host: u.hostname.replace(/^\[|\]$/g, ""), port, username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) };
}

/** The settings in force: identity.json over the environment `paddock up` gave. */
export function current() {
  const s = load();
  const env = process.env;
  const egress = s.egress ?? (env.PADDOCK_EGRESS === "exit-node" ? { kind: "exit-node", node: env.PADDOCK_EXIT_NODE } : env.PADDOCK_EGRESS === "proxy" ? { kind: "proxy", url: null } : { kind: "direct" });
  return {
    tz: s.tz ?? env.PADDOCK_TZ ?? "UTC",
    lang: s.lang ?? env.PADDOCK_LANG ?? "en-US",
    egress,
    gpu: env.PADDOCK_GPU ?? "off",
  };
}

/** What the owner sees: no password, no auth key. */
export function describe() {
  const c = current();
  const e = c.egress;
  let egress = { kind: e.kind };
  if (e.kind === "proxy") {
    if (e.url) { const p = parseProxy(e.url); egress = { kind: "proxy", proxy: `${p.scheme}://${p.username ? `${p.username}:***@` : ""}${p.host}:${p.port}` }; }
    else egress = { kind: "proxy", proxy: null, note: "no proxy set yet: the browser is held until `paddock set <space> --proxy <url>`" };
  }
  if (e.kind === "exit-node") egress = { kind: "exit-node", node: e.node, ...tsStatus };
  return { tz: c.tz, lang: c.lang, egress, gpu: gpuState(), ready: upstreamReady() };
}

/** Apply a change from `paddock set`. Returns whether the browser must restart. */
export async function update(body) {
  const s = load();
  if (body.tz !== undefined) { if (!validTimezone(body.tz)) throw new Error(`unknown timezone ${body.tz} (an IANA name such as America/Vancouver)`); s.tz = body.tz; }
  if (body.lang !== undefined) { if (!validLang(body.lang)) throw new Error(`not a language tag: ${body.lang} (such as en-CA)`); s.lang = body.lang; }
  if (body.egress) {
    const e = body.egress;
    if (e.kind === "direct") s.egress = { kind: "direct" };
    else if (e.kind === "proxy") { parseProxy(e.url); s.egress = { kind: "proxy", url: e.url }; }
    else if (e.kind === "exit-node") {
      if (!e.node || !/^[A-Za-z0-9.:_-]{1,253}$/.test(e.node)) throw new Error("name the exit node (its tailnet name or 100.x address)");
      s.egress = { kind: "exit-node", node: e.node };
      if (e.authKey) {
        mkdirSync(tsState, { recursive: true, mode: 0o700 });
        writeFileSync(join(tsState, "authkey"), e.authKey.trim() + "\n", { mode: 0o600 });
      }
    } else throw new Error("egress is direct, proxy or exit-node");
  }
  save(s);
  await applyEgress();
  return true;
}

// ---- the browser's switches ------------------------------------------------------------

export function chromeEnv() {
  const c = current();
  const posix = c.lang.replace("-", "_");
  return { TZ: c.tz, LANG: `${posix}.UTF-8`, LANGUAGE: `${posix}:${c.lang.split("-")[0]}` };
}

export function acceptLanguages(lang) {
  const base = lang.split("-")[0];
  const list = [lang];
  if (base !== lang) list.push(base);
  if (base !== "en") list.push("en-US", "en");
  return [...new Set(list)].join(",");
}

export function chromeArgs() {
  const c = current();
  const args = [`--lang=${c.lang}`];
  if (c.egress.kind !== "direct") args.push(`--proxy-server=http://127.0.0.1:${FORWARDER_PORT}`, "--proxy-bypass-list=<-loopback>");
  return args;
}

/** Chrome's managed policy for the current egress (written before each start). */
export function writePolicy() {
  const c = current();
  const f = join(POLICY_DIR, "paddock.json");
  try {
    if (c.egress.kind === "direct") { rmSync(f, { force: true }); return; }
    writeFileSync(f, JSON.stringify({ WebRtcIPHandling: "disable_non_proxied_udp" }, null, 2));
  } catch (e) {
    state.log({ kind: "error", error: `chrome policy: ${e.message}` });
  }
}

// ---- GPU -------------------------------------------------------------------------------

/** "off", or the device the browser draws on: "nvidia" or "dri" (Intel, AMD), when it is really there. */
export function gpuState() {
  const want = current().gpu;
  if (want === "off") return { mode: "off" };
  const dri = existsSync("/dev/dri") ? readdirSync("/dev/dri").filter((d) => d.startsWith("renderD")) : [];
  const nvidia = existsSync("/dev/nvidia0") || existsSync("/dev/nvidiactl");
  if (want === "nvidia" && nvidia) return { mode: "nvidia" };
  if (want === "dri" && dri.length) return { mode: "dri", devices: dri };
  return { mode: "off", wanted: want, note: `--gpu ${want} was asked for but no ${want === "nvidia" ? "NVIDIA device" : "/dev/dri render node"} is in the space; drawing in software` };
}

export function gpuArgs() {
  const g = gpuState();
  if (g.mode === "off") {
    // No GPU: composite on the CPU (much faster than an emulated GPU) and draw
    // WebGL (maps, canvases) with SwiftShader.
    return ["--disable-gpu-compositing", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"];
  }
  // A real GPU: WebGL and page rasterising on the device through ANGLE on
  // Vulkan; finished layers are composited on the CPU, because the display is a
  // virtual X screen the GPU cannot present to (vkCreateSwapchainKHR fails on
  // NVIDIA). Measured on a GTX 1080 Ti, 2400x1500 at 1.5x: WebGL reports
  // "ANGLE (NVIDIA, Vulkan … GeForce GTX 1080 Ti …)"; the WebGL Aquarium runs at
  // 60 fps (10 in software); scrolling ~31-35 fps either way (the stream's own
  // ceiling is about 30). A Vulkan compositor with read-back
  // (--disable-vulkan-surface) measured the same or slower.
  return [
    "--ignore-gpu-blocklist", "--enable-gpu-rasterization",
    "--use-angle=vulkan", "--enable-features=VulkanFromANGLE,DefaultANGLEVulkan", "--disable-gpu-compositing",
  ];
}

// ---- egress: the forwarder ---------------------------------------------------------------

let upstream = null; // { scheme, host, port, username, password } or null while not ready
let tsStatus = {};
let tsProc = null;
let tsTimer = null;

export function upstreamReady() {
  const e = current().egress;
  if (e.kind === "direct") return true;
  return !!upstream;
}

/**
 * Reads from a socket without losing bytes: one listener feeds one buffer;
 * done() pauses the socket and puts back what was not read, so a later pipe()
 * gets it. (Attaching and removing 'data' listeners per read loses whatever
 * arrives in between.)
 */
function reader(sock) {
  let buf = Buffer.alloc(0), want = null, failed = null;
  const wake = () => { if (want && (failed || want.test())) { const w = want; want = null; failed ? w.reject(failed) : w.resolve(); } };
  const onData = (d) => { buf = buf.length ? Buffer.concat([buf, d]) : d; wake(); };
  const onEnd = () => { failed = new Error("the connection closed"); wake(); };
  sock.on("data", onData); sock.on("end", onEnd); sock.on("error", onEnd);
  const until = (test) => new Promise((resolve, reject) => { want = { test, resolve, reject }; wake(); });
  return {
    async bytes(n) {
      await until(() => buf.length >= n);
      const out = buf.subarray(0, n); buf = buf.subarray(n); return out;
    },
    async head() {
      await until(() => buf.indexOf("\r\n\r\n") >= 0 || buf.length > 65536);
      const i = buf.indexOf("\r\n\r\n");
      if (i < 0) throw new Error("request head too large");
      const head = buf.subarray(0, i).toString("latin1"); buf = buf.subarray(i + 4); return head;
    },
    /** Stop reading; the socket is paused with the unread bytes back in it. */
    done() {
      sock.off("data", onData); sock.off("end", onEnd); sock.off("error", onEnd);
      sock.pause();
      if (buf.length) sock.unshift(buf);
      buf = Buffer.alloc(0);
    },
  };
}

function connectTo(u) {
  return new Promise((resolve, reject) => {
    const s = u.scheme === "https" ? tls.connect({ host: u.host, port: u.port, servername: u.host }) : net.connect({ host: u.host, port: u.port });
    s.setTimeout(20_000, () => s.destroy(new Error("proxy timed out")));
    s.once(u.scheme === "https" ? "secureConnect" : "connect", () => { s.setTimeout(0); resolve(s); });
    s.once("error", reject);
  });
}

/** A socket to host:port through the upstream proxy. */
async function dial(host, port) {
  const u = upstream;
  if (!u) throw new Error("egress not ready");
  const s = await connectTo(u);
  const r = reader(s);
  try {
  if (u.scheme === "socks5") {
    const auth = !!u.username;
    s.write(Buffer.from(auth ? [5, 1, 2] : [5, 1, 0]));
    const [, method] = await r.bytes(2);
    if (method === 2) {
      const user = Buffer.from(u.username), pass = Buffer.from(u.password);
      s.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
      const [, ok] = await r.bytes(2);
      if (ok !== 0) throw new Error("socks5: the proxy refused the username or password");
    } else if (method !== 0) throw new Error("socks5: no acceptable authentication method");
    const name = Buffer.from(host);
    const p = Buffer.alloc(2); p.writeUInt16BE(port);
    s.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, p]));
    const rep = await r.bytes(4);
    if (rep[1] !== 0) throw new Error(`socks5: connect refused (code ${rep[1]})`);
    const skip = rep[3] === 1 ? 4 : rep[3] === 4 ? 16 : (await r.bytes(1))[0];
    await r.bytes(skip + 2);
    return s;
  }
  const authz = u.username ? `Proxy-Authorization: Basic ${Buffer.from(`${u.username}:${u.password}`).toString("base64")}\r\n` : "";
  const target = host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
  s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${authz}\r\n`);
  const head = await r.head();
  const status = Number(head.split(" ")[1]);
  if (status !== 200) throw new Error(`proxy answered ${head.split("\r\n")[0]}`);
  return s;
  } catch (e) {
    s.destroy();
    throw e;
  } finally {
    r.done();
  }
}

function refuse(sock, why) {
  const body = `paddock: this space's browser leaves only through its ${current().egress.kind}, which is not ready (${why}). \`paddock identity <space>\` shows it.\n`;
  sock.end(`HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
}

async function handle(client) {
  client.on("error", () => {});
  const r = reader(client);
  let head;
  try { head = await r.head(); } catch { return client.destroy(); } finally { r.done(); }
  const [line, ...headers] = head.split("\r\n");
  const [method, target, version] = line.split(" ");
  if (!upstreamReady()) return refuse(client, current().egress.kind === "exit-node" ? (tsStatus.problem ?? "exit node not connected") : "no proxy set");
  try {
    if (method === "CONNECT") {
      const i = target.lastIndexOf(":");
      const host = target.slice(0, i).replace(/^\[|\]$/g, ""), port = Number(target.slice(i + 1));
      const up = await dial(host, port);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      up.on("error", () => client.destroy());
      client.pipe(up).pipe(client);
      return;
    }
    // A plain http:// request in absolute form: one request per connection.
    const url = new URL(target);
    const kept = headers.filter((h) => !/^(proxy-[a-z-]+|connection|keep-alive):/i.test(h));
    const reqHead = `${method} ${url.pathname}${url.search} ${version}\r\n${[...kept, "Connection: close"].join("\r\n")}\r\n\r\n`;
    const up = await dial(url.hostname, Number(url.port || 80));
    up.write(reqHead);
    up.on("error", () => client.destroy());
    client.pipe(up).pipe(client);
  } catch (e) {
    refuse(client, e.message);
  }
}

let server = null;
function startForwarder() {
  if (server) return;
  server = net.createServer(handle);
  server.on("error", (e) => state.log({ kind: "error", error: `egress forwarder: ${e.message}` }));
  server.listen(FORWARDER_PORT, "127.0.0.1");
}

// ---- egress: the Tailscale exit node -------------------------------------------------------

const ts = (args, opts = {}) => run("tailscale", ["--socket", tsSocket, ...args], { timeout: 60_000, ...opts });

function startTailscaled() {
  if (tsProc) return;
  mkdirSync(tsState, { recursive: true, mode: 0o700 });
  tsProc = spawn("tailscaled", ["--tun=userspace-networking", `--socks5-server=127.0.0.1:${TS_SOCKS}`, `--statedir=${tsState}`, `--socket=${tsSocket}`, "--no-logs-no-support"], { stdio: "ignore" });
  tsProc.on("exit", (code) => { tsProc = null; state.log({ kind: "egress.tailscaled.exited", code }); if (current().egress.kind === "exit-node") setTimeout(startTailscaled, 3000); });
}

const NOT_LOGGED_IN = "this space is not logged in to your tailnet: `paddock set <space> --exit-node <node> --ts-authkey-file <file>` (an auth key from the Tailscale admin console)";

/** Log in (with the auth key once) and use the exit node. Two steps: a node can resolve an exit node's name only once it is up. */
async function tsUp(node, backend) {
  const key = join(tsState, "authkey");
  try {
    if (backend !== "Running") {
      if (!existsSync(key) && backend === "NeedsLogin") { tsStatus = { ...tsStatus, problem: NOT_LOGGED_IN }; return; }
      await ts(["up", `--hostname=paddock-${config.space}`, "--accept-dns=false", "--timeout=45s", ...(existsSync(key) ? [`--auth-key=file:${key}`] : [])]);
      rmSync(key, { force: true }); // logged in: the node keeps its own credentials from now on
    }
    await ts(["set", `--exit-node=${node}`, "--exit-node-allow-lan-access=false"]);
  } catch (e) {
    const msg = String(e.stderr || e.message).trim().split("\n").slice(-2).join(" ");
    tsStatus = { ...tsStatus, problem: /NeedsLogin|not logged in|auth/i.test(msg) && !existsSync(key) ? NOT_LOGGED_IN : msg };
  }
}

/** Is the exit node really carrying traffic? Checked every 10 s; the forwarder refuses until it is. */
let checking = false;
async function checkExitNode() {
  const e = current().egress;
  if (e.kind !== "exit-node" || checking) return;
  checking = true;
  const before = tsStatus.problem;
  try {
    const { stdout } = await ts(["status", "--json"], { timeout: 10_000 });
    const st = JSON.parse(stdout);
    const exit = st.ExitNodeStatus;
    const online = st.BackendState === "Running" && exit?.Online === true && !!exit?.ID;
    tsStatus = { tailnetName: st.Self?.DNSName?.replace(/\.$/, ""), backend: st.BackendState, exitOnline: online, ...(online ? {} : { problem: st.BackendState !== "Running" ? `tailscale is ${st.BackendState}` : exit ? "the exit node is offline" : `exit node ${e.node} is not in use (is it advertised as an exit node, and may this node use it?)` }) };
    if (online && !upstream) { upstream = { scheme: "socks5", host: "127.0.0.1", port: TS_SOCKS, username: "", password: "" }; state.log({ kind: "egress.ready", via: `exit node ${e.node}` }); }
    if (!online && upstream) { upstream = null; state.log({ kind: "egress.down", error: tsStatus.problem }); }
    if (st.BackendState !== "Running" || !exit) await tsUp(e.node, st.BackendState);
  } catch (err) {
    upstream = null;
    tsStatus = { problem: `tailscale: ${String(err.message).split("\n")[0]}` };
  } finally {
    checking = false;
    if (tsStatus.problem && tsStatus.problem !== before) state.log({ kind: "egress.error", error: tsStatus.problem });
  }
}

/** Set up the egress the settings name. Call at start and after each change. */
export async function applyEgress() {
  const e = current().egress;
  writePolicy();
  clearInterval(tsTimer); tsTimer = null;
  if (e.kind === "direct") { upstream = null; return; }
  startForwarder();
  if (e.kind === "proxy") {
    upstream = e.url ? parseProxy(e.url) : null;
  } else {
    upstream = null;
    startTailscaled();
    for (let i = 0; i < 20 && !existsSync(tsSocket); i++) await new Promise((r) => setTimeout(r, 250));
    await checkExitNode();
    tsTimer = setInterval(checkExitNode, 10_000);
  }
}

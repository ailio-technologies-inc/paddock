// The apps a space runs. The shared browser starts with the space and is
// restarted if it crashes; other apps open on request. More apps can be
// declared in <data>/paddock/apps.json:
//   [{ "name": "slack", "command": "slack", "args": [], "autostart": true }]
import { spawn, execFile } from "node:child_process";
import { existsSync, readFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { config } from "./config.js";
import * as state from "./state.js";

const run = promisify(execFile);
// Google Chrome's own profile; a space made with the older Chromium image
// starts this one fresh.
const browserProfile = join(config.data, "browser", "chrome");

const builtin = [
  {
    name: "browser",
    description: "The shared Google Chrome, with the space's persistent profile and logins",
    command: process.env.PADDOCK_BROWSER ?? "google-chrome-stable",
    args: [
      `--user-data-dir=${browserProfile}`,
      `--remote-debugging-port=${config.chromeDebugPort}`,
      "--remote-debugging-address=127.0.0.1",
      "--force-renderer-accessibility",
      "--no-first-run",
      "--no-default-browser-check",
      "--password-store=basic",
      "--start-maximized",
      "--hide-crash-restore-bubble",
      // No GPU in a space. Composite pages with Chrome's own software
      // compositor (much faster than an emulated GPU), and render WebGL
      // (maps, canvases) with SwiftShader.
      "--disable-gpu-compositing",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
      "--ignore-gpu-blocklist",
      `--force-device-scale-factor=${process.env.PADDOCK_SCALE ?? "1.5"}`,
      // Without a GPU every animated scroll step is drawn in software; jump
      // straight to the new position instead.
      "--disable-smooth-scrolling",
      // Extra flags for experiments, e.g. PADDOCK_BROWSER_ARGS="--disable-gpu-compositing".
      ...(process.env.PADDOCK_BROWSER_ARGS ?? "").split(/\s+/).filter(Boolean),
    ],
    autostart: true,
    keepAlive: true,
    before() {
      mkdirSync(browserProfile, { recursive: true });
      // One Chromium per space: a lock left by a previous container is stale.
      for (const f of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) rmSync(join(browserProfile, f), { force: true });
      // A container stop kills Chromium; don't greet people with "Restore pages?".
      const prefs = join(browserProfile, "Default", "Preferences");
      if (existsSync(prefs)) {
        try {
          const p = JSON.parse(readFileSync(prefs, "utf8"));
          p.profile = { ...p.profile, exit_type: "Normal", exited_cleanly: true };
          writeFileSync(prefs, JSON.stringify(p));
        } catch {}
      }
    },
  },
  { name: "editor", description: "Mousepad text editor", command: "mousepad", args: [] },
  { name: "terminal", description: "XFCE terminal", command: "xfce4-terminal", args: [] },
];

function loadCatalog() {
  const file = join(config.state, "apps.json");
  let extra = [];
  if (existsSync(file)) {
    try { extra = JSON.parse(readFileSync(file, "utf8")); } catch (e) { state.log({ kind: "error", error: `apps.json: ${e.message}` }); }
  }
  const byName = new Map(builtin.map((a) => [a.name, a]));
  for (const a of extra) if (a?.name && a?.command) byName.set(a.name, { args: [], ...byName.get(a.name), ...a });
  return byName;
}

const env = () => ({ ...process.env, ...config.sessionEnv, GTK_MODULES: "gail:atk-bridge", NO_AT_BRIDGE: "0", GDK_SCALE: String(Math.max(1, Math.floor(Number(process.env.PADDOCK_SCALE ?? "1.5")))) });

/** @type {Map<string, {proc: import('node:child_process').ChildProcess, started: number}>} */
const running = new Map();
let stopping = false;

function start(app, extraArgs = []) {
  app.before?.();
  const proc = spawn(app.command, [...app.args, ...extraArgs], { env: env(), stdio: "ignore", detached: false });
  running.set(app.name, { proc, started: Date.now() });
  state.log({ kind: "app.started", app: app.name, pid: proc.pid });
  proc.on("exit", (code, signal) => {
    if (running.get(app.name)?.proc === proc) running.delete(app.name);
    if (stopping) return;
    state.log({ kind: "app.exited", app: app.name, code, signal });
    if (app.keepAlive) {
      const up = Date.now() - (running.get(app.name)?.started ?? Date.now());
      setTimeout(() => { if (!running.has(app.name) && !stopping) start(app); }, up < 10_000 ? 5000 : 1000);
    }
  });
  proc.on("error", (e) => state.log({ kind: "error", app: app.name, error: e.message }));
  return proc;
}

async function windowsOf(pid) {
  try {
    const { stdout } = await run("cua-driver", ["call", "--socket", config.cuaSocket, "list_windows", JSON.stringify({ pid })], { env: env(), timeout: 10_000 });
    return (JSON.parse(stdout).windows ?? []).map((w) => ({ window_id: w.window_id, title: w.title }));
  } catch {
    return [];
  }
}

async function cdp(path, method = "GET") {
  const r = await fetch(`http://127.0.0.1:${config.chromeDebugPort}${path}`, { method });
  if (!r.ok) throw new Error(`browser: ${r.status} ${await r.text()}`);
  return r.json();
}

/** Run one CDP command on the browser target. */
async function browserCommand(method, params) {
  const { webSocketDebuggerUrl } = await cdp("/json/version");
  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(webSocketDebuggerUrl);
    const timer = setTimeout(() => { ws.close(); reject(new Error("browser: timed out")); }, 15_000);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method, params }));
    ws.onerror = () => { clearTimeout(timer); reject(new Error("browser: CDP connection failed")); };
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id !== 1) return;
      clearTimeout(timer); ws.close();
      m.error ? reject(new Error(`browser: ${m.error.message}`)) : resolve(m.result);
    };
  });
}

async function waitFor(fn, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  return null;
}

export const apps = {
  startAutostart() {
    for (const app of loadCatalog().values()) if (app.autostart) start(app);
  },

  async status() {
    const out = [];
    for (const app of loadCatalog().values()) {
      const r = running.get(app.name);
      const pid = r?.proc.pid;
      out.push({ name: app.name, description: app.description, running: !!r, pid, windows: pid ? await windowsOf(pid) : [] });
    }
    return out;
  },

  async open(name, url) {
    const app = loadCatalog().get(name);
    if (!app) throw new Error(`no app named ${name}; paddock_status lists them`);
    let r = running.get(name);
    if (name === "browser") {
      if (!r) { start(app); r = running.get(name); }
      await waitFor(() => cdp("/json/version"));
      let tab;
      if (url) tab = await cdp(`/json/new?${encodeURIComponent(url)}`, "PUT");
      const windows = await waitFor(async () => { const w = await windowsOf(r.proc.pid); return w.length ? w : null; });
      return { app: name, pid: r.proc.pid, windows: windows ?? [], opened: tab ? { id: tab.id, title: tab.title, url: tab.url } : undefined, next: "browser_prepare with strategy {\"kind\":\"existing_profile\"}, then get_browser_state; your new tab is in its tab list" };
    }
    if (!r || !app.keepAlive) { start(app, url ? [url] : []); r = running.get(name); }
    const windows = await waitFor(async () => { const w = await windowsOf(r.proc.pid); return w.length ? w : null; });
    return { app: name, pid: r.proc.pid, windows: windows ?? [] };
  },

  /** Put cookies into the shared browser's profile (login sync). */
  async setBrowserCookies(cookies) {
    await waitFor(() => cdp("/json/version"));
    await browserCommand("Storage.setCookies", { cookies });
    return { imported: cookies.length };
  },

  async listBrowserCookieDomains() {
    const { cookies } = await browserCommand("Storage.getCookies", {});
    return [...new Set(cookies.map((c) => c.domain.replace(/^\./, "")))].sort();
  },

  stopAll() {
    stopping = true;
    for (const { proc } of running.values()) proc.kill("SIGTERM");
  },
};

// The agents' door into the space: MCP over streamable HTTP. Each agent
// session gets its own `cua-driver mcp` process attached to the space's one
// cua-driver daemon, so agents keep using cua-driver's tools unchanged.
// paddockd sits in the middle of that pipe to:
//   - add a few paddock_* tools (status, leases, notes, activity, apps),
//   - refuse input while a person has paused agents,
//   - lease the window or tab an agent acts on, so two agents never drive
//     the same one at once,
//   - write every tool call to the activity log (with typed text redacted).
import { randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { config } from "./config.js";
import * as state from "./state.js";
import { apps } from "./apps.js";

const IMPLICIT_LEASE_TTL_S = 120;
// An agent that sends nothing for this long is treated as gone: its session
// closes and its leases are released.
const IDLE_SESSION_MS = 15 * 60 * 1000;

// cua-driver tools that change something. Everything else (reads,
// screenshots, guides, session bookkeeping) passes through untouched.
const MUTATING = new Set([
  "click", "double_click", "right_click", "drag", "scroll", "move_cursor",
  "type_text", "press_key", "hotkey", "set_value", "invoke_menu",
  "set_window_frame", "bring_to_front", "kill_app", "launch_app",
  "clipboard_write", "run_steps", "run_script", "replay_trajectory",
  "browser_click", "browser_type", "browser_navigate", "browser_select",
  "browser_pointer", "browser_dialog", "browser_set_input_files",
  "browser_download", "browser_prepare", "page",
]);

const REDACT_KEYS = new Set(["text", "value", "script", "keys", "content", "password", "cookies", "files"]);

function redact(v, depth = 0) {
  if (depth > 4) return "…";
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => redact(x, depth + 1));
  if (v && typeof v === "object") {
    const o = {};
    for (const [k, x] of Object.entries(v)) {
      if (REDACT_KEYS.has(k) && (typeof x === "string" || Array.isArray(x))) o[k] = `<${x.length} ${typeof x === "string" ? "chars" : "items"}>`;
      else if (k === "url" && typeof x === "string") o[k] = safeUrl(x);
      else o[k] = redact(x, depth + 1);
    }
    return o;
  }
  return v;
}

function safeUrl(u) {
  try { const x = new URL(u); return x.origin + x.pathname; } catch { return u.slice(0, 200); }
}

// ---- Tabs ------------------------------------------------------------------
// cua-driver's tab ids are scoped to the agent's session: two agents get
// different ids for the same tab, and none of them is the CDP id. To lease a
// real tab, paddockd remembers each session's tabs (from cua-driver's own
// responses) and matches them to Chromium's tab list by URL, then title.

function rememberTabs(tabMap, result) {
  const sc = result?.structuredContent ?? (() => {
    const t = result?.content?.find((c) => c.type === "text")?.text;
    try { return t ? JSON.parse(t) : null; } catch { return null; }
  })();
  if (!sc || typeof sc !== "object") return;
  if (Array.isArray(sc.tabs)) for (const t of sc.tabs) if (t?.tab_id) tabMap.set(t.tab_id, { url: t.url, title: t.title });
  if (sc.tab_id && (sc.url || sc.final_url)) tabMap.set(sc.tab_id, { ...tabMap.get(sc.tab_id), url: sc.final_url ?? sc.url });
}

async function chromeTabs() {
  try {
    const r = await fetch(`http://127.0.0.1:${config.chromeDebugPort}/json/list`);
    return (await r.json()).filter((t) => t.type === "page");
  } catch { return []; }
}

/** The real tab behind a session's tab id: "tab:<cdp id>", or null when it cannot be told apart. */
async function physicalTab(tabMap, tabId) {
  const known = tabMap.get(tabId);
  if (!known?.url) return null;
  let hits = (await chromeTabs()).filter((t) => t.url === known.url);
  if (hits.length > 1 && known.title) hits = hits.filter((t) => t.title === known.title);
  return hits.length === 1 ? { resource: `tab:${hits[0].id}`, url: hits[0].url } : null;
}

/**
 * The windows, tabs or apps a cua-driver call acts on, as lease resources.
 * `refresh(target_id, tab_id)` re-reads one tab through the agent's own
 * session when its address is stale. A browser tab that still cannot be told
 * apart is returned in `unresolved`, and the call is refused: failing open
 * would let one agent drive another's tab.
 */
async function resourcesOf(tool, args, tabMap, refresh) {
  const out = new Map(); // resource -> note
  const unresolved = [];
  const visit = async (a, t) => {
    if (!a || typeof a !== "object") return;
    // The browser is shared: attaching to it or acting on a page only ever
    // claims that page's tab, never the whole browser window.
    if (String(t).startsWith("browser_") || t === "page") {
      if (!a.tab_id) return;
      let p = await physicalTab(tabMap, a.tab_id);
      if (!p && a.target_id) { await refresh(a.target_id, a.tab_id); p = await physicalTab(tabMap, a.tab_id); }
      if (p) out.set(p.resource, safeUrl(p.url));
      else unresolved.push(a.tab_id);
      return;
    }
    if (a.window_id != null) out.set(`window:${a.window_id}`, undefined);
    else if (a.target?.kind === "desktop") out.set("desktop", undefined);
    else if (a.pid != null) out.set(`pid:${a.pid}`, undefined);
  };
  await visit(args, tool);
  if (tool === "run_steps" && Array.isArray(args.steps)) for (const s of args.steps) await visit(s?.args, s?.tool);
  return { resources: out, unresolved };
}

// cua-driver tools that take a `session` label, learned from tools/list.
// paddockd fills the label with the agent's name when the agent leaves it
// out: browser actions require one, and it gives each agent its own cursor.
const sessionTools = new Set();
// Session labels are global on the cua-driver daemon, so each MCP session
// gets its own: the agent's name plus a short id.
function sessionLabel(agent, sessionId) {
  const base = agent.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "agent";
  return `${base}-${sessionId.slice(0, 4)}`;
}
function withSession(tool, args, label) {
  const takes = sessionTools.size ? sessionTools.has(tool) : String(tool).startsWith("browser_") || tool === "get_browser_state";
  if (!takes || args.session) return args;
  return { ...args, session: label };
}

// ---- paddock_* tools -------------------------------------------------------

const PADDOCK_TOOLS = [
  {
    name: "paddock_status",
    description: "This paddock space: its name, the agents connected to it, current leases, whether a person has paused agents, and the apps running (with the browser's pid and window_id for get_browser_state). Call this first when you join a space.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "paddock_lease",
    description: "Hold a resource so other agents cannot drive it: 'window:<window_id>', 'tab:<tab_id>', 'desktop', or any name agents agree on such as 'app:slack'. Acting on a window or tab already leases it for 2 minutes automatically; use this for longer holds or for a named resource. Renew by calling again.",
    inputSchema: { type: "object", properties: { resource: { type: "string" }, ttl_s: { type: "number", description: "Seconds, default 300" }, note: { type: "string", description: "What you are doing, shown to people and other agents" } }, required: ["resource"] },
  },
  {
    name: "paddock_release",
    description: "Release a resource you hold so other agents can drive it.",
    inputSchema: { type: "object", properties: { resource: { type: "string" } }, required: ["resource"] },
  },
  {
    name: "paddock_note",
    description: "Write a note to the space's activity log, for the people watching and the other agents (for example: 'logged in to staging as test-user-2', 'done with the checkout tab').",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  },
  {
    name: "paddock_activity",
    description: "Read the space's recent activity: which agent called which tool on which window or tab, notes, leases, pauses.",
    inputSchema: { type: "object", properties: { limit: { type: "number", description: "Default 50" } } },
  },
  {
    name: "paddock_open",
    description: "Open an app in the space, or a URL in the space's shared browser. app is one of the names paddock_status lists (for example 'browser', 'editor', 'terminal'). Returns the pid and window_id to use with cua-driver tools.",
    inputSchema: { type: "object", properties: { app: { type: "string" }, url: { type: "string" } }, required: ["app"] },
  },
];

const PADDOCK_INSTRUCTIONS = `
You are connected to a paddock space: a shared desktop that other agents and people use at the same time. The cua-driver tools act on it.
- Call paddock_status first. It lists the apps, the shared browser's pid and window_id, other agents and leases.
- The shared browser is already signed in where the space has logins. Attach with browser_prepare using strategy {"kind":"existing_profile"} and its pid/window_id, then get_browser_state. Work in your own tab: open one rather than taking over a tab another agent holds.
- Acting on a window or tab leases it to you for 2 minutes; a call on something another agent holds is refused with who holds it. Release with paddock_release when done.
- If a person pauses agents, input calls are refused until they resume; reads still work. Wait, do not retry in a loop.
- Leave short paddock_note entries for milestones so people and other agents can follow.`;

function text(t, isError = false) {
  return { content: [{ type: "text", text: typeof t === "string" ? t : JSON.stringify(t, null, 2) }], ...(isError ? { isError: true } : {}) };
}

async function callPaddockTool(name, args, agent) {
  switch (name) {
    case "paddock_status":
      return text({ space: config.space, agents: state.agentsList().map(({ agent, client, connected, lastCall }) => ({ agent, client, connected, lastCall })), leases: state.listLeases(), paused: state.paused(), apps: await apps.status() });
    case "paddock_lease": {
      const r = state.acquire(String(args.resource), agent, { ttl: Number(args.ttl_s) || undefined, note: args.note });
      return text(r, !r.ok);
    }
    case "paddock_release": {
      const r = state.release(String(args.resource), agent);
      return text(r, !r.ok);
    }
    case "paddock_note":
      state.log({ kind: "note", agent, text: String(args.text ?? "").slice(0, 2000) });
      return text("noted");
    case "paddock_activity":
      return text(state.recentActivity(Math.min(Number(args.limit) || 50, 500)));
    case "paddock_open": {
      const r = await apps.open(String(args.app), args.url ? String(args.url) : undefined);
      state.log({ kind: "app.open", agent, app: args.app, url: args.url ? safeUrl(String(args.url)) : undefined });
      // A tab you open is yours from the start.
      if (r.opened?.id) state.acquire(`tab:${r.opened.id}`, agent, { ttl: IMPLICIT_LEASE_TTL_S, note: safeUrl(r.opened.url ?? String(args.url)) });
      const { id, ...opened } = r.opened ?? {};
      return text({ ...r, opened: r.opened ? opened : undefined });
    }
    default:
      return text(`unknown paddock tool ${name}`, true);
  }
}

// ---- Sessions --------------------------------------------------------------

/** @type {Map<string, StreamableHTTPServerTransport>} */
const sessions = new Map();

function agentName(req, initParams, sessionId, who) {
  if (who?.role === "agent") return who.name; // an agent key decides the name
  const fromHeader = req.headers["x-paddock-agent"];
  if (fromHeader) return String(fromHeader).slice(0, 64);
  const client = initParams?.clientInfo?.name ?? "agent";
  return `${client}-${sessionId.slice(0, 4)}`;
}

async function openSession(req, initParams, who) {
  const sessionId = randomUUID();
  const agent = agentName(req, initParams, sessionId, who);
  const client = initParams?.clientInfo ? `${initParams.clientInfo.name} ${initParams.clientInfo.version ?? ""}`.trim() : undefined;

  const upstream = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => sessionId,
    enableJsonResponse: false,
  });
  const driver = new StdioClientTransport({
    command: "cua-driver",
    args: ["mcp", "--socket", config.cuaSocket],
    env: { ...process.env, ...config.sessionEnv },
    stderr: "ignore",
  });

  const pending = new Map(); // request id -> {tool, args, started}
  const tabMap = new Map(); // this session's tab id -> {url, title}
  const label = sessionLabel(agent, sessionId);

  // paddockd's own requests on the agent's cua-driver session (never forwarded).
  const internal = new Map();
  let internalSeq = 0;
  const ask = (name, args) => new Promise((resolve) => {
    const id = `paddock-${++internalSeq}`;
    const timer = setTimeout(() => { internal.delete(id); resolve(null); }, 10_000);
    internal.set(id, (msg) => { clearTimeout(timer); resolve(msg.result ?? null); });
    driver.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: { ...args, session: label } } }).catch(() => resolve(null));
  });
  const refresh = async (target_id, tab_id) => {
    const r = await ask("get_browser_state", { target_id, tab_id });
    if (r) rememberTabs(tabMap, r);
  };
  const listIds = new Set();
  const initIds = new Set();

  const replyTo = (id, result) => upstream.send({ jsonrpc: "2.0", id, result });

  let idle;
  const touch = () => { clearTimeout(idle); idle = setTimeout(() => { state.log({ kind: "agent.idle", agent }); upstream.close().catch(() => {}); close(); }, IDLE_SESSION_MS); idle.unref(); };
  touch();

  upstream.onmessage = async (msg) => {
    touch();
    try {
      if (msg.method === "initialize") initIds.add(msg.id);
      if (msg.method === "tools/list") listIds.add(msg.id);
      if (msg.method === "tools/call") {
        const name = msg.params?.name;
        const args = msg.params?.arguments ?? {};
        const info = state.agents.get(sessionId);
        if (info) info.lastCall = new Date().toISOString();

        if (name?.startsWith("paddock_")) {
          return replyTo(msg.id, await callPaddockTool(name, args, agent));
        }
        if (MUTATING.has(name)) {
          const p = state.paused();
          if (p) {
            state.log({ kind: "call.refused", agent, tool: name, reason: "paused" });
            return replyTo(msg.id, text(`Refused: ${p.by} paused agents in this space${p.reason ? ` (${p.reason})` : ""}. Reads still work; wait for them to resume, do not retry in a loop.`, true));
          }
          const { resources, unresolved } = await resourcesOf(name, args, tabMap, refresh);
          if (unresolved.length) {
            state.log({ kind: "call.refused", agent, tool: name, reason: "tab not identified" });
            return replyTo(msg.id, text("Refused: paddock could not tell which browser tab this is, so it cannot check that no other agent holds it (the tab may have closed, or another tab has the same address and title). Call get_browser_state again and retry with a current tab_id.", true));
          }
          for (const [r, note] of resources) {
            const got = state.acquire(r, agent, { ttl: IMPLICIT_LEASE_TTL_S, note });
            if (!got.ok) {
              state.log({ kind: "call.refused", agent, tool: name, resource: r, holder: got.holder });
              return replyTo(msg.id, text(`Refused: ${r} is leased by ${got.holder} for another ${got.expiresIn}s${got.note ? ` (${got.note})` : ""}. Use another window or tab, or wait and check paddock_status.`, true));
            }
          }
        }
        const sent = withSession(name, args, label);
        if (sent !== args) msg = { ...msg, params: { ...msg.params, arguments: sent } };
        if (name === "run_steps" && Array.isArray(sent.steps)) {
          const steps = sent.steps.map((s) => (s?.tool && s.args ? { ...s, args: withSession(s.tool, s.args, label) } : s));
          msg = { ...msg, params: { ...msg.params, arguments: { ...msg.params.arguments, steps } } };
        }
        pending.set(msg.id, { tool: name, args, started: Date.now() });
      }
      await driver.send(msg);
    } catch (err) {
      if (msg.id !== undefined) upstream.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: `paddock: ${err.message}` } });
    }
  };

  driver.onmessage = async (msg) => {
    if (typeof msg.id === "string" && internal.has(msg.id)) {
      const done = internal.get(msg.id);
      internal.delete(msg.id);
      return done(msg);
    }
    if (msg.id !== undefined && initIds.has(msg.id) && msg.result) {
      initIds.delete(msg.id);
      msg.result.instructions = `${msg.result.instructions ?? ""}\n${PADDOCK_INSTRUCTIONS}`.trim();
      msg.result.serverInfo = { name: `paddock:${config.space}`, version: msg.result.serverInfo?.version ?? "0" };
    }
    if (msg.id !== undefined && listIds.has(msg.id) && msg.result?.tools) {
      listIds.delete(msg.id);
      for (const t of msg.result.tools) if (t.inputSchema?.properties?.session) sessionTools.add(t.name);
      msg.result.tools = [...PADDOCK_TOOLS, ...msg.result.tools];
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.result) rememberTabs(tabMap, msg.result);
      const isError = !!(msg.error || msg.result?.isError || msg.result?.structuredContent?.status === "refused");
      if (MUTATING.has(p.tool) || isError) {
        state.log({ kind: "call", agent, tool: p.tool, args: redact(p.args), ok: !isError, ms: Date.now() - p.started });
      }
    }
    try { await upstream.send(msg); } catch {}
  };

  const close = () => {
    clearTimeout(idle);
    if (!sessions.has(sessionId)) return;
    sessions.delete(sessionId);
    state.agents.delete(sessionId);
    state.releaseAll(agent);
    state.log({ kind: "agent.left", agent });
    driver.close().catch(() => {});
  };
  upstream.onclose = close;
  driver.onclose = () => { upstream.close().catch(() => {}); close(); };
  driver.onerror = (err) => state.log({ kind: "error", agent, error: `cua-driver: ${err.message}` });

  await driver.start();
  sessions.set(sessionId, upstream);
  upstream.paddockKeyId = who?.keyId;
  state.agents.set(sessionId, { id: sessionId, agent, client, connected: new Date().toISOString() });
  state.log({ kind: "agent.joined", agent, client });
  return upstream;
}

async function readJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const s = Buffer.concat(chunks).toString("utf8");
  return s ? JSON.parse(s) : undefined;
}

export async function handleMcp(req, res, who) {
  const sid = req.headers["mcp-session-id"];
  let body;
  if (req.method === "POST") {
    try { body = await readJson(req); } catch {
      res.writeHead(400, { "content-type": "application/json" });
      return res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "parse error" }, id: null }));
    }
  }
  let transport = sid ? sessions.get(String(sid)) : undefined;
  if (!transport) {
    const init = [].concat(body ?? []).find((m) => m?.method === "initialize");
    if (req.method !== "POST" || !init) {
      res.writeHead(sid ? 404 : 400, { "content-type": "application/json" });
      return res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: sid ? "unknown session; initialize again" : "initialize first" }, id: null }));
    }
    transport = await openSession(req, init.params, who);
  }
  await transport.handleRequest(req, res, body);
}

/** End every live session that uses a revoked agent key. */
export function closeSessionsForKey(keyId) {
  for (const t of sessions.values()) if (t.paddockKeyId && t.paddockKeyId === keyId) t.close().catch(() => {});
}

export function closeAllSessions() {
  for (const t of sessions.values()) t.close().catch(() => {});
}

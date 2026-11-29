// paddockd: the one port a space exposes.
//   /mcp          agents (MCP over streamable HTTP, bridged to cua-driver)
//   /_paddock/    the people's page: live desktop, agents, leases, activity, pause
//   /_paddock/api the same state as JSON, for the paddock CLI and other clients
//   everything else is screen-relay (viewer, /stream, /control, /input …)
// Every request needs the space token: "Authorization: Bearer <token>", or the
// cookie that /_paddock/login?token=… sets for a browser.
import http from "node:http";
import net from "node:net";
import { timingSafeEqual } from "node:crypto";
import { config } from "./config.js";
import * as state from "./state.js";
import { apps } from "./apps.js";
import { handleMcp, closeAllSessions, closeSessionsForKey } from "./mcp.js";
import { pageHtml } from "./page.js";
import * as pair from "./pair.js";
import * as identity from "./identity.js";
import { runCheck } from "./check.js";

const COOKIE = "paddock_token";

function tokenOk(candidate) {
  if (!candidate) return false;
  const a = Buffer.from(String(candidate));
  const b = Buffer.from(config.token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function cookieToken(req) {
  const m = (req.headers.cookie ?? "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  return m ? decodeURIComponent(m[1]) : null;
}

function bearer(req) {
  const auth = req.headers.authorization ?? "";
  return auth.startsWith("Bearer ") ? auth.slice(7).trim() : null;
}

/** Who is calling: a person with the space token ("owner"), an agent with its own key, or nobody. */
function identify(req) {
  const t = bearer(req);
  if (tokenOk(t) || tokenOk(cookieToken(req))) return { role: "owner" };
  const k = pair.agentForKey(t);
  return k ? { role: "agent", name: k.name, keyId: k.id } : null;
}

// What an agent key may do: the agent tools, and reading and writing the
// shared log and leases. Everything else needs the space token.
function agentAllowed(req, path) {
  if (path === "/mcp") return true;
  if (req.method === "GET" && ["/_paddock/api/status", "/_paddock/api/activity"].includes(path)) return true;
  if (req.method === "POST" && ["/_paddock/api/note", "/_paddock/api/leases", "/_paddock/api/open"].includes(path)) return true;
  if (req.method === "DELETE" && path === "/_paddock/api/leases") return true;
  return false;
}

function json(res, code, body) {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const s = Buffer.concat(chunks).toString("utf8");
  return s ? JSON.parse(s) : {};
}

// ---- screen-relay proxy ------------------------------------------------------
// screen-relay listens on loopback with no token and accepts loopback origins,
// so paddockd presents every request as coming from the space itself, after
// checking the paddock token. The paddock token never reaches screen-relay.

function relayHeaders(req) {
  const h = { ...req.headers };
  delete h.authorization;
  delete h.cookie;
  h.host = `${config.relay.host}:${config.relay.port}`;
  if (h.origin) h.origin = `http://${config.relay.host}:${config.relay.port}`;
  return h;
}

function proxyHttp(req, res) {
  const up = http.request({ host: config.relay.host, port: config.relay.port, method: req.method, path: req.url, headers: relayHeaders(req) }, (r) => {
    // screen-relay's viewer forbids framing; paddock's own page (same origin)
    // frames it beside the agents panel, and nothing else may.
    const h = { ...r.headers };
    if (h["x-frame-options"]) h["x-frame-options"] = "SAMEORIGIN";
    if (h["content-security-policy"]) h["content-security-policy"] = String(h["content-security-policy"]).replace(/frame-ancestors\s+'none'/, "frame-ancestors 'self'");
    res.writeHead(r.statusCode ?? 502, h);
    r.pipe(res);
  });
  up.on("error", () => { if (!res.headersSent) json(res, 502, { error: "the desktop stream is not up yet" }); else res.end(); });
  req.pipe(up);
}

function proxyUpgrade(req, socket, head) {
  const up = net.connect(config.relay.port, config.relay.host, () => {
    const h = relayHeaders(req);
    let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
    for (const [k, v] of Object.entries(h)) for (const x of [].concat(v)) raw += `${k}: ${x}\r\n`;
    up.write(raw + "\r\n");
    if (head?.length) up.write(head);
    up.pipe(socket).pipe(up);
  });
  const end = () => { socket.destroy(); up.destroy(); };
  up.on("error", end);
  socket.on("error", end);
}

// ---- API -----------------------------------------------------------------------

async function api(req, res, url, who) {
  const p = url.pathname.replace(/^\/_paddock\/api/, "");
  const by = who.role === "agent" ? who.name : String(req.headers["x-paddock-agent"] ?? "person");
  if (req.method === "GET" && p === "/status") {
    return json(res, 200, { space: config.space, agents: state.agentsList(), leases: state.listLeases(), paused: state.paused(), apps: await apps.status() });
  }
  if (req.method === "GET" && p === "/activity") return json(res, 200, state.recentActivity(Number(url.searchParams.get("limit")) || 200));
  if (req.method === "GET" && p === "/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    const send = (type) => (data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    const handlers = { activity: send("activity"), leases: send("leases"), pause: send("pause"), pair: send("pair") };
    for (const [k, f] of Object.entries(handlers)) state.events.on(k, f);
    const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
    req.on("close", () => { clearInterval(ping); for (const [k, f] of Object.entries(handlers)) state.events.off(k, f); });
    return;
  }
  if (req.method === "POST" && p === "/pause") {
    const b = await readJson(req);
    return json(res, 200, { paused: state.setPaused(b.by ?? by, b.reason) });
  }
  if (req.method === "POST" && p === "/resume") return json(res, 200, { paused: state.setPaused(null) });
  if (req.method === "POST" && p === "/leases") {
    const b = await readJson(req);
    const r = state.acquire(String(b.resource), String(b.agent ?? by), { ttl: Number(b.ttl_s) || undefined, note: b.note });
    return json(res, r.ok ? 200 : 409, r);
  }
  if (req.method === "DELETE" && p === "/leases") {
    const r = state.release(String(url.searchParams.get("resource")), String(url.searchParams.get("agent") ?? by), { force: url.searchParams.get("force") === "1" });
    return json(res, r.ok ? 200 : 409, r);
  }
  if (req.method === "POST" && p === "/note") {
    const b = await readJson(req);
    return json(res, 200, state.log({ kind: "note", agent: b.agent ?? by, text: String(b.text ?? "").slice(0, 2000) }));
  }
  if (req.method === "POST" && p === "/open") {
    const b = await readJson(req);
    return json(res, 200, await apps.open(String(b.app), b.url));
  }
  if (req.method === "POST" && p === "/cookies") {
    const b = await readJson(req);
    if (!Array.isArray(b.cookies)) return json(res, 400, { error: "cookies must be an array of CDP Network.CookieParam" });
    const r = await apps.setBrowserCookies(b.cookies);
    const siteOf = (c) => { if (c.domain) return String(c.domain).replace(/^\./, ""); try { return new URL(c.url).hostname; } catch { return "?"; } };
    const sites = [...new Set(b.cookies.map(siteOf))].sort();
    state.log({ kind: "logins.imported", agent: by, sites, count: b.cookies.length });
    return json(res, 200, { ...r, sites });
  }
  if (req.method === "GET" && p === "/cookies/domains") return json(res, 200, { domains: await apps.listBrowserCookieDomains() });
  // How the space looks from outside: timezone, languages, egress, GPU.
  if (req.method === "GET" && p === "/identity") return json(res, 200, identity.describe());
  if (req.method === "POST" && p === "/identity") {
    const b = await readJson(req);
    try { await identity.update(b); } catch (e) { return json(res, 400, { error: e.message }); }
    const r = await apps.restartBrowser();
    const d = identity.describe();
    state.log({ kind: "identity.changed", agent: by, tz: d.tz, lang: d.lang, egress: d.egress.kind });
    return json(res, 200, { ...d, browser: r ?? { reopened: 0 } });
  }
  if (req.method === "POST" && p === "/check") {
    const b = await readJson(req).catch(() => ({}));
    return json(res, 200, await runCheck({ sites: b.sites }));
  }
  // Joining: pending requests, approvals, pairing codes and agent keys.
  if (req.method === "GET" && p === "/pair") return json(res, 200, { pending: pair.publicPending() });
  let m;
  if (req.method === "POST" && (m = p.match(/^\/pair\/([^/]+)\/(approve|deny)$/))) {
    const r = pair.decide(decodeURIComponent(m[1]), m[2] === "approve", by);
    return json(res, r.ok ? 200 : 404, r);
  }
  if (req.method === "POST" && p === "/codes") {
    const b = await readJson(req);
    return json(res, 200, pair.createCode({ agent: b.agent, by }));
  }
  if (req.method === "GET" && p === "/agents") return json(res, 200, { keys: pair.listKeys() });
  if (req.method === "DELETE" && (m = p.match(/^\/agents\/([^/]+)$/))) {
    const r = pair.revoke(decodeURIComponent(m[1]), by);
    if (r.ok) closeSessionsForKey(r.id ?? decodeURIComponent(m[1]), r.revoked);
    return json(res, r.ok ? 200 : 404, r);
  }
  return json(res, 404, { error: "not found" });
}

// ---- Server ----------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://space");
  try {
    if (url.pathname === "/_paddock/healthz") return json(res, 200, { ok: true, space: config.space, paddock: 1, pairing: true });
    // Asking to join needs no token, but always a pairing code: either one the agent shows and a
    // person approves, or one a person made and gave the agent.
    if (url.pathname === "/_paddock/pair" && req.method === "POST") {
      const b = await readJson(req).catch(() => ({}));
      const r = pair.request(b, req.socket.remoteAddress?.replace(/^::ffff:/, ""));
      return json(res, r.error ? r.status : 200, r);
    }
    let pm;
    if (req.method === "GET" && (pm = url.pathname.match(/^\/_paddock\/pair\/([^/]+)$/))) {
      return json(res, 200, pair.poll(pm[1], url.searchParams.get("secret")));
    }
    if (url.pathname === "/_paddock/login") {
      if (!tokenOk(url.searchParams.get("token"))) return json(res, 401, { error: "wrong token" });
      res.writeHead(302, { "set-cookie": `${COOKIE}=${encodeURIComponent(config.token)}; HttpOnly; SameSite=Strict; Path=/`, location: "/_paddock/" });
      return res.end();
    }
    const who = identify(req);
    if (!who) {
      res.writeHead(401, { "content-type": "text/plain", "www-authenticate": "Bearer" });
      return res.end("paddock: this space needs a token or an agent key. Agents: `paddock join`. People: `paddock open <space>`.\n");
    }
    if (who.role === "agent" && !agentAllowed(req, url.pathname)) {
      return json(res, 403, { error: "agent keys can use the agent tools only; this needs the space token" });
    }
    if (url.pathname === "/mcp") return await handleMcp(req, res, who);
    if (url.pathname === "/_paddock" || url.pathname === "/_paddock/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(pageHtml(config.space));
    }
    if (url.pathname.startsWith("/_paddock/api/")) return await api(req, res, url, who);
    return proxyHttp(req, res);
  } catch (err) {
    state.log({ kind: "error", error: err.message, path: url.pathname });
    if (!res.headersSent) json(res, 500, { error: err.message });
    else res.end();
  }
});

server.on("upgrade", (req, socket, head) => {
  if (identify(req)?.role !== "owner") {
    socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    return;
  }
  proxyUpgrade(req, socket, head);
});

server.listen(config.port, "0.0.0.0", () => {
  console.log(`paddockd: space ${config.space} on :${config.port}`);
  state.log({ kind: "space.started", space: config.space });
  identity.applyEgress().catch((e) => state.log({ kind: "error", error: `egress: ${e.message}` })).finally(() => apps.startAutostart());
});

function shutdown() {
  closeAllSessions();
  apps.stopAll();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

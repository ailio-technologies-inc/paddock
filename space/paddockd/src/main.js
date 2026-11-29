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
import { handleMcp, closeAllSessions } from "./mcp.js";
import { pageHtml } from "./page.js";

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

function authorized(req) {
  const auth = req.headers.authorization ?? "";
  if (auth.startsWith("Bearer ") && tokenOk(auth.slice(7).trim())) return true;
  return tokenOk(cookieToken(req));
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
    res.writeHead(r.statusCode ?? 502, r.headers);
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

async function api(req, res, url) {
  const p = url.pathname.replace(/^\/_paddock\/api/, "");
  const by = String(req.headers["x-paddock-agent"] ?? "person");
  if (req.method === "GET" && p === "/status") {
    return json(res, 200, { space: config.space, agents: state.agentsList(), leases: state.listLeases(), paused: state.paused(), apps: await apps.status() });
  }
  if (req.method === "GET" && p === "/activity") return json(res, 200, state.recentActivity(Number(url.searchParams.get("limit")) || 200));
  if (req.method === "GET" && p === "/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    const send = (type) => (data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    const handlers = { activity: send("activity"), leases: send("leases"), pause: send("pause") };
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
  return json(res, 404, { error: "not found" });
}

// ---- Server ----------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://space");
  try {
    if (url.pathname === "/_paddock/healthz") return json(res, 200, { ok: true, space: config.space });
    if (url.pathname === "/_paddock/login") {
      if (!tokenOk(url.searchParams.get("token"))) return json(res, 401, { error: "wrong token" });
      res.writeHead(302, { "set-cookie": `${COOKIE}=${encodeURIComponent(config.token)}; HttpOnly; SameSite=Strict; Path=/`, location: "/_paddock/" });
      return res.end();
    }
    if (!authorized(req)) {
      res.writeHead(401, { "content-type": "text/plain", "www-authenticate": "Bearer" });
      return res.end("paddock: this space needs its token. Open it with `paddock open <space>`.\n");
    }
    if (url.pathname === "/mcp") return await handleMcp(req, res);
    if (url.pathname === "/_paddock" || url.pathname === "/_paddock/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(pageHtml(config.space));
    }
    if (url.pathname.startsWith("/_paddock/api/")) return await api(req, res, url);
    return proxyHttp(req, res);
  } catch (err) {
    state.log({ kind: "error", error: err.message, path: url.pathname });
    if (!res.headersSent) json(res, 500, { error: err.message });
    else res.end();
  }
});

server.on("upgrade", (req, socket, head) => {
  if (!authorized(req)) {
    socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    return;
  }
  proxyUpgrade(req, socket, head);
});

server.listen(config.port, "0.0.0.0", () => {
  console.log(`paddockd: space ${config.space} on :${config.port}`);
  state.log({ kind: "space.started", space: config.space });
  apps.startAutostart();
});

function shutdown() {
  closeAllSessions();
  apps.stopAll();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

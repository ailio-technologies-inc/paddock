// Joining a space without handing out its master token.
//
// - An agent asks to join (POST /_paddock/pair, no token). It gets a request
//   id, a secret to poll with, and a 6-digit code. A person compares the code
//   and approves it (space page, Herdr pane, `paddock approve`). The agent's
//   next poll returns its own agent key, once.
// - An invite (made by a person) approves a request at once: for agents that
//   are spawned by script, e.g. a main agent starting one on another machine.
// - Agent keys can use the agent tools (/mcp, status, notes, leases) but not
//   the live view, raw input, pause, logins, invites or approvals. They are
//   stored hashed and can be revoked.
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";
import * as state from "./state.js";

const REQUEST_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING = 20;
const agentsFile = join(config.state, "agent-keys.json");
const invitesFile = join(config.state, "invites.json");

const sha = (s) => createHash("sha256").update(s).digest("hex");
const eq = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
const load = (f) => { try { return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : []; } catch { return []; } };
const save = (f, v) => writeFileSync(f, JSON.stringify(v, null, 2), { mode: 0o600 });
const clean = (s, n = 64) => String(s ?? "").replace(/[^\w .@:+-]/g, "").slice(0, n).trim();

/** @type {{id,name,machine,client,keyHash,created,lastSeen?}[]} */
let keys = load(agentsFile);
/** @type {{hash,uses,expires,agent?,created,by}[]} */
let invites = load(invitesFile);
/** @type {Map<string,{id,secretHash,code,agent,machine,client,created,status,key?}>} */
const requests = new Map();

function sweep() {
  const now = Date.now();
  for (const [id, r] of requests) if (now - r.created > REQUEST_TTL_MS) requests.delete(id);
  const before = invites.length;
  invites = invites.filter((i) => i.expires > now && i.uses > 0);
  if (invites.length !== before) save(invitesFile, invites);
}
setInterval(sweep, 30_000).unref();

function issueKey(agent, machine, client) {
  const key = `pdk_${randomBytes(24).toString("hex")}`;
  const id = randomBytes(4).toString("hex");
  keys.push({ id, name: agent, machine, client, keyHash: sha(key), created: new Date().toISOString() });
  save(agentsFile, keys);
  state.log({ kind: "agent.key.issued", agent, machine, id });
  return { key, id };
}

/** The agent behind an agent key, or null. */
export function agentForKey(token) {
  if (!token?.startsWith("pdk_")) return null;
  const h = sha(token);
  const k = keys.find((x) => eq(x.keyHash, h));
  if (k) k.lastSeen = new Date().toISOString();
  return k ?? null;
}

export function publicPending() {
  sweep();
  return [...requests.values()].filter((r) => r.status === "pending")
    .map(({ id, code, agent, machine, client, created }) => ({ id, code, agent, machine, client, created: new Date(created).toISOString() }));
}

export function listKeys() {
  return keys.map(({ keyHash, ...k }) => k);
}

// ---- requests from agents (no token) ----------------------------------------------

export function request({ agent, machine, client, invite }) {
  sweep();
  const name = clean(agent) || "agent";
  const req = { id: randomBytes(8).toString("hex"), code: String(randomInt(0, 1_000_000)).padStart(6, "0"), agent: name, machine: clean(machine), client: clean(client, 80), created: Date.now(), status: "pending" };
  const secret = randomBytes(24).toString("hex");
  req.secretHash = sha(secret);

  if (invite) {
    const h = sha(String(invite));
    const inv = invites.find((i) => eq(i.hash, h) && i.expires > Date.now() && i.uses > 0);
    if (!inv) return { error: "invite is not valid (wrong, used up or expired)", status: 403 };
    inv.uses -= 1;
    save(invitesFile, invites);
    const { key, id } = issueKey(inv.agent ?? name, req.machine, req.client);
    state.log({ kind: "pair.invited", agent: inv.agent ?? name, machine: req.machine, by: inv.by });
    return { status: "approved", key, agent: inv.agent ?? name, keyId: id, space: config.space };
  }

  if (publicPending().length >= MAX_PENDING) return { error: "too many pending requests; try again later", status: 429 };
  requests.set(req.id, req);
  state.log({ kind: "pair.requested", agent: name, machine: req.machine, code: req.code });
  state.events.emit("pair", publicPending());
  return { status: "pending", id: req.id, secret, code: req.code, space: config.space, expiresIn: REQUEST_TTL_MS / 1000 };
}

export function poll(id, secret) {
  sweep();
  const r = requests.get(String(id));
  if (!r || !secret || !eq(r.secretHash, sha(String(secret)))) return { status: "expired" };
  if (r.status === "approved" && r.key) {
    const key = r.key;
    requests.delete(r.id); // the key is handed over once
    return { status: "approved", key, agent: r.agent, space: config.space };
  }
  return { status: r.status };
}

// ---- decisions by people (master token) ----------------------------------------------

export function decide(idOrCode, approve, by = "person") {
  sweep();
  const r = requests.get(String(idOrCode)) ?? [...requests.values()].find((x) => x.status === "pending" && x.code === String(idOrCode));
  if (!r || r.status !== "pending") return { ok: false, error: "no pending request with that id or code" };
  if (approve) {
    r.key = issueKey(r.agent, r.machine, r.client).key;
    r.status = "approved";
  } else {
    r.status = "denied";
  }
  state.log({ kind: approve ? "pair.approved" : "pair.denied", agent: r.agent, machine: r.machine, by });
  state.events.emit("pair", publicPending());
  return { ok: true, agent: r.agent, status: r.status };
}

export function createInvite({ uses = 1, ttl_s = 900, agent, by = "person" } = {}) {
  const invite = `inv_${randomBytes(18).toString("hex")}`;
  invites.push({ hash: sha(invite), uses: Math.max(1, Math.min(50, Number(uses) || 1)), expires: Date.now() + Math.max(60, Math.min(7 * 86400, Number(ttl_s) || 900)) * 1000, agent: agent ? clean(agent) : undefined, created: new Date().toISOString(), by });
  save(invitesFile, invites);
  state.log({ kind: "invite.created", agent: by, for: agent, uses, ttl_s });
  return { invite, uses, ttl_s, space: config.space };
}

export function revoke(id, by = "person") {
  const k = keys.find((x) => x.id === id || x.name === id);
  if (!k) return { ok: false, error: "no agent key with that id or name" };
  keys = keys.filter((x) => x !== k);
  save(agentsFile, keys);
  state.log({ kind: "agent.key.revoked", agent: k.name, id: k.id, by });
  return { ok: true, revoked: k.name, id: k.id };
}

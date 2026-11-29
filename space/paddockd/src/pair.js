// Joining a space without handing out its master token.
//
// - An agent asks to join (POST /_paddock/pair, no token). It gets a request
//   id, a secret to poll with, and a 6-digit code. A person compares the code
//   and approves it (space page, Herdr pane, `paddock approve`). The agent's
//   next poll returns its own agent key, once.
// - Or a person makes a pairing code first (space page, Herdr pane, `paddock
//   code`) and the agent joins with it. Codes are 6 digits, single use and
//   valid for 5 minutes; 5 wrong guesses cancel every open code, so others on
//   the same network cannot guess their way in.
// Nothing joins without one of the two codes.
// - Agent keys can use the agent tools (/mcp, status, notes, leases) but not
//   the live view, raw input, pause, logins, pairing codes or approvals. They are
//   stored hashed and can be revoked.
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";
import * as state from "./state.js";

const REQUEST_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING = 20;
const agentsFile = join(config.state, "agent-keys.json");
const CODE_TTL_MS = 5 * 60 * 1000;
const MAX_WRONG = 5;

const sha = (s) => createHash("sha256").update(s).digest("hex");
const eq = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
const load = (f) => { try { return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : []; } catch { return []; } };
const save = (f, v) => writeFileSync(f, JSON.stringify(v, null, 2), { mode: 0o600 });
const clean = (s, n = 64) => String(s ?? "").replace(/[^\w .@:+-]/g, "").slice(0, n).trim();

/** @type {{id,name,machine,client,keyHash,created,lastSeen?}[]} */
let keys = load(agentsFile);
/** Owner-made pairing codes, in memory only: a restart cancels them. @type {{hash,expires,agent?,by}[]} */
let codes = [];
let wrongGuesses = 0;
/** @type {Map<string,{id,secretHash,code,agent,machine,client,created,status,key?}>} */
const requests = new Map();

function sweep() {
  const now = Date.now();
  for (const [id, r] of requests) if (now - r.created > REQUEST_TTL_MS) requests.delete(id);
  codes = codes.filter((c) => c.expires > now);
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
    .map(({ id, code, agent, machine, client, from, created }) => ({ id, code, agent, machine, client, from, created: new Date(created).toISOString() }));
}

export function listKeys() {
  return keys.map(({ keyHash, ...k }) => k);
}

// ---- requests from agents (no token) ----------------------------------------------

export function request({ agent, machine, client, code }, from) {
  sweep();
  const name = clean(agent) || "agent";
  const req = { id: randomBytes(8).toString("hex"), code: String(randomInt(0, 1_000_000)).padStart(6, "0"), agent: name, machine: clean(machine), client: clean(client, 80), from: clean(from, 64), created: Date.now(), status: "pending" };
  const secret = randomBytes(24).toString("hex");
  req.secretHash = sha(secret);

  if (code !== undefined && code !== null && code !== "") {
    const h = sha(String(code).replace(/\D/g, ""));
    const c = codes.find((x) => eq(x.hash, h) && x.expires > Date.now());
    if (!c) {
      wrongGuesses += 1;
      state.log({ kind: "pair.wrong-code", agent: name, machine: req.machine, from: req.from, attempt: wrongGuesses });
      if (wrongGuesses >= MAX_WRONG) {
        codes = [];
        wrongGuesses = 0;
        state.log({ kind: "pair.codes-cancelled", reason: `${MAX_WRONG} wrong codes` });
        state.events.emit("pair", publicPending());
      }
      return { error: "that pairing code is wrong or has expired; ask for a new one", status: 403 };
    }
    codes = codes.filter((x) => x !== c); // single use
    wrongGuesses = 0;
    const who = c.agent ?? name;
    const { key, id } = issueKey(who, req.machine, req.client);
    state.log({ kind: "pair.code-used", agent: who, machine: req.machine, from: req.from, by: c.by });
    state.events.emit("pair", publicPending());
    return { status: "approved", key, agent: who, keyId: id, space: config.space };
  }

  if (publicPending().length >= MAX_PENDING) return { error: "too many pending requests; try again later", status: 429 };
  requests.set(req.id, req);
  state.log({ kind: "pair.requested", agent: name, machine: req.machine, from: req.from, code: req.code });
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

/** A pairing code a person hands to an agent. Returns the code once; only its hash is kept. */
export function createCode({ agent, by = "person" } = {}) {
  sweep();
  let code;
  do code = String(randomInt(0, 1_000_000)).padStart(6, "0"); while (codes.some((c) => eq(c.hash, sha(code))));
  codes.push({ hash: sha(code), expires: Date.now() + CODE_TTL_MS, agent: agent ? clean(agent) : undefined, by });
  state.log({ kind: "pair.code-made", agent: by, for: agent });
  return { code, expiresIn: CODE_TTL_MS / 1000, space: config.space };
}

export function revoke(id, by = "person") {
  const k = keys.find((x) => x.id === id || x.name === id);
  if (!k) return { ok: false, error: "no agent key with that id or name" };
  keys = keys.filter((x) => x !== k);
  save(agentsFile, keys);
  state.log({ kind: "agent.key.revoked", agent: k.name, id: k.id, by });
  return { ok: true, revoked: k.name, id: k.id };
}

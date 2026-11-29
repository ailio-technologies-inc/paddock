// Shared state for one space: the activity log, leases, the pause switch and
// connected agents. Everything that changes is also pushed to live listeners
// (the viewer page and `paddock log -f`).
import { EventEmitter } from "node:events";
import { appendFileSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";

export const events = new EventEmitter();
events.setMaxListeners(100);

const logFile = join(config.state, "activity.jsonl");
const leaseFile = join(config.state, "leases.json");
const LOG_KEEP = 2000;

/** @type {object[]} */
const recent = [];
if (existsSync(logFile)) {
  const lines = readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean);
  for (const l of lines.slice(-LOG_KEEP)) {
    try { recent.push(JSON.parse(l)); } catch {}
  }
}

export function log(entry) {
  const e = { at: new Date().toISOString(), ...entry };
  recent.push(e);
  if (recent.length > LOG_KEEP) recent.splice(0, recent.length - LOG_KEEP);
  appendFileSync(logFile, JSON.stringify(e) + "\n");
  events.emit("activity", e);
  return e;
}

export function recentActivity(limit = 200) {
  return recent.slice(-limit);
}

// ---- Leases --------------------------------------------------------------
// A lease says one agent is driving a resource: a window ("window:<id>"),
// a browser tab ("tab:<tab_id>") or anything else agents agree on
// ("app:slack", "space"). Leases expire unless renewed, so a crashed agent
// cannot hold a window forever.

const DEFAULT_TTL_S = 300;

/** @type {Map<string, {resource:string, agent:string, note?:string, acquired:string, expires:number}>} */
// Leases belong to live agent sessions, which do not survive a restart, so a
// restarted space starts with none. leases.json is written for inspection only.
const leases = new Map();

function saveLeases() {
  writeFileSync(leaseFile, JSON.stringify([...leases.values()], null, 2));
  events.emit("leases", listLeases());
}

function sweep() {
  const now = Date.now();
  let changed = false;
  for (const [k, l] of leases) {
    if (l.expires <= now) {
      leases.delete(k);
      changed = true;
      log({ kind: "lease.expired", agent: l.agent, resource: k });
    }
  }
  if (changed) saveLeases();
}
setInterval(sweep, 5000).unref();

export function listLeases() {
  sweep();
  return [...leases.values()].map((l) => ({ ...l, expiresIn: Math.max(0, Math.round((l.expires - Date.now()) / 1000)) }));
}

export function holder(resource) {
  sweep();
  return leases.get(resource)?.agent ?? null;
}

export function acquire(resource, agent, { ttl = DEFAULT_TTL_S, note } = {}) {
  sweep();
  const cur = leases.get(resource);
  if (cur && cur.agent !== agent) {
    return { ok: false, holder: cur.agent, expiresIn: Math.round((cur.expires - Date.now()) / 1000), note: cur.note };
  }
  const l = { resource, agent, note, acquired: cur?.acquired ?? new Date().toISOString(), expires: Date.now() + ttl * 1000 };
  leases.set(resource, l);
  saveLeases();
  if (!cur) log({ kind: "lease.acquired", agent, resource, note });
  return { ok: true, resource, expiresIn: ttl };
}

export function release(resource, agent, { force = false } = {}) {
  const cur = leases.get(resource);
  if (!cur) return { ok: true, released: false };
  if (cur.agent !== agent && !force) return { ok: false, holder: cur.agent };
  leases.delete(resource);
  saveLeases();
  log({ kind: "lease.released", agent, resource, forced: force && cur.agent !== agent ? cur.agent : undefined });
  return { ok: true, released: true };
}

export function releaseAll(agent) {
  for (const [k, l] of leases) if (l.agent === agent) leases.delete(k);
  saveLeases();
}

// ---- Pause ---------------------------------------------------------------
// A person can pause every agent's input to take over the desktop. Reads
// (screenshots, accessibility trees) keep working while paused.

let pause = null;
export function paused() { return pause; }
export function setPaused(by, reason) {
  pause = by ? { by, reason: reason ?? null, since: new Date().toISOString() } : null;
  log({ kind: pause ? "space.paused" : "space.resumed", agent: by ?? "person", reason });
  events.emit("pause", pause);
  return pause;
}

// ---- Agents --------------------------------------------------------------

/** @type {Map<string, {id:string, agent:string, client?:string, connected:string, lastCall?:string}>} */
export const agents = new Map();
export function agentsList() { return [...agents.values()]; }

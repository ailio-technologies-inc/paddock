// Read logins (cookies) for chosen sites from a Google Chrome profile on this
// Mac, decrypted with Chrome's key from the login keychain, as CDP cookie
// params ready for a space's browser. Nothing is written to disk except a
// temporary copy of the cookie database, which is deleted straight away.
import { execFileSync } from "node:child_process";
import { createDecipheriv, pbkdf2Sync } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const chromeRoot = join(homedir(), "Library", "Application Support", "Google", "Chrome");

export function listProfiles() {
  if (!existsSync(chromeRoot)) return [];
  let names = {};
  try { names = JSON.parse(readFileSync(join(chromeRoot, "Local State"), "utf8")).profile?.info_cache ?? {}; } catch {}
  return readdirSync(chromeRoot)
    .filter((d) => d === "Default" || /^Profile \d+$/.test(d))
    .filter((d) => cookieDb(d))
    .map((dir) => ({ dir, name: names[dir]?.name ?? dir, email: names[dir]?.user_name || undefined }));
}

function cookieDb(profile) {
  for (const p of [join(chromeRoot, profile, "Network", "Cookies"), join(chromeRoot, profile, "Cookies")]) if (existsSync(p)) return p;
  return null;
}

export function resolveProfile(want) {
  const profiles = listProfiles();
  if (!want) {
    let last;
    try { last = JSON.parse(readFileSync(join(chromeRoot, "Local State"), "utf8")).profile?.last_used; } catch {}
    return profiles.find((p) => p.dir === last) ?? profiles[0];
  }
  const w = want.toLowerCase();
  return profiles.find((p) => p.dir.toLowerCase() === w || p.name.toLowerCase() === w || p.email?.toLowerCase() === w);
}

function query(profile, sql) {
  const db = cookieDb(profile);
  if (!db) throw new Error(`no cookie database in Chrome profile ${profile}`);
  const dir = mkdtempSync(join(tmpdir(), "paddock-cookies-"));
  try {
    // Chrome keeps the database open; read a copy.
    copyFileSync(db, join(dir, "Cookies"));
    for (const ext of ["-wal", "-shm"]) if (existsSync(db + ext)) copyFileSync(db + ext, join(dir, "Cookies" + ext));
    const out = execFileSync("sqlite3", ["-readonly", "-json", join(dir, "Cookies"), sql], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    return out.trim() ? JSON.parse(out) : [];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const matchesSite = (host, site) => {
  const h = host.replace(/^\./, "");
  return h === site || h.endsWith("." + site);
};

/** Sites (registrable-ish domains) the profile has cookies for, with counts. */
export function listSites(profile) {
  const rows = query(profile, "SELECT host_key, count(*) AS n FROM cookies GROUP BY host_key");
  const sites = new Map();
  for (const r of rows) {
    const parts = r.host_key.replace(/^\./, "").split(".");
    const site = parts.slice(-2).join(".");
    sites.set(site, (sites.get(site) ?? 0) + r.n);
  }
  return [...sites].sort((a, b) => b[1] - a[1]).map(([site, cookies]) => ({ site, cookies }));
}

function chromeKey() {
  let password;
  try {
    password = execFileSync("security", ["find-generic-password", "-w", "-s", "Chrome Safe Storage", "-a", "Chrome"], { encoding: "utf8" }).trim();
  } catch {
    throw new Error('could not read "Chrome Safe Storage" from the keychain (the request was refused or the item is missing)');
  }
  return pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
}

const SAMESITE = { 0: "None", 1: "Lax", 2: "Strict" };

/** Cookies for the given sites, decrypted, as CDP Network.CookieParam objects. */
export function readCookies(profile, sites) {
  const rows = query(profile, "SELECT host_key, name, value, hex(encrypted_value) AS enc, path, expires_utc, is_secure, is_httponly, samesite FROM cookies");
  const meta = query(profile, "SELECT value FROM meta WHERE key='version'")[0];
  const hashPrefix = Number(meta?.value ?? 0) >= 24; // Chrome 130+: plaintext starts with sha256(host_key)
  const wanted = rows.filter((r) => sites.some((s) => matchesSite(r.host_key, s)));
  if (!wanted.length) return [];
  const key = chromeKey();
  const out = [];
  for (const r of wanted) {
    let value = r.value;
    if (!value && r.enc) {
      const buf = Buffer.from(r.enc, "hex");
      if (buf.subarray(0, 3).toString() !== "v10") continue; // unknown scheme: skip rather than guess
      const d = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, " "));
      let plain = Buffer.concat([d.update(buf.subarray(3)), d.final()]);
      if (hashPrefix) plain = plain.subarray(32);
      value = plain.toString("utf8");
    }
    const hostOnly = !r.host_key.startsWith(".");
    const secure = !!r.is_secure;
    const c = {
      name: r.name,
      value,
      path: r.path || "/",
      secure,
      httpOnly: !!r.is_httponly,
    };
    if (hostOnly) c.url = `${secure ? "https" : "http"}://${r.host_key}${c.path}`;
    else c.domain = r.host_key;
    if (SAMESITE[r.samesite]) c.sameSite = SAMESITE[r.samesite];
    if (Number(r.expires_utc) > 0) c.expires = Math.floor(Number(r.expires_utc) / 1e6 - 11644473600);
    out.push(c);
  }
  return out;
}

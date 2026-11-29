#!/usr/bin/env node
// A paddock space in a terminal pane (built for Herdr, works in any terminal
// with the Kitty graphics protocol). Frames come from the space's screenshot
// endpoint and are redrawn only when they change. In interact mode, clicks,
// wheel and every key go to the desktop through screen-relay's input API.
//
// Keys in watch mode:  i interact · p pause/resume agents · 1-9 pick space · q quit
// In interact mode, Ctrl-] goes back to watch mode.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

const out = process.stdout;
const registryFile = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "paddock", "spaces.json");
const CELL_ASPECT = Number(process.env.PADDOCK_CELL_ASPECT ?? 0.5); // cell width / height
const FPS = Number(process.env.PADDOCK_FPS ?? 4);

function spaces() {
  try { return Object.entries(JSON.parse(readFileSync(registryFile, "utf8")).spaces ?? {}).map(([name, s]) => ({ name, ...s })); } catch { return []; }
}

let space = null;
let mode = "watch";
let status = null;
let screen = { w: 1600, h: 1000 };
let place = { cols: 1, rows: 1 };
let lastHash = "";
let message = "";

const api = (path, init = {}) => fetch(new URL(path, space.url), { ...init, headers: { authorization: `Bearer ${space.token}`, ...(init.headers ?? {}) } });

// ---- drawing ------------------------------------------------------------------

function layout() {
  const cols = out.columns || 80, rows = (out.rows || 24) - 1;
  const aspect = screen.w / screen.h; // desktop width / height
  let c = cols, r = Math.round((cols * CELL_ASPECT) / aspect);
  if (r > rows) { r = rows; c = Math.round((rows * aspect) / CELL_ASPECT); }
  place = { cols: Math.max(1, c), rows: Math.max(1, r) };
}

function drawImage(png) {
  const b64 = png.toString("base64");
  let s = "\x1b[H";
  for (let i = 0; i < b64.length; i += 4096) {
    const chunk = b64.slice(i, i + 4096);
    const more = i + 4096 < b64.length ? 1 : 0;
    s += i === 0
      ? `\x1b_Ga=T,f=100,i=1,p=1,q=2,C=1,c=${place.cols},r=${place.rows},m=${more};${chunk}\x1b\\`
      : `\x1b_Gm=${more};${chunk}\x1b\\`;
  }
  out.write(s);
}

function drawStatus() {
  const cols = out.columns || 80;
  const agents = status?.agents?.length ?? 0;
  const left = space
    ? ` ${space.name} · ${mode === "interact" ? "INTERACT (Ctrl-] to stop)" : "watch"} · ${agents} agent${agents === 1 ? "" : "s"}${status?.paused ? ` · PAUSED by ${status.paused.by}` : ""}`
    : " paddock: pick a space";
  const right = message || (mode === "watch" ? "i interact · p pause · q quit " : "");
  const line = (left + " ".repeat(Math.max(1, cols - left.length - right.length)) + right).slice(0, cols);
  out.write(`\x1b[${out.rows || 24};1H\x1b[7m${line}\x1b[0m`);
}

function drawPicker() {
  out.write("\x1b[2J\x1b[H\x1b_Ga=d,d=i,i=1,q=2\x1b\\");
  const list = spaces();
  out.write(list.length ? "Paddock spaces (press a number):\r\n\r\n" : "No spaces on this machine. Run `paddock up <space>` or `paddock add`.\r\n");
  list.slice(0, 9).forEach((s, i) => out.write(`  ${i + 1}  ${s.name}   ${s.url}\r\n`));
  drawStatus();
}

async function frame() {
  if (!space) return;
  try {
    const r = await api("/screenshot.png");
    if (!r.ok) throw new Error(`${r.status}`);
    const png = Buffer.from(await r.arrayBuffer());
    // PNG IHDR holds the size: bytes 16-23.
    const w = png.readUInt32BE(16), h = png.readUInt32BE(20);
    if (w !== screen.w || h !== screen.h) { screen = { w, h }; layout(); lastHash = ""; }
    const hash = createHash("sha1").update(png).digest("hex");
    if (hash !== lastHash) { lastHash = hash; drawImage(png); }
    if (message.startsWith("cannot reach")) message = "";
  } catch (e) {
    message = `cannot reach ${space.name} (${e.message})`;
  }
  drawStatus();
}

async function refreshStatus() {
  if (!space) return;
  try { status = await (await api("/_paddock/api/status")).json(); } catch {}
}

// ---- input --------------------------------------------------------------------

const HID = { enter: 0x28, esc: 0x29, backspace: 0x2a, tab: 0x2b, del: 0x4c, home: 0x4a, end: 0x4d, pgup: 0x4b, pgdn: 0x4e, right: 0x4f, left: 0x50, down: 0x51, up: 0x52, ctrl: 0xe0, shift: 0xe1, alt: 0xe2 };
const FKEYS = { P: 0x3a, Q: 0x3b, R: 0x3c, S: 0x3d };

function rec(type, { code = 0, value = 0, x = 0, y = 0, buttons = 0 } = {}) {
  const b = Buffer.alloc(16);
  b.writeUInt8(type, 0); b.writeUInt16BE(code, 2); b.writeInt32BE(value, 4);
  b.writeUInt16BE(x, 8); b.writeUInt16BE(y, 10); b.writeUInt16BE(buttons, 12);
  return b;
}
const tap = (code, mods = []) => [...mods.map((m) => rec(1, { code: m })), rec(1, { code }), rec(2, { code }), ...mods.reverse().map((m) => rec(2, { code: m }))];

async function send(records) {
  if (!records.length) return;
  try {
    const r = await api("/input", { method: "POST", headers: { "content-type": "application/octet-stream" }, body: Buffer.concat(records) });
    if (!r.ok) message = `input refused: ${(await r.text()).slice(0, 60)}`;
  } catch (e) { message = `input failed: ${e.message}`; }
}

/** Terminal cell (1-based) to desktop coordinates 0..65535, or null outside the image. */
function toDesk(col, row) {
  if (col > place.cols || row > place.rows) return null;
  return { x: Math.round(((col - 0.5) / place.cols) * 65535), y: Math.round(((row - 0.5) / place.rows) * 65535) };
}

function keysToRecords(s) {
  const recs = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\x1b") {
      const rest = s.slice(i);
      const m = rest.match(/^\x1b\[([0-9;]*)([A-Za-z~])/) || rest.match(/^\x1bO([PQRS])/);
      if (m) {
        i += m[0].length - 1;
        const fin = m[2] ?? m[1];
        const map = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end" };
        if (map[fin]) recs.push(...tap(HID[map[fin]]));
        else if (fin === "~") recs.push(...tap({ 3: HID.del, 5: HID.pgup, 6: HID.pgdn, 1: HID.home, 4: HID.end }[m[1]] ?? 0));
        else if (FKEYS[fin]) recs.push(...tap(FKEYS[fin]));
        continue;
      }
      if (s[i + 1] && s[i + 1] !== "\x1b") { recs.push(...tap(0x04 + (s[i + 1].toLowerCase().charCodeAt(0) - 97), [HID.alt])); i++; continue; }
      recs.push(...tap(HID.esc));
      continue;
    }
    const c = ch.charCodeAt(0);
    if (ch === "\r") recs.push(...tap(HID.enter));
    else if (ch === "\t") recs.push(...tap(HID.tab));
    else if (c === 0x7f || c === 0x08) recs.push(...tap(HID.backspace));
    else if (c >= 1 && c <= 26) recs.push(...tap(0x04 + c - 1, [HID.ctrl]));
    else if (c >= 0x20) recs.push(rec(8, { value: ch.codePointAt(0) }));
  }
  return recs.filter((r) => r.readUInt16BE(2) !== 0 || r.readUInt8(0) >= 3);
}

function handleMouse(b, col, row, release) {
  const p = toDesk(col, row);
  if (!p) return [];
  if (b >= 64) return [rec(6, { code: 0, value: b === 64 ? 120 : -120, ...p })];
  const motion = b & 32, button = (b & 3) + 1;
  if (motion) return [rec(3, p)];
  if ((b & 3) === 3) return [];
  return [rec(3, p), rec(release ? 5 : 4, { code: button, ...p })];
}

async function onInput(data) {
  let s = data.toString("utf8");
  // Mouse reports (SGR): ESC [ < b ; col ; row M|m
  const mouse = [];
  s = s.replace(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g, (_, b, x, y, kind) => { mouse.push([Number(b), Number(x), Number(y), kind === "m"]); return ""; });

  if (!space) {
    const n = Number(s.trim()[0]);
    const list = spaces();
    if (s.includes("q")) return quit();
    if (n >= 1 && n <= list.length) { space = list[n - 1]; out.write("\x1b[2J"); await refreshStatus(); layout(); lastHash = ""; frame(); }
    return;
  }
  if (mode === "interact") {
    if (s.includes("\x1d")) { mode = "watch"; s = s.replace(/\x1d/g, ""); drawStatus(); }
    const recs = [];
    for (const [b, x, y, rel] of mouse) recs.push(...handleMouse(b, x, y, rel));
    if (mode === "interact") recs.push(...keysToRecords(s));
    await send(recs);
    setTimeout(frame, 120);
    return;
  }
  // watch mode
  if (s === "q" || s === "\x03") return quit();
  if (s === "i") { mode = "interact"; message = ""; drawStatus(); return; }
  if (s === "p") {
    const paused = !!status?.paused;
    await api(paused ? "/_paddock/api/resume" : "/_paddock/api/pause", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ by: "person (herdr)" }) });
    await refreshStatus(); drawStatus(); return;
  }
  const n = Number(s);
  if (n >= 1 && n <= 9 && spaces()[n - 1]) { space = spaces()[n - 1]; lastHash = ""; out.write("\x1b[2J"); await refreshStatus(); frame(); }
}

function quit() {
  out.write("\x1b_Ga=d,d=i,i=1,q=2\x1b\\\x1b[?1006l\x1b[?1003l\x1b[?1000l\x1b[?25h\x1b[2J\x1b[H");
  process.exit(0);
}

// ---- start ----------------------------------------------------------------------

const want = process.env.PADDOCK_SPACE ?? process.argv[2];
const list = spaces();
space = (want && list.find((s) => s.name === want)) || (list.length === 1 ? list[0] : null);

if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.on("data", (d) => { onInput(d).catch((e) => { message = e.message; drawStatus(); }); });
out.write("\x1b[?25l\x1b[?1000h\x1b[?1003h\x1b[?1006h\x1b[2J");
out.on("resize", () => { out.write("\x1b[2J"); layout(); lastHash = ""; space ? frame() : drawPicker(); });
process.on("SIGTERM", quit);

if (!space) drawPicker();
else { await refreshStatus(); layout(); }
setInterval(() => { if (space) frame(); }, Math.round(1000 / FPS));
setInterval(refreshStatus, 3000);

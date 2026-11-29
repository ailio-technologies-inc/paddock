// `paddock watch <space>`: a space's live video in a terminal (Herdr, Ghostty,
// Kitty: any terminal with Kitty graphics). Frames are decoded from the H.264
// stream to raw RGB and handed to the terminal by file path (t=f), so only a
// few bytes per frame go through the terminal and nothing is re-encoded.
//
// Watch mode:   i interact · p pause/resume agents · c pairing code
//               a approve / d deny the oldest join request · b browser view · q quit
// Interact mode: every key, click and scroll goes to the desktop; Ctrl-] stops.
import { appendFileSync } from "node:fs";
import { hostname } from "node:os";
import { deflateSync } from "node:zlib";
import { openStream } from "./stream.js";

const out = process.stdout;
const debug = (...a) => { if (process.env.PADDOCK_WATCH_LOG) appendFileSync(process.env.PADDOCK_WATCH_LOG, `${new Date().toISOString().slice(11, 23)} ${a.join(" ")}\n`); };
const esc = (ctl, payload = "") => `\x1b_G${ctl};${payload}\x1b\\`;

const HID = { enter: 0x28, esc: 0x29, backspace: 0x2a, tab: 0x2b, del: 0x4c, home: 0x4a, end: 0x4d, pgup: 0x4b, pgdn: 0x4e, right: 0x4f, left: 0x50, down: 0x51, up: 0x52, ctrl: 0xe0, alt: 0xe2 };
const FKEYS = { P: 0x3a, Q: 0x3b, R: 0x3c, S: 0x3d };

function rec(type, { code = 0, value = 0, x = 0, y = 0 } = {}) {
  const b = Buffer.alloc(16);
  b.writeUInt8(type, 0); b.writeUInt16BE(code, 2); b.writeInt32BE(value, 4); b.writeUInt16BE(x, 8); b.writeUInt16BE(y, 10);
  return b;
}
const tap = (code, mods = []) => [...mods.map((m) => rec(1, { code: m })), rec(1, { code }), rec(2, { code }), ...[...mods].reverse().map((m) => rec(2, { code: m }))];

/** Ask the terminal for its cell size in pixels (CSI 16 t); null if it does not answer. */
function cellSize() {
  return new Promise((resolve) => {
    const onData = (d) => {
      const m = d.toString().match(/\x1b\[6;(\d+);(\d+)t/);
      if (m) { done(); resolve({ h: Number(m[1]), w: Number(m[2]) }); }
    };
    const done = () => { clearTimeout(t); process.stdin.off("data", onData); };
    const t = setTimeout(() => { done(); resolve(null); }, 300);
    process.stdin.on("data", onData);
    out.write("\x1b[16t");
  });
}

export async function watch(space, { call }) {
  let frameNo = 0, desk = { w: 1600, h: 1000 }, place = { cols: 1, rows: 1 };
  let mode = "watch", status = null, message = "", code = null, stream = null, lastDraw = 0, queued = null, timer = null;

  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.resume();
  const cell = (await cellSize()) ?? { w: 8, h: 16 };
  debug("start", `cols=${out.columns} rows=${out.rows}`, `cell=${JSON.stringify(cell)}`, `tty=${process.stdout.isTTY}`);
  const aspect = () => cell.w / cell.h;

  const layout = () => {
    const cols = out.columns || 80, rows = Math.max(1, (out.rows || 24) - 1);
    const a = desk.w / desk.h;
    let c = cols, r = Math.round((cols * aspect()) / a);
    if (r > rows) { r = rows; c = Math.round((rows * a) / aspect()); }
    place = { cols: Math.max(1, c), rows: Math.max(1, r) };
  };

  // The stream sends frames only when the screen changes, so the last one is
  // kept and drawn again after anything that clears the terminal (a resize).
  let last = null; // the newest full frame, kept to redraw after a clear
  // Frames arrive at the desktop's own size (never upscaled: upscaled frames
  // barely compress) and Herdr scales them to fit the pane (c/r cells).
  // Patches are snapped to that scaled cell grid, so they line up.
  //
  // Full frames are double-buffered: each is a new image above the previous
  // one (z rises) and an image is deleted two frames later, because Herdr
  // shows an image only once decoded and replacing in place flashes.
  // Between full frames only the changed region is sent, snapped to whole
  // cells, as a small patch image on top: typing costs KBs, not a megabyte.
  let seq = 0, prev = null, patches = [], patchNo = 0, lastFull = 0, refine = null;
  const FULL_IDS = 3, PATCH_BASE = 100, MAX_PATCHES = 40;
  const sendImage = (rgb, w, h, id, row, col, cells) => {
    const z = deflateSync(rgb, { level: 1 }).toString("base64");
    const fit = cells ? `,c=${cells.c},r=${cells.r}` : "";
    let o = `\x1b[${row};${col}H`;
    for (let i = 0; i < z.length; i += 4096) {
      const more = i + 4096 < z.length ? 1 : 0;
      o += i === 0
        ? esc(`a=T,f=24,s=${w},v=${h},o=z,i=${id},p=1,z=${++seq},q=2,C=1${fit},m=${more}`, z.slice(i, i + 4096))
        : esc(`m=${more}`, z.slice(i, i + 4096));
    }
    return { o, bytes: z.length };
  };
  /** Every other pixel in both directions: a quarter of the data. */
  const half = (rgb, w, h) => {
    const hw = w >> 1, hh = h >> 1, outb = Buffer.alloc(hw * hh * 3);
    for (let y = 0; y < hh; y++) {
      const src = y * 2 * w * 3, dst = y * hw * 3;
      for (let x = 0; x < hw; x++) { const a = src + x * 6, b = dst + x * 3; outb[b] = rgb[a]; outb[b + 1] = rgb[a + 1]; outb[b + 2] = rgb[a + 2]; }
    }
    return { buf: outb, w: hw, h: hh };
  };
  const fullFrame = (rgb, w, h, low = false) => {
    const id = 1 + (frameNo % FULL_IDS), stale = 1 + ((frameNo + 1) % FULL_IDS);
    let o, bytes;
    const cells = { c: place.cols, r: place.rows };
    if (low) {
      const hr = half(rgb, w, h);
      ({ o, bytes } = sendImage(hr.buf, hr.w, hr.h, id, 1, 1, cells));
    } else ({ o, bytes } = sendImage(rgb, w, h, id, 1, 1, cells));
    if (frameNo >= 2) o += esc(`a=d,d=I,i=${stale},q=2`);
    for (const pid of patches) o += esc(`a=d,d=I,i=${pid},q=2`); // the new frame covers them
    patches = [];
    out.write(o);
    prev = Buffer.from(rgb);
    last = { rgb: prev, w, h };
    return bytes;
  };
  /** The changed rectangle, snapped to cells, or null when nothing changed. */
  const changed = (rgb, w, h) => {
    const row = w * 3;
    let top = -1, bottom = -1;
    for (let y = 0; y < h; y++) if (rgb.compare(prev, y * row, (y + 1) * row, y * row, (y + 1) * row) !== 0) { if (top < 0) top = y; bottom = y; }
    if (top < 0) return null;
    let left = w, right = -1;
    for (let y = top; y <= bottom; y++) {
      const o = y * row;
      if (rgb.compare(prev, o, o + row, o, o + row) === 0) continue;
      let a = 0; while (a < row && rgb[o + a] === prev[o + a]) a++;
      let b = row - 1; while (b > a && rgb[o + b] === prev[o + b]) b--;
      left = Math.min(left, Math.floor(a / 3)); right = Math.max(right, Math.floor(b / 3));
    }
    // Snap to the cells the frame is drawn across: cell i starts at source pixel round(i * k).
    const kx = w / place.cols, ky = h / place.rows;
    const c0 = Math.floor(left / kx), c1 = Math.min(place.cols, Math.ceil((right + 1) / kx));
    const r0 = Math.floor(top / ky), r1 = Math.min(place.rows, Math.ceil((bottom + 1) / ky));
    const x0 = Math.round(c0 * kx), x1 = Math.min(w, Math.round(c1 * kx));
    const y0 = Math.round(r0 * ky), y1 = Math.min(h, Math.round(r1 * ky));
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0, col: c0, row: r0, cols: c1 - c0, rows: r1 - r0 };
  };
  const draw = (rgb, w, h) => {
    if (w !== desk.w || h !== desk.h) { desk = { w, h }; layout(); prev = null; }
    let bytes, kind;
    const r = prev && patches.length < MAX_PATCHES ? changed(rgb, w, h) : undefined;
    if (r === null) return; // nothing changed
    if (!r || r.w * r.h > w * h * 0.4) {
      // Moving (another big change within 300 ms): half resolution now, and a
      // sharp frame once it settles.
      const moving = Date.now() - lastFull < 300;
      bytes = fullFrame(rgb, w, h, moving); kind = moving ? "full-low" : "full"; frameNo++;
      lastFull = Date.now();
      clearTimeout(refine);
      if (moving) refine = setTimeout(() => { if (last) { fullFrame(last.rgb, last.w, last.h); frameNo++; debug("draw", "refine"); } }, 200);
    }
    else {
      const crop = Buffer.alloc(r.w * r.h * 3);
      for (let y = 0; y < r.h; y++) {
        const src = ((r.y + y) * w + r.x) * 3;
        rgb.copy(crop, y * r.w * 3, src, src + r.w * 3);
        rgb.copy(prev, src, src, src + r.w * 3);
      }
      const id = PATCH_BASE + (patchNo++ % 1000);
      const sent = sendImage(crop, r.w, r.h, id, r.row + 1, r.col + 1, { c: r.cols, r: r.rows });
      out.write(sent.o);
      patches.push(id);
      bytes = sent.bytes; kind = `patch ${r.w}x${r.h}`;
    }
    debug("draw", kind, `b64=${bytes}`);
    lastDraw = Date.now();
  };
  const redraw = () => { if (last) { prev = null; fullFrame(last.rgb, last.w, last.h); frameNo++; } };

  // At most one frame per ~33 ms; when frames come faster (a page loading),
  // show only the newest.
  const onFrame = (rgb, w, h) => {
    const wait = 33 - (Date.now() - lastDraw);
    if (wait <= 0 && !timer) return draw(rgb, w, h);
    queued = [rgb, w, h];
    if (!timer) timer = setTimeout(() => { timer = null; if (queued) { const q = queued; queued = null; draw(...q); } }, Math.max(0, wait));
  };

  // Watching uses a view-only stream; interacting reconnects with control, so
  // input goes over the same socket and held buttons survive (drags work).
  let streamControl = false;
  const restartStream = () => { const old = stream; stream = null; old?.close(); };
  const startStream = () => {
    // Frames as wide as the image is drawn, at the terminal's pixel density.
    // Never wider than the pane in pixels (a bigger desktop is scaled down).
    const paneW = (out.columns || 80) * cell.w;
    const maxWidth = Number(process.env.PADDOCK_WATCH_WIDTH) || Math.max(320, paneW);
    debug("stream", `maxWidth=${maxWidth}`);
    streamControl = mode === "interact";
    const mine = openStream(space, { maxWidth, control: streamControl, onFrame, onClose: (err) => {
      debug("closed", err?.message ?? "");
      if (err) message = err.message;
      if (quitting) return;
      if (stream === mine || stream === null) { stream = null; setTimeout(() => { if (!stream && !quitting) startStream(); }, stream === null && !err ? 0 : 1000); }
    } });
    stream = mine;
  };

  const statusLine = () => {
    const cols = out.columns || 80;
    const agents = status?.agents?.length ?? 0;
    const pending = status?.pending ?? [];
    let left = ` ${space.name} · ${mode === "interact" ? "INTERACT (Ctrl-] to stop)" : "watch"} · ${agents} agent${agents === 1 ? "" : "s"}`;
    if (status?.paused) left += ` · PAUSED by ${status.paused.by}`;
    if (code) left += ` · pairing code ${code.code.slice(0, 3)} ${code.code.slice(3)} (paddock join ${space.name}@${new URL(space.url).host} --code ${code.code})`;
    if (pending.length) left += ` · ${pending[0].agent}${pending[0].machine ? ` on ${pending[0].machine}` : ""} wants to join, code ${pending[0].code}: a approve, d deny`;
    const right = message || (mode === "watch" ? "i interact · p pause · c code · b browser · q quit " : "");
    const line = (left + " ".repeat(Math.max(1, cols - left.length - right.length)) + right).slice(0, cols);
    out.write(`\x1b7\x1b[${out.rows || 24};1H\x1b[7m${line}\x1b[0m\x1b8`);
  };

  const refresh = async () => {
    try { status = await call(space, "/_paddock/api/status"); } catch (e) { message = `cannot reach ${space.name}`; }
    if (code && code.until < Date.now()) code = null;
    statusLine();
  };

  const send = async (records) => {
    if (!records.length) return;
    if (stream?.sendInput(records)) return;
    try {
      const r = await fetch(new URL("/input", space.url), { method: "POST", headers: { authorization: `Bearer ${space.token}` }, body: Buffer.concat(records) });
      if (!r.ok) { message = `input refused (${r.status})`; statusLine(); }
    } catch { message = "input failed"; statusLine(); }
  };

  const toDesk = (col, row) => {
    if (col > place.cols || row > place.rows) return null;
    return { x: Math.round(((col - 0.5) / place.cols) * 65535), y: Math.round(((row - 0.5) / place.rows) * 65535) };
  };

  const keys = (s) => {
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
          else if (fin === "~") { const c = { 3: HID.del, 5: HID.pgup, 6: HID.pgdn, 1: HID.home, 4: HID.end }[m[1]]; if (c) recs.push(...tap(c)); }
          else if (FKEYS[fin]) recs.push(...tap(FKEYS[fin]));
          continue;
        }
        const next = s[i + 1];
        if (next && /[a-z]/i.test(next)) { recs.push(...tap(0x04 + next.toLowerCase().charCodeAt(0) - 97, [HID.alt])); i++; continue; }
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
    return recs;
  };

  const mouse = (b, col, row, release) => {
    const p = toDesk(col, row);
    if (!p) return [];
    if (b >= 64) return [rec(6, { code: 0, value: b === 64 ? 120 : -120, ...p })];
    if (b & 32) return (b & 3) === 3 ? [rec(3, p)] : [rec(3, p)];
    if ((b & 3) === 3) return [];
    return [rec(3, p), rec(release ? 5 : 4, { code: (b & 3) + 1, ...p })];
  };

  let quitting = false;
  const quit = () => {
    quitting = true;
    stream?.close();
    out.write("\x1b_Ga=d,d=A,q=2\x1b\\\x1b[?1006l\x1b[?1003l\x1b[?1000l\x1b[?25h\x1b[2J\x1b[H\x1b[?1049l");
    process.exit(0);
  };

  process.stdin.on("data", async (data) => {
    let s = data.toString("utf8");
    if (/^\x1b\[6;\d+;\d+t$/.test(s)) return; // a late cell-size answer
    const ms = [];
    s = s.replace(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g, (_, b, x, y, k) => { ms.push([Number(b), Number(x), Number(y), k === "m"]); return ""; });
    if (mode === "interact") {
      if (s.includes("\x1d")) { mode = "watch"; s = s.replace(/\x1d/g, ""); statusLine(); restartStream(); }
      const recs = [];
      // Wheel ticks that arrive together become one scroll of their sum.
      let wheel = null;
      for (const [b, x, y, r] of ms) {
        if (b === 64 || b === 65) {
          const p = toDesk(x, y);
          if (!p) continue;
          const v = b === 64 ? 120 : -120;
          if (wheel && wheel.x === p.x && wheel.y === p.y) wheel.value = Math.max(-1200, Math.min(1200, wheel.value + v));
          else { if (wheel) recs.push(rec(6, wheel)); wheel = { code: 0, value: v, ...p }; }
          continue;
        }
        if (wheel) { recs.push(rec(6, wheel)); wheel = null; }
        recs.push(...mouse(b, x, y, r));
      }
      if (wheel) recs.push(rec(6, wheel));
      if (mode === "interact") recs.push(...keys(s));
      return send(recs);
    }
    const by = `person@${hostname().split(".")[0]}`;
    const post = (path, body) => call(space, path, { method: "POST", body: JSON.stringify(body ?? {}), agent: by });
    try {
      if (s === "q" || s === "\x03") return quit();
      if (s === "i") { mode = "interact"; message = ""; statusLine(); return restartStream(); }
      if (s === "p") { await post(status?.paused ? "/_paddock/api/resume" : "/_paddock/api/pause", { by }); return refresh(); }
      if (s === "c") { const r = await post("/_paddock/api/codes"); code = { code: r.code, until: Date.now() + r.expiresIn * 1000 }; return statusLine(); }
      if ((s === "a" || s === "d") && status?.pending?.length) { await post(`/_paddock/api/pair/${encodeURIComponent(status.pending[0].id)}/${s === "a" ? "approve" : "deny"}`); return refresh(); }
      if (s === "b") { message = "opening the browser view"; statusLine(); await call.open(space); return; }
    } catch (e) { message = e.message; statusLine(); }
  });

  // A new pane size needs frames of a new pixel size: reconnect the stream.
  out.on("resize", () => { out.write("\x1b[2J"); layout(); statusLine(); restartStream(); });
  process.on("SIGTERM", quit);
  process.on("SIGINT", quit);
  // Alternate screen: terminals send wheel and trackpad scrolling to a
  // full-screen program there, instead of scrolling their own history.
  out.write("\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1003h\x1b[?1006h\x1b[2J");
  layout();
  await refresh();
  startStream();
  setInterval(refresh, 2000);
  await new Promise(() => {});
}

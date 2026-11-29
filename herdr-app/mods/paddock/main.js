// paddock for the Herdr app: a paddock space (a shared desktop your agents
// drive) as a pane. Video: `paddock stream` decodes the space's H.264 stream
// (screen-relay) into frames under data/paddock/<space>/stream/ and the pane
// shows the newest; Herdr mods cannot decode video themselves. If streaming
// is unavailable it falls back to polling screenshots with curl (the token
// stays in a private curl config). With "Interact" on, clicks, scrolling and
// keys go to the desktop. "Live view" opens screen-relay's own viewer.
// Herdr's exec takes an argv array and never runs a shell.
import { View, div, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec as runArgv, home, appHome, readTextFile, theme, checking, window, props, nextCommand, run } from "herdr";

// Poll fast while someone interacts or the picture is changing, slowly when idle.
const TICK_MS = 16;
// Frames kept stacked: Herdr shows nothing for an image until it has loaded,
// so the frames underneath cover for the newest one while it loads.
const STACK = 3;
const FAST_MS = 66;   // ~15 fps
const IDLE_MS = 600;
const ACTIVE_FOR_MS = 2500;
const STATUS_MS = 2000;

// HID usages for keys that do not type a character.
const HID = {
  enter: 0x28, return: 0x28, escape: 0x29, backspace: 0x2a, tab: 0x2b, space: 0x2c,
  delete: 0x4c, home: 0x4a, end: 0x4d, pageup: 0x4b, pagedown: 0x4e,
  right: 0x4f, left: 0x50, down: 0x51, up: 0x52,
  f1: 0x3a, f2: 0x3b, f3: 0x3c, f4: 0x3d, f5: 0x3e, f6: 0x3f, f7: 0x40, f8: 0x41, f9: 0x42, f10: 0x43, f11: 0x44, f12: 0x45,
};
const MOD = { control: 0xe0, shift: 0xe1, alt: 0xe2 };

function rec(type, { code = 0, value = 0, x = 0, y = 0 } = {}) {
  const b = new Uint8Array(16);
  const v = new DataView(b.buffer);
  v.setUint8(0, type); v.setUint16(2, code); v.setInt32(4, value); v.setUint16(8, x); v.setUint16(10, y);
  return b;
}
function concat(records) {
  const out = new Uint8Array(records.length * 16);
  records.forEach((r, i) => out.set(r, i * 16));
  return out;
}
function letterCode(ch) {
  const c = String(ch).toLowerCase().charCodeAt(0);
  if (String(ch).length !== 1) return 0;
  if (c >= 97 && c <= 122) return 0x04 + (c - 97);
  if (c >= 49 && c <= 57) return 0x1e + (c - 49);
  if (c === 48) return 0x27;
  return 0;
}

export default class Paddock extends View {
  init(_props, cx) {
    this.spaces = [];
    this.space = null;
    this.frames = [];       // newest last; paths under appHome(). Stacked so a frame still loading never shows blank.
    this.frameFile = null;  // absolute path of the shown frame
    this.lastSize = -1;
    this.seq = 0;
    this.busy = false;
    this.status = null;
    this.desk = { width: 1600, height: 1000 };
    this.box = { width: 0, height: 0 };
    this.interact = false;
    this.message = "";
    this.h = cx.focus_handle();
    if (checking()) return;
    cx.spawn(async (cx) => {
      await this.loadSpaces();
      const want = props()?.space;
      const pick = (want && this.spaces.find((s) => s.name === want)) || (this.spaces.length === 1 ? this.spaces[0] : null);
      if (pick) await this.choose(pick, cx);
      cx.notify();
    });
    // Herdr sends "focus" when it gives this pane the keyboard (pane.go, after a popup).
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "focus") { this.h.focus(); cx.notify(); }
      }
    });
    this.lastFetch = 0;
    this.lastChange = 0;
    cx.timer.every(TICK_MS, (cx) => this.tick(cx));
    cx.timer.every(STATUS_MS, (cx) => this.refreshStatus(cx));
  }

  async close() {
    this.streaming = false;
    if (this.streamDir) await runArgv("pkill", ["-f", `stream ${this.space?.name} --out ${this.streamDir}`]);
    if (this.frameFile) await runArgv("rm", ["-f", this.frameFile]);
  }

  /** Keep `paddock stream` running for this space; null config means no CLI to run. */
  startStream(cx) {
    if (!this.cfg || this.streaming || checking()) return;
    const space = this.space;
    this.streamDir = `${appHome()}/data/paddock/${space.name}/stream`;
    this.streaming = true;
    cx.spawn(async (cx) => {
      let quickFails = 0;
      while (this.streaming && this.space === space) {
        const started = Date.now();
        // Frames one pixel per point of pane width: a little soft on Retina, but
        // much lighter for Herdr to load than full Retina resolution.
        const width = Math.round(Math.min(this.desk.width, Math.max(640, this.fit().w || this.desk.width / 2)));
        this.streamWidth = width;
        const r = await runArgv(this.cfg.node, [this.cfg.cli, "stream", space.name, "--out", this.streamDir, "--seconds", "590", "--width", String(width)], { timeout: 600000 }).catch((e) => ({ code: -1, stderr: String(e) }));
        if (!this.streaming) break;
        if (Date.now() - started < 5000) {
          if (++quickFails >= 3) { this.streaming = false; this.streamFailed = (r.stderr || "").trim().split("\n").pop() || "stream unavailable"; cx.notify(); break; }
        } else quickFails = 0;
      }
    });
  }

  /** Add a frame on top; returns the frame that fell off the bottom, if any. */
  pushFrame(path) {
    this.frames.push(path);
    return this.frames.length > STACK ? this.frames.shift() : null;
  }

  /** Show the newest streamed frame. */
  readStream(cx) {
    if (this.readingStream) return;
    this.readingStream = true;
    cx.spawn(async (cx) => {
      const latest = (await readTextFile(`${this.streamDir}/latest`))?.trim();
      if (latest && latest !== this.streamLatest) {
        this.streamLatest = latest;
        this.pushFrame(`data/paddock/${this.space.name}/stream/${latest}`);
        this.message = "";
        cx.notify();
      }
      this.readingStream = false;
    });
  }

  /** Smooth video: a terminal tab running `paddock watch` (Kitty graphics, drawn natively by Herdr). */
  openVideo() {
    run("tab.new", { name: `paddock: ${this.space.name}`, argv: ["paddock", "watch", this.space.name] });
  }

  openBrowser(cx) {
    if (!this.cfg) { this.message = "run `paddock herdr` again to enable the browser view"; cx.notify(); return; }
    const space = this.space;
    cx.spawn(async () => { await runArgv(this.cfg.node, [this.cfg.cli, "open", space.name]); });
  }

  async loadSpaces() {
    const text = await readTextFile(`${home()}/.config/paddock/spaces.json`);
    try { this.spaces = Object.entries(JSON.parse(text ?? "{}").spaces ?? {}).map(([name, s]) => ({ name, ...s })); }
    catch { this.spaces = []; }
  }

  async choose(space, cx) {
    this.space = space;
    this.message = "";
    try {
      const r = await fetch(`${space.url}/capabilities`, { headers: { authorization: `Bearer ${space.token}` } });
      const c = await r.json();
      if (c?.width && c?.height) this.desk = { width: c.width, height: c.height };
    } catch {}
    await runArgv("mkdir", ["-p", `${appHome()}/data/paddock`]);
    try { this.cfg = JSON.parse((await readTextFile(`${appHome()}/data/paddock/config.json`)) ?? "null"); } catch { this.cfg = null; }
    this.refreshStatus(cx);
    this.startStream(cx);
  }

  tick(cx, force = false) {
    if (!this.space || window()?.visible === false) return;
    if (this.streaming) return this.readStream(cx);
    if (this.busy) return;
    const now = Date.now();
    const active = this.interact || now - this.lastChange < ACTIVE_FOR_MS;
    if (!force && now - this.lastFetch < (active ? FAST_MS : IDLE_MS)) return;
    this.lastFetch = now;
    this.busy = true;
    cx.spawn(async (cx) => {
      const name = `data/paddock/${this.space.name}-${++this.seq}.png`;
      const file = `${appHome()}/${name}`;
      const conf = `${home()}/.config/paddock/curl/${this.space.name}.conf`;
      try {
        const r = await runArgv("curl", ["-sf", "-K", conf, "-o", file, "-w", "%{size_download}", `${this.space.url}/screenshot.png`], { timeout: 5000 });
        if (r.code !== 0) {
          this.message = r.code === 26 || r.code === 37 ? `run \`paddock herdr\` to set up ${this.space.name}` : `cannot reach ${this.space.name}`;
          await runArgv("rm", ["-f", file]);
          cx.notify();
        } else if (Number(r.stdout) === this.lastSize) {
          await runArgv("rm", ["-f", file]); // same size: almost surely the same picture
        } else {
          this.lastChange = Date.now();
          this.lastSize = Number(r.stdout);
          const dropped = this.pushFrame(name);
          this.frameFile = file;
          this.message = "";
          cx.notify();
          if (dropped) await runArgv("rm", ["-f", `${appHome()}/${dropped}`]);
        }
      } catch (e) {
        this.message = String(e?.message ?? e);
        cx.notify();
      }
      this.busy = false;
    });
  }

  refreshStatus(cx) {
    if (!this.space) return;
    const space = this.space;
    cx.spawn(async (cx) => {
      try {
        const r = await fetch(`${space.url}/_paddock/api/status`, { headers: { authorization: `Bearer ${space.token}` } });
        this.status = await r.json();
      } catch { this.status = null; }
      cx.notify();
    });
  }

  send(records, cx) {
    if (!records.length || !this.space) return;
    const space = this.space;
    cx.spawn(async (cx) => {
      try {
        const r = await fetch(`${space.url}/input`, { method: "POST", headers: { authorization: `Bearer ${space.token}`, "content-type": "application/octet-stream" }, body: concat(records) });
        if (!r.ok) { this.message = `input refused (${r.status})`; cx.notify(); }
      } catch { this.message = "input failed"; cx.notify(); }
      // Show the result straight away, then keep polling fast for a moment.
      this.lastSize = -1;
      this.lastChange = Date.now();
      this.tick(cx, true);
    });
  }

  decide(id, approve, cx) {
    const space = this.space;
    cx.spawn(async (cx) => {
      await fetch(`${space.url}/_paddock/api/pair/${encodeURIComponent(id)}/${approve ? "approve" : "deny"}`, { method: "POST", headers: { authorization: `Bearer ${space.token}`, "x-paddock-agent": "person (Herdr)" } });
      this.refreshStatus(cx);
    });
  }

  makeCode(cx) {
    const space = this.space;
    cx.spawn(async (cx) => {
      try {
        const r = await (await fetch(`${space.url}/_paddock/api/codes`, { method: "POST", headers: { authorization: `Bearer ${space.token}`, "content-type": "application/json", "x-paddock-agent": "person (Herdr)" }, body: "{}" })).json();
        this.pairCode = { code: r.code, until: Date.now() + r.expiresIn * 1000, cmd: `paddock join ${space.name}@${new URL(space.url).host} --code ${r.code}` };
      } catch { this.message = "could not make a pairing code"; }
      cx.notify();
    });
  }

  togglePause(cx) {
    const paused = !!this.status?.paused;
    const space = this.space;
    cx.spawn(async (cx) => {
      await fetch(`${space.url}/_paddock/api/${paused ? "resume" : "pause"}`, { method: "POST", headers: { authorization: `Bearer ${space.token}`, "content-type": "application/json" }, body: JSON.stringify({ by: "person (Herdr)" }) });
      this.refreshStatus(cx);
    });
  }

  // ---- input mapping ----------------------------------------------------------

  /** Where the frame is drawn inside the pane, keeping the desktop's aspect ratio. */
  fit() {
    const { width: bw, height: bh } = this.box;
    if (!bw || !bh) return { w: 0, h: 0, x: 0, y: 0 };
    const a = this.desk.width / this.desk.height;
    let w = bw, h = bw / a;
    if (h > bh) { h = bh; w = bh * a; }
    return { w, h, x: (bw - w) / 2, y: (bh - h) / 2 };
  }

  toDesk(e) {
    const p = e.local_position;
    const b = e.bounds;
    if (!p || !b) return null;
    const bw = b.size?.width ?? b.width, bh = b.size?.height ?? b.height;
    if (!bw || !bh) return null;
    return { x: Math.max(0, Math.min(65535, Math.round((p.x / bw) * 65535))), y: Math.max(0, Math.min(65535, Math.round((p.y / bh) * 65535))) };
  }

  onMouse(e, down, cx) {
    if (!this.interact) return;
    if (down) this.h.focus();
    const p = this.toDesk(e);
    if (!p) return;
    const code = { left: 1, middle: 2, right: 3 }[e.button];
    if (!code) return;
    this.send(down ? [rec(3, p), rec(4, { code, ...p })] : [rec(5, { code, ...p })], cx);
  }

  onWheel(e, cx) {
    if (!this.interact) return;
    const p = this.toDesk(e);
    if (!p) return;
    const dy = e.delta_lines?.y ?? e.delta.y / 40;
    const steps = Math.max(-10, Math.min(10, Math.round(dy)));
    if (steps) this.send([rec(6, { code: 0, value: steps * 120, ...p })], cx);
  }

  onKey(e, cx) {
    if (!this.interact) return;
    if (e.keystroke === "ctrl-]") { this.interact = false; cx.notify(); return; }
    const m = e.modifiers;
    // Cmd on the Mac acts as Ctrl on the Linux desktop (cmd-c copies there).
    const ctrl = m.control || m.platform;
    if (e.key_char && !ctrl && !m.alt) {
      this.send([...e.key_char].map((ch) => rec(8, { value: ch.codePointAt(0) })), cx);
      return;
    }
    const code = HID[e.key] ?? letterCode(e.key);
    if (!code) return;
    const mods = [ctrl && MOD.control, m.shift && MOD.shift, m.alt && MOD.alt].filter(Boolean);
    this.send([...mods.map((c) => rec(1, { code: c })), rec(1, { code }), rec(2, { code }), ...mods.reverse().map((c) => rec(2, { code: c }))], cx);
  }

  // ---- view -------------------------------------------------------------------------

  button(id, label, on, onClick, t) {
    return div().id(id).px(10).py(3).rounded(6).border(1).text_size(12)
      .border_color(on ? t.accent : t.border)
      .bg(on ? t.raised : t.surface)
      .text_color(on ? t.foreground : t.muted)
      .hover((s) => s.text_color(t.foreground))
      .on_click(onClick)
      .child(label);
  }

  render(cx) {
    const t = theme();
    if (!this.space) {
      return v_flex().size_full().bg(t.surface).p(16).gap(8).text_size(13).text_color(t.foreground)
        .child(div().font_semibold().child("Paddock spaces"))
        .child(this.spaces.length
          ? v_flex().gap(4).children(this.spaces.map((s) =>
              h_flex().id(`sp-${s.name}`).gap(10).px(8).py(4).rounded(6).hover((x) => x.bg(t.raised))
                .on_click((_e, cx) => { cx.spawn(async (cx) => { await this.choose(s, cx); cx.notify(); }); })
                .child(div().child(s.name)).child(div().text_color(t.dim).child(s.url))))
          : div().text_color(t.muted).child("No spaces on this machine yet. Run `paddock up <space>` or `paddock join`."));
    }
    const st = this.status;
    const agents = st?.agents?.length ?? 0;
    const f = this.fit();
    const header = h_flex().w_full().px(10).py(6).gap(8).items_center().bg(t.surface).border_b(1).border_color(t.border)
      .child(div().font_semibold().text_size(13).text_color(t.foreground).child(this.space.name))
      .child(div().text_size(12).text_color(t.muted).child(`${agents} agent${agents === 1 ? "" : "s"}${st?.leases?.length ? ` · ${st.leases.length} held` : ""}`))
      .when(!!st?.paused, (el) => el.child(div().px(6).rounded(4).bg(t.raised).text_color(t.foreground).text_size(11).child(`paused by ${st.paused.by}`)))
      .child(div().flex_1().text_size(11).text_color(t.dim).truncate().child(this.message || (this.interact ? "Keys and clicks go to the desktop · ctrl-] to stop" : this.streamFailed ? `screenshots (${this.streamFailed})` : "")))
      .child(this.button("interact", this.interact ? "Interacting" : "Interact", this.interact, (_e, cx) => { this.interact = !this.interact; if (this.interact) this.h.focus(); cx.notify(); }, t))
      .child(this.button("live", "Live video", false, () => this.openVideo(), t))
      .child(this.button("browser", "Browser", false, (_e, cx) => this.openBrowser(cx), t))
      .child(this.button("pair", "Pair agent", false, (_e, cx) => this.makeCode(cx), t))
      .child(this.button("pause", st?.paused ? "Resume agents" : "Pause agents", !!st?.paused, (_e, cx) => this.togglePause(cx), t));

    // Agents asking to join: compare the code they show, then let them in.
    const requests = (st?.pending ?? []).map((r) =>
      h_flex().id(`req-${r.id}`).w_full().px(10).py(6).gap(10).items_center().bg(t.raised).border_b(1).border_color(t.border)
        .child(div().text_size(12).text_color(t.foreground).child(`${r.agent}${r.machine ? ` on ${r.machine}` : ""}${r.from ? ` (${r.from})` : ""} wants to join`))
        .child(div().text_size(12).text_color(t.muted).child("code"))
        .child(div().text_size(15).font_semibold().text_color(t.foreground).child(r.code))
        .child(div().flex_1())
        .child(this.button(`ok-${r.id}`, "Approve", true, (_e, cx) => this.decide(r.id, true, cx), t))
        .child(this.button(`no-${r.id}`, "Deny", false, (_e, cx) => this.decide(r.id, false, cx), t)));

    const code = this.pairCode && this.pairCode.until > Date.now() ? this.pairCode : null;
    const codeBar = code ? h_flex().w_full().px(10).py(6).gap(10).items_center().bg(t.raised).border_b(1).border_color(t.border)
      .child(div().text_size(12).text_color(t.muted).child("Pairing code"))
      .child(div().text_size(15).font_semibold().text_color(t.foreground).child(`${code.code.slice(0, 3)} ${code.code.slice(3)}`))
      .child(div().flex_1().text_size(11).text_color(t.dim).truncate().child(`one use, 5 min · ${code.cmd}`))
      .child(this.button("code-x", "Hide", false, (_e, cx) => { this.pairCode = null; cx.notify(); }, t)) : null;

    const desk = div().id("desk").absolute().left(f.x).top(f.y).w(f.w).h(f.h)
      .on_mouse_down("left", (e, cx) => this.onMouse(e, true, cx))
      .on_mouse_up("left", (e, cx) => this.onMouse(e, false, cx))
      .on_mouse_down("right", (e, cx) => this.onMouse(e, true, cx))
      .on_mouse_up("right", (e, cx) => this.onMouse(e, false, cx))
      .on_scroll_wheel((e, cx) => this.onWheel(e, cx))
      .children(this.frames.length
        ? this.frames.map((f) => image(f).absolute().left(0).top(0).size_full())
        : [div().size_full().flex().items_center().justify_center().text_color(t.muted).child("Connecting…")]);

    return v_flex().id("root").size_full().bg(t.canvas)
      .track_focus(this.h).on_key_down((e, cx) => this.onKey(e, cx))
      .child(header)
      .when(!!codeBar, (el) => el.child(codeBar))
      .children(requests)
      .child(div().id("stage").flex_1().relative().overflow_hidden()
        .on_size_change((size, cx) => { this.box = size; cx.notify(); })
        .child(desk));
  }
}

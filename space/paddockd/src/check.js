// `paddock check`: how the space's browser looks to sites. Opens the bot tests
// Ailio's renderer is measured against (infra k8s/apps/ailio-render) in the
// space's own Chrome, reads their verdicts, and reports what a site sees: the
// address and its place, the timezone, languages, the WebGL renderer, the GPU.
//
// It reads each page through CDP in an isolated world (Page.createIsolatedWorld),
// never Runtime.enable and never the page's own world, so the check itself
// leaves nothing a test can see. (Building and testing paddock may use CDP
// directly; agents still use cua-driver.)
import { config } from "./config.js";
import * as identity from "./identity.js";

const base = `http://127.0.0.1:${config.chromeDebugPort}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cdpHttp(path, method = "GET") {
  const r = await fetch(base + path, { method });
  if (!r.ok) throw new Error(`browser: ${r.status}`);
  return path.startsWith("/json/close") ? null : r.json();
}

/** A connection to one tab: send(method, params) → result. */
function attach(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const waiting = new Map();
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      const w = waiting.get(m.id);
      if (!w) return;
      waiting.delete(m.id);
      m.error ? w.reject(new Error(m.error.message)) : w.resolve(m.result);
    };
    ws.onerror = () => reject(new Error("could not attach to the tab"));
    ws.onopen = () => resolve({
      send: (method, params = {}) => new Promise((res, rej) => { const i = ++id; waiting.set(i, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id: i, method, params })); setTimeout(() => { if (waiting.delete(i)) rej(new Error(`${method} timed out`)); }, 30_000); }),
      close: () => ws.close(),
    });
  });
}

/** Evaluate `fn` (a function's source) in an isolated world of the tab's main frame. */
async function evaluate(tab, fn) {
  const { frameTree } = await tab.send("Page.getFrameTree");
  const { executionContextId } = await tab.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "paddock-check", grantUniveralAccess: false });
  const r = await tab.send("Runtime.evaluate", { expression: `(${fn})()`, contextId: executionContextId, returnByValue: true, awaitPromise: true, timeout: 20_000 });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.split("\n")[0] ?? "evaluation failed");
  return r.result.value;
}

/** Open url in a new background tab, wait, read it with fn, close the tab. */
async function readPage(url, fn, { settleMs = 8000, until } = {}) {
  const t = await cdpHttp(`/json/new?${encodeURIComponent(url)}`, "PUT");
  const tab = await attach(t.webSocketDebuggerUrl);
  try {
    const end = Date.now() + settleMs + 20_000;
    await sleep(settleMs);
    let v;
    while (true) {
      try { v = await evaluate(tab, fn); } catch (e) { v = { error: e.message }; }
      if (!until || until(v) || Date.now() > end) return v;
      await sleep(1500);
    }
  } finally {
    tab.close();
    await cdpHttp(`/json/close/${t.id}`).catch(() => {});
  }
}

// ---- what each page is read for (functions run in the page, as source) ---------------------

const SEEN = `async () => {
  const c = document.createElement("canvas");
  const gl = c.getContext("webgl") || c.getContext("experimental-webgl");
  const dbg = gl && gl.getExtension("WEBGL_debug_renderer_info");
  const ua = navigator.userAgentData ? await navigator.userAgentData.getHighEntropyValues(["platform", "platformVersion", "architecture", "fullVersionList"]).catch(() => null) : null;
  // WebRTC: the addresses a page can learn from ICE candidates.
  const rtc = await new Promise((resolve) => {
    try {
      const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.l.google.com:19302" }] });
      const found = [];
      pc.onicecandidate = (e) => { if (e.candidate && e.candidate.candidate) { const p = e.candidate.candidate.split(" "); found.push({ type: p[7], address: p[4], protocol: p[2] }); } };
      pc.createDataChannel("x");
      pc.createOffer().then((o) => pc.setLocalDescription(o));
      setTimeout(() => { pc.close(); resolve(found); }, 3000);
    } catch (e) { resolve({ error: String(e) }); }
  });
  let ip = null;
  try { ip = await (await fetch("https://ipinfo.io/json", { cache: "no-store" })).json(); } catch (e) { ip = { error: String(e) }; }
  return {
    userAgent: navigator.userAgent,
    platform: ua && ua.platform, platformVersion: ua && ua.platformVersion,
    brands: ua && (ua.fullVersionList || []).map((b) => b.brand + " " + b.version),
    webdriver: navigator.webdriver,
    languages: navigator.languages,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    utcOffsetMin: -new Date().getTimezoneOffset(),
    webgl: gl ? { vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR), renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) } : null,
    webgpu: !!navigator.gpu,
    cores: navigator.hardwareConcurrency, memoryGb: navigator.deviceMemory,
    webrtc: rtc,
    screen: screen.width + "x" + screen.height + " @" + devicePixelRatio,
    ip: ip && { address: ip.ip, city: ip.city, region: ip.region, country: ip.country, org: ip.org, timezone: ip.timezone, error: ip.error },
  };
}`;

// bot.sannysoft.com: a table whose result cells are td.passed / td.warn / td.failed.
const SANNYSOFT = `() => {
  const cells = [...document.querySelectorAll("td.passed, td.warn, td.failed")];
  const name = (td) => (td.parentElement && td.parentElement.cells[0] ? td.parentElement.cells[0].innerText.trim() : td.id).slice(0, 60);
  return {
    total: cells.length,
    passed: cells.filter((c) => c.classList.contains("passed")).length,
    warn: cells.filter((c) => c.classList.contains("warn")).map(name),
    failed: cells.filter((c) => c.classList.contains("failed")).map((c) => name(c) + ": " + c.innerText.trim().slice(0, 80)),
  };
}`;

// bot-detector.rebrowser.net: one row per test, each marked with an emoji.
const REBROWSER = `() => {
  const rows = [...document.querySelectorAll("table tr, tr")].map((tr) => [...tr.cells].map((c) => c.innerText.trim()));
  const tests = rows.filter((r) => r.length >= 2 && /[🟢🔴⚪️🟡✅❌]/u.test(r.join(" ")));
  const out = tests.map((r) => ({ test: r.find((c) => /^[a-zA-Z]/.test(c)) || r[0], status: /🔴|❌/u.test(r.join(" ")) ? "detected" : /🟢|✅/u.test(r.join(" ")) ? "ok" : "not run", detail: r.join(" | ").slice(0, 160) }));
  return { tests: out, detected: out.filter((t) => t.status === "detected").map((t) => t.test), text: out.length ? undefined : document.body.innerText.slice(0, 600) };
}`;

// browserscan.net/bot-detection: "Test Results: Normal" or "Robot", with each check below.
const BROWSERSCAN = `() => {
  const text = document.body.innerText;
  const m = text.match(/Test Results?:?\\s*\\n?\\s*(Normal|Robot|Bot|Suspicious)/i);
  const abnormal = [...text.matchAll(/^(.{3,60})\\n\\s*(Abnormal|Robot|Fail(?:ed)?)\\s*$/gim)].map((x) => x[1].trim());
  return { verdict: m ? m[1] : null, abnormal, text: m ? undefined : text.slice(0, 600) };
}`;

const SITES = {
  sannysoft: { url: "https://bot.sannysoft.com/", fn: SANNYSOFT, settleMs: 6000, until: (v) => v?.total > 20 },
  rebrowser: { url: "https://bot-detector.rebrowser.net/", fn: REBROWSER, settleMs: 6000, until: (v) => v?.tests?.length > 0 },
  browserscan: { url: "https://www.browserscan.net/bot-detection", fn: BROWSERSCAN, settleMs: 10_000, until: (v) => !!v?.verdict },
};

/** Where the page says it is, against where the address is. */
function consistency(seen, id) {
  const notes = [];
  if (seen?.ip?.timezone && seen.timezone && seen.ip.timezone !== seen.timezone) {
    const off = (tz) => { try { const d = new Date(); const s = d.toLocaleString("en-US", { timeZone: tz, timeZoneName: "longOffset" }); return s.split("GMT")[1] ?? ""; } catch { return "?"; } };
    notes.push(off(seen.ip.timezone) === off(seen.timezone)
      ? `the address is in ${seen.ip.timezone}; the browser says ${seen.timezone} (same offset, a small tell)`
      : `MISMATCH: the address is in ${seen.ip.timezone} but the browser says ${seen.timezone}: \`paddock set ${config.space} --tz ${seen.ip.timezone}\``);
  }
  if (seen?.webgl?.renderer && /SwiftShader|llvmpipe|softpipe/i.test(seen.webgl.renderer)) notes.push(`WebGL is drawn in software (${seen.webgl.renderer}); some bot detection notices. A GPU: \`paddock up --gpu\` on a machine with one`);
  if (seen?.webdriver) notes.push("navigator.webdriver is true");
  if (seen?.ip?.org && /hosting|cloud|data ?cent|amazon|google|microsoft|digitalocean|ovh|hetzner|linode|oracle/i.test(seen.ip.org)) notes.push(`the address belongs to ${seen.ip.org}, a datacenter; sites that check treat it as one. \`paddock set ${config.space} --exit-node <your home node>\``);
  if (Array.isArray(seen?.webrtc)) {
    const leaked = seen.webrtc.filter((c) => c.address && !c.address.endsWith(".local") && c.address !== seen?.ip?.address && /^\d+\.\d+\.\d+\.\d+$|:/.test(c.address));
    if (id.egress.kind !== "direct" && leaked.length) notes.push(`WebRTC LEAK: a page can see ${[...new Set(leaked.map((c) => c.address))].join(", ")} besides the egress address`);
  }
  return notes;
}

export async function runCheck({ sites } = {}) {
  const want = Array.isArray(sites) && sites.length ? sites.filter((s) => SITES[s]) : Object.keys(SITES);
  const id = identity.describe();
  const started = Date.now();
  const [seen, ...results] = await Promise.all([
    readPage("https://bot.sannysoft.com/", SEEN, { settleMs: 3000 }).catch((e) => ({ error: e.message })),
    ...want.map((k) => readPage(SITES[k].url, SITES[k].fn, SITES[k]).then((v) => [k, v]).catch((e) => [k, { error: e.message }])),
  ]);
  return { space: config.space, identity: id, seen, tests: Object.fromEntries(results), notes: consistency(seen, id), tookMs: Date.now() - started };
}

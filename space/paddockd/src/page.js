// The people's page for a space: the live desktop (screen-relay's viewer in a
// frame) beside who is in the space, what they hold, and what they did.
// All dynamic text goes in through textContent.
export function pageHtml(space) {
  const name = String(space).replace(/[^\w.-]/g, "");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${name} · paddock</title>
<style>
  :root { color-scheme: light dark; --bg:#0f1012; --panel:#17181b; --line:#2a2c31; --fg:#e8e8ea; --dim:#9a9ca3; --accent:#7cc4a4; --warn:#e7b25a; --bad:#e46f6f; }
  @media (prefers-color-scheme: light) { :root { --bg:#f4f4f2; --panel:#ffffff; --line:#e2e2de; --fg:#1b1c1e; --dim:#6b6d72; --accent:#2f8a64; --warn:#a86b00; --bad:#b83a3a; } }
  * { box-sizing: border-box; }
  html, body { margin:0; height:100%; background:var(--bg); color:var(--fg); font:13px/1.45 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  .app { display:grid; grid-template-columns: 1fr 320px; height:100%; }
  .desk { position:relative; min-width:0; }
  .desk iframe { position:absolute; inset:0; width:100%; height:100%; border:0; background:#000; }
  .paused-banner { position:absolute; top:12px; left:50%; transform:translateX(-50%); background:var(--warn); color:#111; padding:6px 14px; border-radius:999px; font-weight:600; display:none; z-index:2; }
  aside { border-left:1px solid var(--line); background:var(--panel); display:flex; flex-direction:column; min-height:0; }
  header { padding:14px 16px 12px; border-bottom:1px solid var(--line); display:flex; align-items:center; gap:10px; }
  header h1 { font-size:15px; margin:0; font-weight:650; letter-spacing:.01em; flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  header small { color:var(--dim); font-weight:400; }
  button { font:inherit; border:1px solid var(--line); background:transparent; color:var(--fg); border-radius:7px; padding:5px 11px; cursor:pointer; }
  button:hover { border-color:var(--dim); }
  button.on { background:var(--warn); color:#111; border-color:var(--warn); }
  section { padding:12px 16px; border-bottom:1px solid var(--line); }
  section h2 { font-size:11px; text-transform:uppercase; letter-spacing:.08em; color:var(--dim); margin:0 0 8px; font-weight:600; }
  ul { list-style:none; margin:0; padding:0; }
  li { padding:3px 0; display:flex; gap:8px; align-items:baseline; }
  .dot { width:7px; height:7px; border-radius:50%; background:var(--accent); flex:none; transform:translateY(-1px); }
  .mono { font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size:12px; }
  .dim { color:var(--dim); }
  .empty { color:var(--dim); font-style:italic; }
  .feed { flex:1; overflow:auto; padding:8px 16px 16px; }
  .ev { padding:6px 0; border-bottom:1px dashed var(--line); }
  .ev:last-child { border-bottom:0; }
  .ev .who { font-weight:600; margin-right:6px; }
  .ev .t { color:var(--dim); font-size:11px; float:right; }
  .ev.bad .what { color:var(--bad); }
  .ev.note .what { color:var(--accent); }
  #requests li { flex-wrap:wrap; }
  .code { font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size:15px; letter-spacing:.12em; font-weight:650; }
  button.ok { background:var(--accent); color:#111; border-color:var(--accent); }
  @media (max-width: 800px) { .app { grid-template-columns: 1fr; grid-template-rows: 60vh 1fr; } aside { border-left:0; border-top:1px solid var(--line); } }
</style>
</head>
<body>
<div class="app">
  <div class="desk">
    <div class="paused-banner" id="banner"></div>
    <iframe src="/" title="Live desktop" allow="clipboard-read; clipboard-write; fullscreen"></iframe>
  </div>
  <aside>
    <header>
      <h1>${name} <small>paddock space</small></h1>
      <button id="pair" title="Make a 6-digit code an agent can join with (one use, 5 minutes)">Pair agent</button>
      <button id="pause" title="Stop agent input so you can take over. Their reads keep working.">Pause agents</button>
    </header>
    <section id="code-box" style="display:none"><h2>Pairing code</h2><div><span class="code" id="code"></span> <span class="dim" id="code-hint"></span></div></section>
    <section id="requests-box" style="display:none"><h2>Wants to join</h2><ul id="requests"></ul></section>
    <section><h2>Agents</h2><ul id="agents"></ul></section>
    <section><h2>Leases</h2><ul id="leases"></ul></section>
    <section style="border-bottom:0;padding-bottom:0"><h2>Activity</h2></section>
    <div class="feed" id="feed"></div>
  </aside>
</div>
<script>
const $ = (id) => document.getElementById(id);
const time = (iso) => new Date(iso).toLocaleTimeString([], { hour:"2-digit", minute:"2-digit", second:"2-digit" });
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = String(text); return e; }
function list(id, items, emptyText, row) {
  const ul = $(id);
  ul.replaceChildren(...(items.length ? items.map(row) : [el("li", "empty", emptyText)]));
}
let paused = null;

function renderPause(p) {
  paused = p;
  $("pause").textContent = p ? "Resume agents" : "Pause agents";
  $("pause").classList.toggle("on", !!p);
  $("banner").style.display = p ? "block" : "none";
  $("banner").textContent = p ? "Agents paused by " + p.by : "";
}
function renderLeases(ls) {
  list("leases", ls, "Nothing held", (l) => { const li = el("li"); li.append(el("span", "mono", l.resource), el("span", "dim", l.agent + " · " + l.expiresIn + "s")); return li; });
}
function renderAgents(as) {
  list("agents", as, "None connected", (a) => { const li = el("li"); li.append(el("span", "dot"), el("span", null, a.agent), el("span", "dim", a.client ?? "")); return li; });
}
function target(a) {
  if (!a) return "";
  const bits = [];
  if (a.url) bits.push(a.url);
  if (a.tab_id) bits.push("tab " + String(a.tab_id).slice(-6));
  else if (a.window_id != null) bits.push("window " + a.window_id);
  if (a.text) bits.push(a.text);
  return bits.length ? " · " + bits.join(" · ") : "";
}
function describe(e) {
  switch (e.kind) {
    case "call": return (e.ok ? "" : "failed: ") + e.tool + target(e.args);
    case "call.refused": return "refused " + e.tool + (e.resource ? " on " + e.resource + " (held by " + e.holder + ")" : " (paused)");
    case "note": return e.text;
    case "agent.joined": return "joined";
    case "agent.left": return "left";
    case "lease.acquired": return "took " + e.resource + (e.note ? " — " + e.note : "");
    case "lease.released": return "released " + e.resource;
    case "lease.expired": return "lease expired on " + e.resource;
    case "space.paused": return "paused agents" + (e.reason ? " — " + e.reason : "");
    case "space.resumed": return "resumed agents";
    case "pair.requested": return "asks to join" + (e.machine ? " from " + e.machine : "") + (e.from ? " (" + e.from + ")" : "") + ", code " + e.code;
    case "pair.approved": return "was let in by " + e.by;
    case "pair.denied": return "was turned away by " + e.by;
    case "pair.code-used": return "joined with a pairing code" + (e.machine ? " from " + e.machine : "") + (e.from ? " (" + e.from + ")" : "");
    case "pair.code-made": return "made a pairing code" + (e.for ? " for " + e.for : "");
    case "pair.wrong-code": return "tried a wrong pairing code" + (e.from ? " from " + e.from : "") + " (" + e.attempt + ")";
    case "pair.codes-cancelled": return "all pairing codes cancelled: " + e.reason;
    case "agent.key.revoked": return "key revoked by " + e.by;
    case "logins.imported": return "imported logins for " + (e.sites ?? []).join(", ");
    case "app.open": return "opened " + e.app + (e.url ? " " + e.url : "");
    case "app.started": return e.app + " started";
    case "app.exited": return e.app + " exited";
    default: return e.kind + (e.error ? ": " + e.error : "");
  }
}
function addEvent(e, top = true) {
  const d = el("div", "ev" + (e.kind === "call.refused" || e.ok === false || e.kind === "error" ? " bad" : "") + (e.kind === "note" ? " note" : ""));
  d.append(el("span", "t", time(e.at)), el("span", "who", e.agent ?? e.app ?? "space"), el("span", "what", describe(e)));
  top ? $("feed").prepend(d) : $("feed").append(d);
  while ($("feed").children.length > 300) $("feed").lastChild.remove();
}

function renderRequests(rs) {
  $("requests-box").style.display = rs.length ? "block" : "none";
  list("requests", rs, "", (r) => {
    const li = el("li");
    const who = el("span", null, r.agent + (r.machine ? " on " + r.machine : "") + (r.from ? " · " + r.from : ""));
    const ok = el("button", "ok", "Approve"), no = el("button", null, "Deny");
    ok.onclick = () => decide(r.id, "approve"); no.onclick = () => decide(r.id, "deny");
    li.append(who, el("span", "dim", "code"), el("span", "code", r.code), ok, no);
    return li;
  });
}
async function decide(id, what) {
  await fetch("/_paddock/api/pair/" + encodeURIComponent(id) + "/" + what, { method: "POST" });
  refresh();
}
async function refresh() {
  const s = await fetch("/_paddock/api/status").then((r) => r.json());
  renderAgents(s.agents); renderLeases(s.leases); renderPause(s.paused); renderRequests(s.pending ?? []);
}
$("pair").onclick = async () => {
  const r = await fetch("/_paddock/api/codes", { method:"POST", headers:{ "content-type":"application/json" }, body:"{}" }).then((x) => x.json());
  $("code-box").style.display = "block";
  $("code").textContent = r.code.slice(0, 3) + " " + r.code.slice(3);
  $("code-hint").textContent = "one use, 5 min · on the agent's machine: paddock join " + r.space + " --code " + r.code;
  setTimeout(() => { $("code-box").style.display = "none"; }, r.expiresIn * 1000);
};
$("pause").onclick = async () => {
  await fetch(paused ? "/_paddock/api/resume" : "/_paddock/api/pause", { method:"POST", headers:{ "content-type":"application/json" }, body: JSON.stringify({ by:"person" }) });
  refresh();
};

(async () => {
  const past = await fetch("/_paddock/api/activity?limit=150").then((r) => r.json());
  for (const e of past.reverse()) addEvent(e, false);
  refresh();
  setInterval(refresh, 4000);
  const es = new EventSource("/_paddock/api/events");
  es.addEventListener("activity", (m) => { const e = JSON.parse(m.data); addEvent(e); if (/^agent\\./.test(e.kind)) refresh(); });
  es.addEventListener("leases", (m) => renderLeases(JSON.parse(m.data)));
  es.addEventListener("pause", (m) => renderPause(JSON.parse(m.data)));
  es.addEventListener("pair", (m) => renderRequests(JSON.parse(m.data)));
})();
</script>
</body>
</html>`;
}

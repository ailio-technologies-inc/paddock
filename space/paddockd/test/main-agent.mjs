// A stand-in "main agent" for the shared-space demo: joins a space, works in
// its own browser tab for a while, leaves notes, then leaves.
// Usage: node test/main-agent.mjs <url> <token> [seconds]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const [url, token, secs = "90"] = process.argv.slice(2);
const transport = new StreamableHTTPClientTransport(new URL("/mcp", url), {
  requestInit: { headers: { authorization: `Bearer ${token}`, "x-paddock-agent": "main-mac" } },
});
const client = new Client({ name: "main-agent", version: "0" });
await client.connect(transport);
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  const t = r.content?.find((c) => c.type === "text")?.text ?? "";
  let d = r.structuredContent; if (!d) { try { d = JSON.parse(t); } catch { d = t; } }
  if (r.isError) console.log(`  ${name} refused/failed: ${t.slice(0, 200)}`);
  return d;
};

const st = await call("paddock_status");
const b = st.apps.find((a) => a.name === "browser");
const pid = b.pid, window_id = b.windows[0].window_id;
await call("paddock_open", { app: "browser", url: "https://example.org/?who=main-mac" });
await call("browser_prepare", { pid, window_id, strategy: { kind: "existing_profile" } });
let s = await call("get_browser_state", { pid, window_id });
const mine = s.tabs.find((t) => t.url.includes("who=main-mac"));
await call("paddock_note", { text: "main-mac: working in example.org tab; please use your own tab" });
const end = Date.now() + Number(secs) * 1000;
let n = 0;
while (Date.now() < end) {
  await call("browser_navigate", { target_id: s.target_id, tab_id: mine.tab_id, url: `https://example.org/?who=main-mac&n=${++n}` });
  s = await call("get_browser_state", { pid, window_id });
  const m = s.tabs.find((t) => t.url.includes("who=main-mac"));
  if (m) Object.assign(mine, m);
  await new Promise((r) => setTimeout(r, 8000));
}
const others = (await call("paddock_status")).agents.map((a) => a.agent);
console.log(`main-mac: ${n} navigations; agents seen in the space at the end: ${others.join(", ")}`);
await call("paddock_note", { text: `main-mac: done after ${n} navigations` });
await transport.terminateSession();
await client.close();

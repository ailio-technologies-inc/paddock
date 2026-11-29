// End-to-end check against a running space: two agents join over MCP, each
// drives its own browser tab, one is refused on the other's tab, and pausing
// refuses input. Usage: node test/two-agents.mjs <url> <token>
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import assert from "node:assert/strict";

const [url, token] = process.argv.slice(2);
if (!url || !token) { console.error("usage: two-agents.mjs <url> <token>"); process.exit(2); }

async function join(agent) {
  const client = new Client({ name: "paddock-test", version: "0" });
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", url), {
    requestInit: { headers: { authorization: `Bearer ${token}`, "x-paddock-agent": agent } },
  });
  await client.connect(transport);
  client.leave = async () => { await transport.terminateSession(); await client.close(); };
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content?.find((c) => c.type === "text")?.text;
    let data = r.structuredContent;
    if (!data && text) { try { data = JSON.parse(text); } catch { data = text; } }
    return { isError: !!r.isError, data, text };
  };
  return { client, call };
}

const step = (s) => console.log(`- ${s}`);
const api = (path, init = {}) => fetch(new URL(path, url), { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) } }).then((r) => r.json());

const a = await join("agent-a");
const b = await join("agent-b");

const tools = (await a.client.listTools()).tools.map((t) => t.name);
assert.ok(tools.includes("paddock_status") && tools.includes("get_browser_state"), "paddock and cua-driver tools are both listed");
step(`tools listed: ${tools.length} (paddock_* plus cua-driver)`);
assert.match(a.client.getInstructions() ?? "", /paddock space/);
step("server instructions include the paddock section");

const status = (await a.call("paddock_status")).data;
const browser = status.apps.find((x) => x.name === "browser");
assert.ok(browser?.running && browser.windows.length, "shared browser is running with a window");
const pid = browser.pid, window_id = browser.windows[0].window_id;
step(`shared browser pid ${pid} window ${window_id}; agents: ${status.agents.map((x) => x.agent).join(", ")}`);

// Each agent opens its own tab.
const openA = await a.call("paddock_open", { app: "browser", url: "https://example.com/?agent=a" });
const openB = await b.call("paddock_open", { app: "browser", url: "https://example.org/?agent=b" });
assert.ok(!openA.isError && !openB.isError, "both tabs opened");

for (const ag of [a, b]) {
  const prep = await ag.call("browser_prepare", { pid, window_id, strategy: { kind: "existing_profile" } });
  assert.ok(!prep.isError, `browser_prepare: ${prep.text}`);
}
const stateA = (await a.call("get_browser_state", { pid, window_id })).data;
assert.equal(stateA.binding_quality, "exact", "agent-a binds exactly");
const tabA = stateA.tabs.find((t) => t.url.includes("agent=a"));
const tabB = stateA.tabs.find((t) => t.url.includes("agent=b"));
assert.ok(tabA && tabB, "both agents' tabs are visible");
step(`bound; agent-a tab ${tabA.tab_id.slice(-6)}, agent-b tab ${tabB.tab_id.slice(-6)}`);

const target_id = stateA.target_id;
const navA = await a.call("browser_navigate", { target_id, tab_id: tabA.tab_id, url: "https://example.com/?agent=a&step=2" });
assert.ok(!navA.isError, `agent-a navigates its tab in the background: ${navA.text?.slice(0, 300)}`);
step("agent-a navigated its own tab");

const stateB = (await b.call("get_browser_state", { pid, window_id })).data;
const tabAforB = stateB.tabs.find((t) => t.url.includes("agent=a"));
// agent-a moves on after agent-b looked: agent-b's view of the tab is now stale.
await a.call("browser_navigate", { target_id, tab_id: tabA.tab_id, url: "https://example.com/?agent=a&step=3" });
const steal = await b.call("browser_navigate", { target_id: stateB.target_id, tab_id: tabAforB.tab_id, url: "https://example.net/" });
assert.ok(steal.isError && /leased by agent-a/.test(steal.text), `agent-b is refused on agent-a's tab: ${steal.text}`);
step(`agent-b refused on agent-a's tab, even with a stale view of it: "${steal.text.split(".")[0]}"`);

const tabBforB = stateB.tabs.find((t) => t.url.includes("agent=b"));
const navB = await b.call("browser_navigate", { target_id: stateB.target_id, tab_id: tabBforB.tab_id, url: "https://example.org/?agent=b&step=2" });
assert.ok(!navB.isError, `agent-b navigates its own tab: ${navB.text?.slice(0, 300)}`);
step("agent-b navigated its own tab at the same time");

await a.call("paddock_note", { text: "test: both agents working in their own tabs" });

await api("/_paddock/api/pause", { method: "POST", body: JSON.stringify({ by: "test-person", reason: "taking over" }) });
const whilePaused = await a.call("browser_navigate", { target_id, tab_id: tabA.tab_id, url: "https://example.com/?paused" });
assert.ok(whilePaused.isError && /paused/.test(whilePaused.text), "input refused while paused");
const readWhilePaused = await a.call("get_browser_state", { pid, window_id });
assert.ok(!readWhilePaused.isError, "reads still work while paused");
await api("/_paddock/api/resume", { method: "POST" });
step("pause refuses input, reads still work, resume restores");

const activity = await api("/_paddock/api/activity?limit=50");
assert.ok(activity.some((e) => e.kind === "call.refused" && e.agent === "agent-b"));
step(`activity log has ${activity.length} recent entries, including the refusal`);

await a.client.leave();
await b.client.leave();
await new Promise((r) => setTimeout(r, 500));
const after = await api("/_paddock/api/status");
assert.equal(after.leases.filter((l) => /agent-[ab]/.test(l.agent)).length, 0, "leases are released when agents leave");
step("leases released when agents disconnected");
console.log("ok");

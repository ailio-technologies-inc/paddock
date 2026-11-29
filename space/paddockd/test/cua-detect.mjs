// Does an agent driving the browser through cua-driver look automated? An agent
// binds a tab with browser_prepare/get_browser_state, navigates it to
// bot-detector.rebrowser.net itself, clicks on the page, and the test reads the
// verdict with paddock_check's reader. Usage: node test/cua-detect.mjs <url> <token>
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
const [url, token, dest = "https://bot-detector.rebrowser.net/"] = process.argv.slice(2);
const client = new Client({ name: "paddock-test", version: "0" });
await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", url), { requestInit: { headers: { authorization: `Bearer ${token}`, "x-paddock-agent": "detect" } } }));
const call = async (name, args = {}) => { const r = await client.callTool({ name, arguments: args }); const text = r.content?.map((c) => c.text ?? "").join("\n"); let data; try { data = r.structuredContent ?? JSON.parse(text); } catch {} return { isError: r.isError, text, data }; };
const st = (await call("paddock_status")).data;
const b = st.apps.find((x) => x.name === "browser");
const pid = b.pid, window_id = b.windows[0].window_id;
const mark = `detect=${Date.now().toString(36)}`;
await call("paddock_open", { app: "browser", url: `https://bot-detector.rebrowser.net/?${mark}` });
await new Promise((r) => setTimeout(r, 3000));
const prep = await call("browser_prepare", { pid, window_id, strategy: { kind: "existing_profile" } });
if (prep.isError) throw new Error(prep.text);
const s1 = (await call("get_browser_state", { pid, window_id })).data;
const tab = s1.tabs.find((t) => t.url.includes(mark));
// Reload it while attached (same site), so the tests run with cua-driver connected.
const nav = await call("browser_navigate", { target_id: s1.target_id, tab_id: tab.tab_id, url: `https://bot-detector.rebrowser.net/?${mark}&reload=1` });
console.log("navigate:", nav.isError ? nav.text.slice(0, 200) : "ok");
await new Promise((r) => setTimeout(r, 4000));
const s2 = (await call("get_browser_state", { pid, window_id, tab_id: tab.tab_id })).data;
console.log("agent read the page:", s2?.tabs?.find((t) => t.tab_id === tab.tab_id)?.title ?? s2?.title ?? "?");
// an agent-style click somewhere harmless on the page
const ref = JSON.stringify(s2).match(/"ref":"([^"]+)"/)?.[1];
if (ref) console.log("click:", (await call("browser_click", { target_id: s2.target_id ?? s1.target_id, tab_id: tab.tab_id, ref })).isError ? "refused" : "ok");
await new Promise((r) => setTimeout(r, 4000));
await client.close();
console.log("TAB", tab.url);

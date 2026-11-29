// Joining without the space token: invites, what an agent key may do, and
// revocation. Usage: node test/pairing.mjs <url> <space token>
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import assert from "node:assert/strict";

const [url, owner] = process.argv.slice(2);
const step = (s) => console.log(`- ${s}`);
const req = (path, { token, method = "GET", body, headers = {} } = {}) =>
  fetch(new URL(path, url), { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined });

// An invite joins at once and names the agent.
const inv = await (await req("/_paddock/api/invites", { token: owner, method: "POST", body: { uses: 1, ttl_s: 120, agent: "invited-test" } })).json();
const joined = await (await req("/_paddock/pair", { method: "POST", body: { agent: "whatever", machine: "test", invite: inv.invite } })).json();
assert.equal(joined.status, "approved");
assert.equal(joined.agent, "invited-test", "the invite's agent name wins");
assert.match(joined.key, /^pdk_/);
const key = joined.key;
step("invite joined at once with its own agent key");

const again = await req("/_paddock/pair", { method: "POST", body: { agent: "x", invite: inv.invite } });
assert.equal(again.status, 403, "a one-use invite cannot be reused");
step("used invite refused");

// What an agent key may and may not do.
assert.equal((await req("/_paddock/api/status", { token: key })).status, 200);
assert.equal((await (await req("/_paddock/api/status", { token: key })).json()).pending, undefined, "agents don't see join requests");
for (const [path, method] of [["/screenshot.png", "GET"], ["/input", "POST"], ["/_paddock/api/pause", "POST"], ["/_paddock/api/invites", "POST"], ["/_paddock/api/cookies", "POST"], ["/_paddock/api/agents", "GET"], ["/_paddock/", "GET"]]) {
  const r = await req(path, { token: key, method });
  assert.equal(r.status, 403, `${method} ${path} is refused for an agent key (got ${r.status})`);
}
step("agent key refused on live view, raw input, pause, invites, logins, keys and the page");
assert.equal((await req("/_paddock/api/status", { token: "pdk_wrong" })).status, 401);
step("unknown key refused");

// The agent key drives the space over MCP, under the invite's name.
const t = new StreamableHTTPClientTransport(new URL("/mcp", url), { requestInit: { headers: { authorization: `Bearer ${key}`, "x-paddock-agent": "impostor" } } });
const c = new Client({ name: "pairing-test", version: "0" });
await c.connect(t);
const st = await c.callTool({ name: "paddock_status", arguments: {} });
const agents = JSON.parse(st.content[0].text).agents.map((a) => a.agent);
assert.ok(agents.includes("invited-test") && !agents.includes("impostor"), `name comes from the key: ${agents}`);
step("MCP works with the agent key, and the key decides the agent's name");

// Revoking the key ends its session and its access.
const keys = (await (await req("/_paddock/api/agents", { token: owner })).json()).keys;
const mine = keys.find((k) => k.name === "invited-test");
assert.equal((await req(`/_paddock/api/agents/${mine.id}`, { token: owner, method: "DELETE" })).status, 200);
assert.equal((await req("/_paddock/api/status", { token: key })).status, 401, "revoked key refused");
let cut = false;
try { const r = await c.callTool({ name: "paddock_status", arguments: {} }); cut = !!r.isError; } catch { cut = true; }
assert.ok(cut, "the open MCP session is closed on revoke");
step("revoked: key refused and its open session closed");
await c.close().catch(() => {});
console.log("ok");

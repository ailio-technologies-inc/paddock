// Joining without the space token: always with a pairing code, what an agent
// key may do, guess limits and revocation. Usage: node test/pairing.mjs <url> <space token>
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import assert from "node:assert/strict";

const [url, owner] = process.argv.slice(2);
const step = (s) => console.log(`- ${s}`);
const req = (path, { token, method = "GET", body, headers = {} } = {}) =>
  fetch(new URL(path, url), { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined });

// Without a code nothing joins: the request waits for a person.
const ask = await (await req("/_paddock/pair", { method: "POST", body: { agent: "no-code", machine: "test" } })).json();
assert.equal(ask.status, "pending", "a request with no code is never approved by itself");
assert.match(ask.code, /^\d{6}$/);
const pending = (await (await req("/_paddock/api/pair", { token: owner })).json()).pending;
const mineReq = pending.find((r) => r.id === ask.id);
assert.ok(mineReq?.from, "the request records where it came from");
assert.equal((await (await req(`/_paddock/pair/${ask.id}?secret=wrong`)).json()).status, "expired", "polling needs the request's secret");
await req(`/_paddock/api/pair/${ask.id}/deny`, { token: owner, method: "POST" });
assert.equal((await (await req(`/_paddock/pair/${ask.id}?secret=${ask.secret}`)).json()).status, "denied");
step(`no code: request waits for a person (from ${mineReq.from}); denied stays denied`);

// A code a person made joins at once, names the agent, and works once.
const made = await (await req("/_paddock/api/codes", { token: owner, method: "POST", body: { agent: "coded-test" } })).json();
assert.match(made.code, /^\d{6}$/);
const joined = await (await req("/_paddock/pair", { method: "POST", body: { agent: "whatever", machine: "test", code: made.code } })).json();
assert.equal(joined.status, "approved");
assert.equal(joined.agent, "coded-test", "the code's agent name wins");
assert.match(joined.key, /^pdk_/);
const key = joined.key;
step("pairing code joined at once with its own agent key");
assert.equal((await req("/_paddock/pair", { method: "POST", body: { agent: "x", code: made.code } })).status, 403, "a code works once");
step("used code refused");

// Five wrong guesses cancel every open code.
const spare = await (await req("/_paddock/api/codes", { token: owner, method: "POST", body: {} })).json();
for (let i = 0; i < 5; i++) {
  const guess = String((Number(spare.code) + 1 + i) % 1_000_000).padStart(6, "0");
  assert.equal((await req("/_paddock/pair", { method: "POST", body: { agent: "guesser", code: guess } })).status, 403);
}
assert.equal((await req("/_paddock/pair", { method: "POST", body: { agent: "late", code: spare.code } })).status, 403, "a real code is cancelled after 5 wrong guesses");
step("5 wrong guesses cancelled the open codes");

// What an agent key may and may not do.
assert.equal((await req("/_paddock/api/status", { token: key })).status, 200);
assert.equal((await (await req("/_paddock/api/status", { token: key })).json()).pending, undefined, "agents don't see join requests");
for (const [path, method] of [["/screenshot.png", "GET"], ["/input", "POST"], ["/_paddock/api/pause", "POST"], ["/_paddock/api/codes", "POST"], ["/_paddock/api/cookies", "POST"], ["/_paddock/api/agents", "GET"], ["/_paddock/", "GET"]]) {
  const r = await req(path, { token: key, method });
  assert.equal(r.status, 403, `${method} ${path} is refused for an agent key (got ${r.status})`);
}
step("agent key refused on live view, raw input, pause, pairing codes, logins, keys and the page");
assert.equal((await req("/_paddock/api/status", { token: "pdk_wrong" })).status, 401);
step("unknown key refused");

// The agent key drives the space over MCP, under the code's name.
const t = new StreamableHTTPClientTransport(new URL("/mcp", url), { requestInit: { headers: { authorization: `Bearer ${key}`, "x-paddock-agent": "impostor" } } });
const c = new Client({ name: "pairing-test", version: "0" });
await c.connect(t);
const st = await c.callTool({ name: "paddock_status", arguments: {} });
const agents = JSON.parse(st.content[0].text).agents.map((a) => a.agent);
assert.ok(agents.includes("coded-test") && !agents.includes("impostor"), `name comes from the key: ${agents}`);
step("MCP works with the agent key, and the key decides the agent's name");

// Revoking the key ends its session and its access.
const keys = (await (await req("/_paddock/api/agents", { token: owner })).json()).keys;
const mine = keys.find((k) => k.name === "coded-test");
assert.equal((await req(`/_paddock/api/agents/${mine.id}`, { token: owner, method: "DELETE" })).status, 200);
assert.equal((await req("/_paddock/api/status", { token: key })).status, 401, "revoked key refused");
let cut = false;
try { const r = await c.callTool({ name: "paddock_status", arguments: {} }); cut = !!r.isError; } catch { cut = true; }
assert.ok(cut, "the open MCP session is closed on revoke");
step("revoked: key refused and its open session closed");
await c.close().catch(() => {});
console.log("ok");

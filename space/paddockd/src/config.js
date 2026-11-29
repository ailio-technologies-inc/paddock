import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { join } from "node:path";

const data = process.env.PADDOCK_DATA ?? "/data";
const run = process.env.PADDOCK_RUN ?? "/tmp/paddock";
const state = join(data, "paddock");
mkdirSync(state, { recursive: true });

function loadToken() {
  if (process.env.PADDOCK_TOKEN) return process.env.PADDOCK_TOKEN;
  const file = join(state, "token");
  if (!existsSync(file)) {
    writeFileSync(file, randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
  }
  chmodSync(file, 0o600);
  return readFileSync(file, "utf8").trim();
}

/** The desktop session's environment (DISPLAY, XAUTHORITY, D-Bus, XDG dirs), written by the entrypoint. */
function loadSessionEnv() {
  const env = {};
  const file = join(run, "session.env");
  if (!existsSync(file)) return env;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^export ([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (m) env[m[1]] = JSON.parse(m[2]);
  }
  return env;
}

export const config = {
  space: process.env.PADDOCK_SPACE ?? "default",
  port: Number(process.env.PADDOCK_PORT ?? 7700),
  data,
  run,
  state,
  token: loadToken(),
  sessionEnv: loadSessionEnv(),
  cuaSocket: join(run, "cua.sock"),
  relay: { host: "127.0.0.1", port: Number(process.env.SCREEN_RELAY_PORT ?? 8080) },
  chromeDebugPort: 9222,
};

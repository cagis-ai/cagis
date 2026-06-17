// End-to-end smoke test of the broker HTTP path the hook uses — no Slack.
// Starts the real server with a fake channel that auto-approves, then exercises
// /healthz, the auth gate, and a full request->resolve->response round-trip.
import { ApprovalEngine } from "../src/engine.ts";
import { startServer } from "../src/server.ts";

function fail(msg) {
  console.error("FAIL:", msg);
  process.exit(1);
}
const iso = () => new Date().toISOString();
const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;

const engine = new ApprovalEngine();
const seen = [];
const fakeChannel = {
  name: "fake",
  async start() {},
  async present(req) {
    seen.push(req);
    setTimeout(() => engine.resolve(req.id, { decision: "allow", by: "slack:tester", at: iso(), reason: "ok" }), 120);
  },
  async settle() {},
};
engine.setChannels([fakeChannel]);

const server = startServer(
  { host: "127.0.0.1", port: PORT, brokerToken: "secret", defaultTimeoutMs: 5000, minTimeoutMs: 1000, maxTimeoutMs: 10000 },
  engine,
);

await new Promise((r) => setTimeout(r, 200));

// health
const health = await (await fetch(`${BASE}/healthz`)).json();
if (!health.ok) fail("healthz not ok");

// auth gate
const unauth = await fetch(`${BASE}/v1/approvals`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
if (unauth.status !== 401) fail(`expected 401 without token, got ${unauth.status}`);

// full round-trip
const res = await fetch(`${BASE}/v1/approvals`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-broker-token": "secret" },
  body: JSON.stringify({ source: "test", tool_name: "Bash", summary: "run", subject: "touch x", risk: "low" }),
});
const data = await res.json();
if (data.decision !== "allow" || data.decided_by !== "slack:tester") fail(`unexpected outcome ${JSON.stringify(data)}`);
if (seen.length !== 1 || seen[0].subject !== "touch x") fail("present() not called with the request");

console.log("BROKER SMOKE OK", JSON.stringify(data));
server.close();
process.exit(0);

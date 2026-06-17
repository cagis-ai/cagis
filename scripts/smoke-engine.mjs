// Smoke test for the approval engine — no Slack needed.
// Verifies: (1) a channel decision resolves the pending request, and
//           (2) no decision before timeout resolves to a system 'deny'.
import { ApprovalEngine } from "../src/engine.ts";

function fail(msg) {
  console.error("FAIL:", msg);
  process.exit(1);
}

const iso = () => new Date().toISOString();
const engine = new ApprovalEngine();
const events = [];

// Case 1: channel approves shortly after present()
const approving = {
  name: "approving",
  async start() {},
  async present(req) {
    events.push(["present", req.id]);
    setTimeout(() => engine.resolve(req.id, { decision: "allow", by: "test", at: iso(), reason: "auto" }), 10);
  },
  async settle(id, outcome) {
    events.push(["settle", id, outcome.decision]);
  },
};
engine.setChannels([approving]);
const o1 = await engine.request({
  id: "case1", source: "test", toolName: "Bash", summary: "x", risk: "low", createdAt: iso(), timeoutMs: 5000,
});
if (o1.decision !== "allow" || o1.by !== "test") fail(`case1 expected allow/test, got ${o1.decision}/${o1.by}`);
if (!events.some((e) => e[0] === "settle" && e[1] === "case1")) fail("case1 settle() not called on channel");

// Case 2: nobody responds -> timeout -> system deny
const silent = { name: "silent", async start() {}, async present() {}, async settle() {} };
engine.setChannels([silent]);
const o2 = await engine.request({
  id: "case2", source: "test", toolName: "Bash", summary: "x", risk: "high", createdAt: iso(), timeoutMs: 40,
});
if (o2.decision !== "deny" || o2.by !== "system") fail(`case2 expected deny/system, got ${o2.decision}/${o2.by}`);

// Case 3: resolving an unknown/settled id returns false
if (engine.resolve("nope", { decision: "allow", at: iso() }) !== false) fail("case3 expected false for unknown id");

console.log("ENGINE SMOKE OK", JSON.stringify(events));

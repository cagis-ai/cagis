// Unit tests for the Cowork Compliance-API session poller (dist/connectors/cowork-sessions.poller.js):
// pure transforms + the security-critical per-user exclusion predicate + the remote fail-closed guard.
// The live Anthropic fetch is NOT exercised here (needs a real Enterprise Compliance Access Key); these
// lock in the logic that decides WHO is captured and how a transcript turn is rendered/redacted-ready.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mapCoworkSession,
  renderTurnText,
  coworkWindow,
  localSessionAllowed,
  remoteSessionAllowed,
  fetchCoworkSessions,
} from "../dist/connectors/cowork-sessions.poller.js";

test("mapCoworkSession extracts id/actor/surface; email lowercased", () => {
  const m = mapCoworkSession({
    id: "clls_abc",
    user: { id: "user_123", email_address: "Dev@Astrolabs.com" },
    product_surface: "cowork",
    created_at: "2026-09-01T10:00:00Z",
  });
  assert.equal(m.sessionId, "clls_abc");
  assert.equal(m.actorUserId, "user_123");
  assert.equal(m.actorEmail, "dev@astrolabs.com");
  assert.equal(m.productSurface, "cowork");
  assert.ok(m.createdAt instanceof Date);
});

test("mapCoworkSession tolerates a missing/absent user (fail-safe nulls)", () => {
  const m = mapCoworkSession({ id: "clls_x" });
  assert.equal(m.sessionId, "clls_x");
  assert.equal(m.actorEmail, null);
  assert.equal(m.actorUserId, null);
});

test("renderTurnText renders role + text, tool_use input, and tool_result text", () => {
  const user = renderTurnText({ role: "user", content: [{ type: "text", text: "fix the auth test" }] });
  assert.match(user, /^user:/);
  assert.match(user, /fix the auth test/);
  const asst = renderTurnText({
    role: "assistant",
    content: [
      { type: "text", text: "running it" },
      { type: "tool_use", name: "bash", input: { cmd: "pytest" } },
    ],
  });
  assert.match(asst, /^assistant:/);
  assert.match(asst, /tool_use bash/);
  assert.match(asst, /pytest/);
  const tr = renderTurnText({ role: "user", content: [{ type: "tool_result", content: [{ type: "text", text: "1 passed" }] }] });
  assert.match(tr, /tool_result/);
  assert.match(tr, /1 passed/);
});

test("renderTurnText is bounded (never returns an unbounded body)", () => {
  const big = "x".repeat(3_000_000);
  const t = renderTurnText({ role: "user", content: [{ type: "text", text: big }] });
  assert.ok(t.length <= 1_000_000 + 16, `bounded (got ${t.length})`);
});

test("renderTurnText captures a BARE-STRING content message (not just block arrays) so no prompt is lost", () => {
  // Anthropic messages commonly carry content as a plain string; that turn must still be captured + scannable.
  const t = renderTurnText({ role: "user", content: "here is my prod key AKIAIOSFODNN7EXAMPLE" });
  assert.match(t, /^user:/);
  assert.match(t, /AKIAIOSFODNN7EXAMPLE/, "string content is preserved for DLP scanning");
});

test("renderTurnText returns '' for a message with no renderable content (so the caller skips it)", () => {
  assert.equal(renderTurnText({ role: "user", content: [] }), "");
  assert.equal(renderTurnText({ role: "assistant", content: "" }), "");
  assert.equal(renderTurnText({ role: "user" }), "");
});

test("remoteSessionAllowed: only actors in the enabled allow-list pass; unknown/absent id fails closed", () => {
  const allow = new Set(["user_dev", "user_eng"]);
  assert.equal(remoteSessionAllowed("user_dev", allow), true);
  assert.equal(remoteSessionAllowed("user_ceo", allow), false, "CEO (not in allow-list) is dropped even if returned");
  assert.equal(remoteSessionAllowed(null, allow), false);
  assert.equal(remoteSessionAllowed("", allow), false);
});

test("coworkWindow: fresh pulls ~30d; incremental overlaps a few minutes before last sync", () => {
  const fresh = coworkWindow(null);
  assert.ok(typeof fresh.sinceISO === "string" && fresh.end instanceof Date);
  const last = new Date("2026-09-10T12:00:00Z");
  const inc = coworkWindow(last);
  // since must be a few minutes BEFORE lastSync (doc guidance: never set the bound to the exact prior time)
  assert.ok(new Date(inc.sinceISO).getTime() < last.getTime(), "incremental since is before lastSync");
  assert.ok(last.getTime() - new Date(inc.sinceISO).getTime() >= 60_000, "at least a minute of overlap");
});

// --- The CEO-exclusion predicate (local sessions have no server-side user filter → drop-before-store) ---
test("localSessionAllowed: fail-closed on unknown actor; excludes disabled + non-enabled (the CEO)", () => {
  const enabled = new Set(["dev@astrolabs.com", "eng@astrolabs.com"]);
  const disabled = new Set(["ceo@astrolabs.com"]);
  // enabled employee → captured
  assert.equal(localSessionAllowed("dev@astrolabs.com", enabled, disabled), true);
  // explicitly disabled (CEO opted out) → never stored
  assert.equal(localSessionAllowed("ceo@astrolabs.com", enabled, disabled), false);
  // not in the enabled set at all → fail-closed drop
  assert.equal(localSessionAllowed("contractor@vendor.com", enabled, disabled), false);
  // unresolvable actor → fail-closed drop (never store an unattributable local transcript)
  assert.equal(localSessionAllowed(null, enabled, disabled), false);
  assert.equal(localSessionAllowed("", enabled, disabled), false);
});

test("fetchCoworkSessions REFUSES a remote pull with an empty user allow-list (fail-closed — would leak the CEO)", async () => {
  await assert.rejects(
    () => fetchCoworkSessions("sk-ant-api01-x", undefined, { scope: "remote", userIds: [] }),
    /allow-list|refus/i,
    "remote fetch with no user_ids[] must throw, never fetch everyone",
  );
});

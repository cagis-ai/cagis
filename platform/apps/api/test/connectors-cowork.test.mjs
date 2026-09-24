// Unit test for the Cowork ingestion WIRING in ConnectorsService.syncCoworkTranscripts — the code that
// APPLIES the per-user exclusion (not just the pure predicates). Constructs the service with fake models +
// a fake DlpService and STUBBED poller deps, then asserts storeBody is invoked ONLY for enabled employees'
// sessions and NEVER for an excluded (CEO, hosted_visibility=false) or unresolvable actor — across both the
// remote (belt-and-suspenders) and local (drop-before-store) paths. Deterministic, no network. This fails
// if either guard is removed/inverted (which the pure-predicate tests alone would not catch).
import { test } from "node:test";
import assert from "node:assert/strict";
import { ConnectorsService } from "../dist/connectors/connectors.service.js";

// Employees: dev is enabled (hosted_visibility absent = on); the CEO explicitly disabled it.
const USERS = [
  { email: "dev@astrolabs.com", capabilities: {} },
  { email: "ceo@astrolabs.com", capabilities: { hosted_visibility: false } },
];

function makeService(stored, opts = {}) {
  const orgs = { findByPk: async () => ({ capabilities: {} }) }; // org-level hosted_visibility on
  const users = { findAll: async () => USERS };
  const dlp = {
    getCoworkPolicy: async () => ({ enabled: true, retentionDays: 30, captureLocal: opts.captureLocal !== false }),
    allDetectorRx: async () => [],
    emailAllowlistRx: async () => null,
    purgeExpiredBodies: async () => 0,
    storeBody: async (orgId, userEmail, surface, text, _hits, _dets, retentionDays, extId, sessionId) => {
      stored.push({ orgId, userEmail, surface, text, retentionDays, extId, sessionId });
    },
  };
  // ConnectorsService ctor: (connectors, events, compliance, ccDays, engagement, userActivity, orgs, users, dlp)
  return new ConnectorsService({}, {}, {}, {}, {}, {}, orgs, users, dlp);
}

// The API RETURNS the CEO too (as if it ignored the user_ids[] filter) to prove the in-memory guard drops it.
function makeDeps() {
  return {
    resolveOrgMembers: async () => ({ "dev@astrolabs.com": "user_dev", "ceo@astrolabs.com": "user_ceo" }),
    fetchCoworkSessions: async (_k, _b, o) =>
      o.scope === "remote"
        ? [
            { id: "cse_dev", user: { id: "user_dev", email_address: "dev@astrolabs.com" } },
            { id: "cse_ceo", user: { id: "user_ceo", email_address: "ceo@astrolabs.com" } },
          ]
        : [
            { id: "clls_dev", user: { id: "user_dev", email_address: "dev@astrolabs.com" } },
            { id: "clls_ceo", user: { id: "user_ceo", email_address: "ceo@astrolabs.com" } },
            { id: "clls_ext", user: { id: "user_x", email_address: "contractor@vendor.com" } },
          ],
    fetchSessionMessages: async (_k, _b, _scope, sessionId) => [{ id: "m1", role: "user", content: `hi from ${sessionId}` }],
  };
}

test("syncCoworkTranscripts stores ONLY enabled employees' sessions — never the CEO or an unresolvable actor", async () => {
  const stored = [];
  const svc = makeService(stored);
  const res = await svc.syncCoworkTranscripts("org1", { lastSyncAt: null }, { apiKey: "sk-ant-api01-x" }, false, makeDeps());

  const sessionIds = stored.map((s) => s.sessionId).sort();
  // dev's remote + local sessions only. CEO (remote cse_ceo + local clls_ceo) and the unresolvable
  // contractor (clls_ext) are excluded on BOTH paths.
  assert.deepEqual(sessionIds, ["clls_dev", "cse_dev"], "captured exactly the enabled employee's remote+local sessions");
  assert.ok(!sessionIds.includes("cse_ceo"), "CEO cloud session never stored (remote belt-and-suspenders)");
  assert.ok(!sessionIds.includes("clls_ceo"), "CEO desktop session never stored (local drop-before-store)");
  assert.ok(!sessionIds.includes("clls_ext"), "unresolvable actor never stored (fail-closed)");
  // content flows through (Fix: bare-string content is captured) and surfaces are namespaced
  assert.ok(stored.every((s) => /hi from/.test(s.text)), "transcript text captured (string content preserved)");
  assert.ok(stored.some((s) => s.surface === "cowork:remote") && stored.some((s) => s.surface === "cowork:local"));
  assert.equal(res.summary.sessions, 2);
});

test("captureLocal=false skips desktop sessions entirely (only remote cloud sessions captured)", async () => {
  const stored = [];
  const svc = makeService(stored, { captureLocal: false });
  await svc.syncCoworkTranscripts("org1", { lastSyncAt: null }, { apiKey: "k" }, false, makeDeps());
  assert.deepEqual(stored.map((s) => s.sessionId), ["cse_dev"], "only the enabled employee's remote session");
});

test("fail-closed: no enabled employees → throws, nothing stored", async () => {
  const stored = [];
  const orgs = { findByPk: async () => ({ capabilities: { hosted_visibility: false } }) }; // org-level OFF
  const users = { findAll: async () => USERS };
  const dlp = { getCoworkPolicy: async () => ({ enabled: true, retentionDays: 30, captureLocal: true }), allDetectorRx: async () => [], emailAllowlistRx: async () => null, purgeExpiredBodies: async () => 0, storeBody: async () => stored.push(1) };
  const svc = new ConnectorsService({}, {}, {}, {}, {}, {}, orgs, users, dlp);
  await assert.rejects(() => svc.syncCoworkTranscripts("org1", { lastSyncAt: null }, { apiKey: "k" }, false, makeDeps()), /Hosted visibility/i);
  assert.equal(stored.length, 0, "nothing stored when the org disabled hosted visibility");
});

test("fail-closed: capture disabled by policy → throws before any fetch/store", async () => {
  const stored = [];
  const orgs = { findByPk: async () => ({ capabilities: {} }) };
  const users = { findAll: async () => USERS };
  const dlp = { getCoworkPolicy: async () => ({ enabled: false, retentionDays: 30, captureLocal: true }), allDetectorRx: async () => [], emailAllowlistRx: async () => null, purgeExpiredBodies: async () => 0, storeBody: async () => stored.push(1) };
  const svc = new ConnectorsService({}, {}, {}, {}, {}, {}, orgs, users, dlp);
  await assert.rejects(() => svc.syncCoworkTranscripts("org1", { lastSyncAt: null }, { apiKey: "k" }, false, makeDeps()), /disabled/i);
  assert.equal(stored.length, 0);
});

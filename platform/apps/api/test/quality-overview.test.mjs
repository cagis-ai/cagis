// Unit tests for buildOverview — the pure transform from raw SQL aggregate rows to the scored quality
// overview (dist/quality/quality.service.js). Deterministic; no DB. Locks in the 0-100 scoring, the
// null-when-no-data behavior, and coercion of Postgres bigint strings.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildOverview } from "../dist/quality/quality.service.js";

const W = { days: 30, since: "2026-08-25T00:00:00.000Z" };

test("empty data → scores are null/empty, never a misleading zero", () => {
  const o = buildOverview(W, { sessions: 0, clean: 0, denials: 0, errors: 0 }, [], { accepted: 0, rejected: 0 });
  assert.equal(o.sessionHealth.sessions, 0);
  assert.equal(o.sessionHealth.score, null);
  assert.equal(o.sessionHealth.cleanRate, null);
  assert.equal(o.sessionHealth.avgDenialsPerSession, 0);
  assert.deepEqual(o.assetReliability, []);
  assert.deepEqual(o.agentAcceptance, { available: false });
});

test("session health = % clean sessions; averages per session", () => {
  const o = buildOverview(W, { sessions: 10, clean: 7, denials: 5, errors: 3 }, [], null);
  assert.equal(o.sessionHealth.score, 70, "7/10 clean → 70");
  assert.equal(o.sessionHealth.cleanRate, 0.7);
  assert.equal(o.sessionHealth.avgDenialsPerSession, 0.5);
  assert.equal(o.sessionHealth.avgErrorsPerSession, 0.3);
});

test("asset reliability = 100*(1 - errorSessions/sessions) per asset, order preserved", () => {
  const o = buildOverview(W, { sessions: 4 }, [
    { kind: "skill", name: "flaky", sessions: 4, error_sessions: 3 },
    { kind: "mcp", name: "solid", sessions: 4, error_sessions: 0 },
  ], null);
  assert.equal(o.assetReliability[0].name, "flaky");
  assert.equal(o.assetReliability[0].errorRate, 0.75);
  assert.equal(o.assetReliability[0].score, 25);
  assert.equal(o.assetReliability[1].score, 100, "no error sessions → 100");
});

test("no error signal in the window → asset reliability is UNMEASURED (null), not a misleading 100%", () => {
  // The real-world failure the user hit: skills/plugins were used (72 sessions) but tool_outcomes is empty
  // org-wide (the tool-error beacon isn't reporting), so every asset would score a misleading 100%. When
  // there is no error signal at all, reliability is unmeasured — null, never a perfect-looking score.
  const o = buildOverview(W, { sessions: 72, clean: 72, denials: 0, errors: 0 }, [
    { kind: "skill", name: "a", sessions: 40, error_sessions: 0 },
    { kind: "mcp", name: "b", sessions: 32, error_sessions: 0 },
  ], null);
  assert.equal(o.errorSignal, false, "flag: no tool-error signal to score assets against");
  assert.equal(o.assetReliability[0].score, null, "unmeasured → null, never 100 when there's no signal");
  assert.equal(o.assetReliability[0].measured, false);
  assert.equal(o.assetReliability[1].score, null);
});

test("presence of ANY error signal (a session error or an asset error-session) → assets are scored", () => {
  // Signal can come from session health (errors>0) even if this asset had none — then a clean asset is a
  // real 100, not an unmeasured null.
  const o = buildOverview(W, { sessions: 10, clean: 8, denials: 0, errors: 2 }, [
    { kind: "skill", name: "clean", sessions: 5, error_sessions: 0 },
  ], null);
  assert.equal(o.errorSignal, true);
  assert.equal(o.assetReliability[0].score, 100, "real 100: there was error signal, this asset just had none");
  assert.equal(o.assetReliability[0].measured, true);
});

test("agent acceptance = accepted/(accepted+rejected); unavailable when no cc_analytics", () => {
  const on = buildOverview(W, { sessions: 1, clean: 1 }, [], { accepted: 80, rejected: 20 });
  assert.deepEqual(on.agentAcceptance, { available: true, accepted: 80, rejected: 20, rate: 0.8, score: 80 });
  const off = buildOverview(W, { sessions: 1, clean: 1 }, [], { accepted: 0, rejected: 0 });
  assert.equal(off.agentAcceptance.available, false);
});

test("coerces Postgres bigint strings (count(*) comes back as text)", () => {
  const o = buildOverview(W, { sessions: "10", clean: "9", denials: "1", errors: "0" }, [
    { kind: "skill", name: "s", sessions: "5", error_sessions: "1" },
  ], { accepted: "3", rejected: "1" });
  assert.equal(o.sessionHealth.score, 90);
  assert.equal(o.assetReliability[0].score, 80);
  assert.equal(o.agentAcceptance.score, 75);
});

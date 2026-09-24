// Unit tests for the ROI/value transform (dist/quality/roi.js) — pure, deterministic. Locks in the honest
// framing: headline numbers are real counts; the hours estimate is directional (real counts × explicit
// assumptions); an unavailable signal stays null (never a fabricated zero); savings are never invented; and
// — critically — only genuinely MACHINE-RESOLVED events (auto-block + auto-redaction) are monetized, never
// human-routed escalations or report-only detections.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRoi, DEFAULT_ROI_ASSUMPTIONS } from "../dist/quality/roi.js";

const W = { days: 30, since: "2026-08-25T00:00:00Z" };

test("headline: real counts + session-health trend vs the prior window", () => {
  const cur = { sessions: 100, cleanSessions: 80, errorSessions: 15, deniedActions: 12, escalatedActions: 4, dlpDetections: 20, dlpRedactions: 9, threats: 2, prs: 20, reviewedPrs: 15, coderabbitPrs: 18 };
  const prev = { sessions: 100, cleanSessions: 70, errorSessions: 25 };
  const r = buildRoi(W, cur, prev);
  assert.equal(r.headline.sessionHealth, 80);
  assert.equal(r.headline.sessionHealthTrendPts, 10);
  assert.equal(r.headline.deniedActions, 12);
  assert.equal(r.headline.escalatedActions, 4);
  assert.equal(r.headline.dlpDetections, 20);  // all caught
  assert.equal(r.headline.dlpRedactions, 9);   // auto-redacted subset
  assert.equal(r.headline.reviewCoveragePct, 75);
  assert.equal(r.headline.aiReviewCoveragePct, 90);
});

test("estimatedValue: monetizes ONLY auto-handled events (denied + auto-redacted), directional, carries assumptions", () => {
  const cur = { sessions: 100, cleanSessions: 80, errorSessions: 15, deniedActions: 12, escalatedActions: 4, dlpDetections: 20, dlpRedactions: 9, threats: 2 };
  const prev = { sessions: 100, cleanSessions: 70, errorSessions: 25 };
  const r = buildRoi(W, cur, prev);
  assert.equal(r.estimatedValue.autoHandledEvents, 21);        // 12 denied + 9 redacted — NOT escalations/detections/threats
  assert.equal(r.estimatedValue.estGovernanceHoursSaved, 1.8); // round1(21 × 5 / 60)
  assert.equal(r.estimatedValue.reworkSessionsAvoided, 10);    // 25% → 15% error rate over 100 sessions
  assert.equal(r.estimatedValue.estReworkHoursAvoided, 3.3);
  assert.equal(r.estimatedValue.estTotalHoursSaved, 5.1);
  assert.equal(r.estimatedValue.directional, true);
  assert.deepEqual(r.estimatedValue.assumptions, DEFAULT_ROI_ASSUMPTIONS);
});

test("NO over-claim: human-routed escalations and report-only detections never inflate the hours estimate", () => {
  // 200 escalations (human-routed), 400 detections caught but NONE auto-redacted, 50 threats flagged.
  const cur = { sessions: 10, cleanSessions: 10, errorSessions: 0, deniedActions: 0, escalatedActions: 200, dlpDetections: 400, dlpRedactions: 0, threats: 50 };
  const r = buildRoi(W, cur, {});
  assert.equal(r.estimatedValue.autoHandledEvents, 0, "nothing was machine-resolved");
  assert.equal(r.estimatedValue.estGovernanceHoursSaved, 0, "no triage-avoided hours credited");
  // …but the real facts are still surfaced in the headline, unchanged.
  assert.equal(r.headline.escalatedActions, 200);
  assert.equal(r.headline.dlpDetections, 400);
  assert.equal(r.headline.threats, 50);
});

test("unavailable signals stay null (never a fabricated zero); no PRs → null coverage", () => {
  const cur = { sessions: 50, cleanSessions: 50, errorSessions: 0, deniedActions: 3, escalatedActions: 0, dlpDetections: null, dlpRedactions: 0, threats: null, prs: 0 };
  const r = buildRoi(W, cur, {});
  assert.equal(r.headline.dlpDetections, null);
  assert.equal(r.headline.threats, null);
  assert.equal(r.headline.reviewCoveragePct, null);
  assert.equal(r.estimatedValue.autoHandledEvents, 3); // only the real auto-blocked count
});

test("no invented savings: worse (or absent-prior) quality yields 0 rework avoided, health trend null", () => {
  const cur = { sessions: 100, cleanSessions: 60, errorSessions: 30 };
  const worse = buildRoi(W, cur, { sessions: 100, cleanSessions: 90, errorSessions: 5 });
  assert.equal(worse.estimatedValue.reworkSessionsAvoided, 0);
  assert.equal(worse.headline.sessionHealthTrendPts, -30);

  const noPrior = buildRoi(W, cur, {});
  assert.equal(noPrior.estimatedValue.reworkSessionsAvoided, 0);
  assert.equal(noPrior.headline.sessionHealthTrendPts, null);
});

test("custom assumptions flow through", () => {
  const r = buildRoi(W, { sessions: 10, cleanSessions: 10, errorSessions: 0, deniedActions: 60, escalatedActions: 0, dlpRedactions: 0 }, {}, { minutesPerAutoHandledEvent: 10, minutesPerReworkSession: 30 });
  assert.equal(r.estimatedValue.estGovernanceHoursSaved, 10); // 60 × 10 / 60
  assert.equal(r.estimatedValue.assumptions.minutesPerAutoHandledEvent, 10);
});

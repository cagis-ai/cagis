// Unit tests for the ROI/value transform (dist/quality/roi.js) — pure, deterministic. Locks in the honest
// framing: headline numbers are real counts; the hours estimate is directional (real counts × explicit
// assumptions); an unavailable signal stays null (never a fabricated zero); savings are never invented when
// quality didn't actually improve.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRoi, DEFAULT_ROI_ASSUMPTIONS } from "../dist/quality/roi.js";

const W = { days: 30, since: "2026-08-25T00:00:00Z" };

test("headline: real counts + session-health trend vs the prior window", () => {
  const cur = { sessions: 100, cleanSessions: 80, errorSessions: 15, deniedActions: 12, escalatedActions: 4, dlpRedactions: 9, threats: 2, prs: 20, reviewedPrs: 15, coderabbitPrs: 18 };
  const prev = { sessions: 100, cleanSessions: 70, errorSessions: 25 };
  const r = buildRoi(W, cur, prev);
  assert.equal(r.headline.sessionHealth, 80);
  assert.equal(r.headline.sessionHealthTrendPts, 10); // 80% - 70%
  assert.equal(r.headline.deniedActions, 12);
  assert.equal(r.headline.dlpRedactions, 9);
  assert.equal(r.headline.reviewCoveragePct, 75);   // 15/20
  assert.equal(r.headline.aiReviewCoveragePct, 90); // 18/20
});

test("estimatedValue: directional, from real counts × explicit assumptions, and carries its assumptions", () => {
  const cur = { sessions: 100, cleanSessions: 80, errorSessions: 15, deniedActions: 12, escalatedActions: 4, dlpRedactions: 9, threats: 2 };
  const prev = { sessions: 100, cleanSessions: 70, errorSessions: 25 };
  const r = buildRoi(W, cur, prev);
  // governance events handled = 12 + 4 + 9 + 2 = 27; × 5 min / 60 = 2.25h
  assert.equal(r.estimatedValue.governanceEventsHandled, 27);
  assert.equal(r.estimatedValue.estGovernanceHoursSaved, 2.3); // round1(2.25)
  // error rate dropped 25% → 15% = 10pts over 100 sessions = 10 sessions × 20 min / 60 = 3.3h
  assert.equal(r.estimatedValue.reworkSessionsAvoided, 10);
  assert.equal(r.estimatedValue.estReworkHoursAvoided, 3.3);
  assert.equal(r.estimatedValue.estTotalHoursSaved, 5.6);
  assert.equal(r.estimatedValue.directional, true);
  assert.deepEqual(r.estimatedValue.assumptions, DEFAULT_ROI_ASSUMPTIONS);
});

test("unavailable signals stay null (never a fabricated zero) and don't inflate the estimate", () => {
  const cur = { sessions: 50, cleanSessions: 50, errorSessions: 0, deniedActions: 3, escalatedActions: 0, dlpRedactions: null, threats: null, prs: 0 };
  const r = buildRoi(W, cur, {});
  assert.equal(r.headline.dlpRedactions, null);
  assert.equal(r.headline.threats, null);
  assert.equal(r.headline.reviewCoveragePct, null); // no PRs → null, not 0
  assert.equal(r.estimatedValue.governanceEventsHandled, 3); // only the real denied count, nulls add nothing
});

test("no invented savings: worse (or absent-prior) quality yields 0 rework avoided, health trend null", () => {
  const cur = { sessions: 100, cleanSessions: 60, errorSessions: 30 };
  const worse = buildRoi(W, cur, { sessions: 100, cleanSessions: 90, errorSessions: 5 });
  assert.equal(worse.estimatedValue.reworkSessionsAvoided, 0); // error rate went UP → no credit
  assert.equal(worse.headline.sessionHealthTrendPts, -30);

  const noPrior = buildRoi(W, cur, {});
  assert.equal(noPrior.estimatedValue.reworkSessionsAvoided, 0);
  assert.equal(noPrior.headline.sessionHealthTrendPts, null); // no prior window to compare
});

test("custom assumptions flow through", () => {
  const r = buildRoi(W, { sessions: 10, cleanSessions: 10, errorSessions: 0, deniedActions: 60, escalatedActions: 0 }, {}, { minutesPerGovernanceEvent: 10, minutesPerReworkSession: 30 });
  assert.equal(r.estimatedValue.estGovernanceHoursSaved, 10); // 60 × 10 / 60 = 10h
  assert.equal(r.estimatedValue.assumptions.minutesPerGovernanceEvent, 10);
});

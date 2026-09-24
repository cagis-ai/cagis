// ROI / value model (Phase 3 — exec-facing) — a PURE, deterministic transform from raw governance +
// quality counts into an honest, DIRECTIONAL value summary. No I/O, no model, no content: unit-testable.
//
// Design principles (mirroring the honest, "all directional" usage/roi):
//  • Headline numbers are REAL counts CAGIS already records (risky actions blocked, data redactions,
//    threats flagged, session health, review coverage) — never invented.
//  • The dollar/hours "value" is an ESTIMATE built from those real counts × explicit, tunable assumptions,
//    always flagged `directional: true` and shipped WITH its assumptions so nobody mistakes it for measured.
//  • A signal that isn't available in this deployment (e.g. no DLP store) is passed as `null` and surfaces
//    as null — we never fabricate a zero that reads as "nothing happened".

export type RoiAssumptions = {
  minutesPerGovernanceEvent: number; // manual triage/incident time saved per governance event auto-handled
  minutesPerReworkSession: number;   // developer time a rough (error-hitting) session tends to cost
};

// Conservative defaults. Directional only — an operator can override per call.
export const DEFAULT_ROI_ASSUMPTIONS: RoiAssumptions = { minutesPerGovernanceEvent: 5, minutesPerReworkSession: 20 };

export type RoiCounts = {
  sessions: number;
  cleanSessions: number;
  errorSessions: number;
  deniedActions: number;      // approvals blocked by policy (deny)
  escalatedActions: number;   // approvals that required human review (ask)
  dlpRedactions: number | null; // sensitive-data detections redacted; null when no DLP store in this deployment
  threats: number | null;       // prompt-injection / MCP findings; null when unavailable
  prs: number;                // PRs scored in the window (Phase 2)
  reviewedPrs: number;        // …that got a human review
  coderabbitPrs: number;      // …that CodeRabbit checked
};

const rate = (n: number, d: number): number | null => (d > 0 ? n / d : null);
const pct = (r: number | null): number | null => (r == null ? null : Math.round(r * 100));
const round1 = (n: number): number => Math.round(n * 10) / 10;
const num = (x: any): number => (Number.isFinite(Number(x)) ? Number(x) : 0);

function norm(c: Partial<RoiCounts> = {}): RoiCounts {
  return {
    sessions: num(c.sessions), cleanSessions: num(c.cleanSessions), errorSessions: num(c.errorSessions),
    deniedActions: num(c.deniedActions), escalatedActions: num(c.escalatedActions),
    dlpRedactions: c.dlpRedactions == null ? null : num(c.dlpRedactions),
    threats: c.threats == null ? null : num(c.threats),
    prs: num(c.prs), reviewedPrs: num(c.reviewedPrs), coderabbitPrs: num(c.coderabbitPrs),
  };
}

export function buildRoi(
  window: { days: number; since: string },
  current: Partial<RoiCounts>,
  previous: Partial<RoiCounts> = {},
  assumptions: RoiAssumptions = DEFAULT_ROI_ASSUMPTIONS,
) {
  const cur = norm(current);
  const prev = norm(previous);
  const a: RoiAssumptions = {
    minutesPerGovernanceEvent: num(assumptions?.minutesPerGovernanceEvent) || DEFAULT_ROI_ASSUMPTIONS.minutesPerGovernanceEvent,
    minutesPerReworkSession: num(assumptions?.minutesPerReworkSession) || DEFAULT_ROI_ASSUMPTIONS.minutesPerReworkSession,
  };

  const curClean = rate(cur.cleanSessions, cur.sessions);
  const prevClean = rate(prev.cleanSessions, prev.sessions);
  const curErrRate = rate(cur.errorSessions, cur.sessions) ?? 0;
  const prevErrRate = rate(prev.errorSessions, prev.sessions) ?? 0;

  // Real governance events auto-handled this window (null signals contribute nothing, not a fake zero).
  const governanceEventsHandled = cur.deniedActions + cur.escalatedActions + (cur.dlpRedactions ?? 0) + (cur.threats ?? 0);
  const estGovernanceHoursSaved = round1((governanceEventsHandled * a.minutesPerGovernanceEvent) / 60);

  // Rework avoided: credit only a genuine DROP in the error-session RATE vs the prior window, applied to
  // this window's sessions. If quality got worse (or no prior data), it's 0 — we never invent savings.
  const errRateDrop = Math.max(0, prevErrRate - curErrRate);
  const reworkSessionsAvoided = prev.sessions > 0 ? Math.round(errRateDrop * cur.sessions) : 0;
  const estReworkHoursAvoided = round1((reworkSessionsAvoided * a.minutesPerReworkSession) / 60);

  return {
    window,
    headline: {
      sessions: cur.sessions,
      sessionHealth: pct(curClean),
      sessionHealthTrendPts: curClean == null || prevClean == null ? null : Math.round((curClean - prevClean) * 100),
      deniedActions: cur.deniedActions,
      escalatedActions: cur.escalatedActions,
      dlpRedactions: cur.dlpRedactions,
      threats: cur.threats,
      reviewCoveragePct: pct(rate(cur.reviewedPrs, cur.prs)),
      aiReviewCoveragePct: pct(rate(cur.coderabbitPrs, cur.prs)),
      prs: cur.prs,
    },
    estimatedValue: {
      directional: true as const,
      governanceEventsHandled,
      estGovernanceHoursSaved,
      reworkSessionsAvoided,
      estReworkHoursAvoided,
      estTotalHoursSaved: round1(estGovernanceHoursSaved + estReworkHoursAvoided),
      assumptions: a,
    },
  };
}

export type RoiSummary = ReturnType<typeof buildRoi>;

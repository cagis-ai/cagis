// ROI / value model (Phase 3 — exec-facing) — a PURE, deterministic transform from raw governance +
// quality counts into an honest, DIRECTIONAL value summary. No I/O, no model, no content: unit-testable.
//
// Design principles (mirroring the honest, "all directional" usage/roi):
//  • Headline numbers are REAL counts CAGIS already records (risky actions blocked, data caught, threats
//    flagged, session health, review coverage) — never invented.
//  • The hours "value" is an ESTIMATE built from those real counts × explicit, tunable assumptions, always
//    flagged `directional: true` and shipped WITH its assumptions so nobody mistakes it for measured.
//  • NEVER over-claim. The hours figure credits ONLY genuinely machine-resolved events — a policy AUTO-BLOCK
//    (deny) or an AUTO-REDACTION (mask/redact/tokenize/block). Events that were routed to a human
//    (escalations, status='ask') or merely surfaced (report-only 'logged' detections, flagged threats) are
//    real and shown as headline facts, but are NOT counted as "triage avoided" — handling them still costs time.
//  • A signal that isn't available in this deployment is passed as `null` and surfaces as null — we never
//    fabricate a zero that reads as "nothing happened".

export type RoiAssumptions = {
  minutesPerAutoHandledEvent: number; // manual triage/incident time saved per event the control plane RESOLVED without a human
  minutesPerReworkSession: number;    // developer time a rough (error-hitting) session tends to cost
};

// Conservative defaults. Directional only — an operator can override per call.
export const DEFAULT_ROI_ASSUMPTIONS: RoiAssumptions = { minutesPerAutoHandledEvent: 5, minutesPerReworkSession: 20 };

export type RoiCounts = {
  sessions: number;
  cleanSessions: number;
  errorSessions: number;
  deniedActions: number;        // approvals AUTO-BLOCKED by policy (deny) — machine-resolved, no human
  escalatedActions: number;     // approvals ROUTED TO A HUMAN (ask) — NOT auto-handled; costs review time
  dlpDetections: number | null; // ALL sensitive-data detections caught/surfaced; null when no DLP store
  dlpRedactions: number;        // the subset AUTO-REDACTED (mask/redact/tokenize/block) — machine-resolved
  threats: number | null;       // prompt-injection / MCP findings flagged; null when unavailable
  prs: number;                  // PRs scored in the window (Phase 2)
  reviewedPrs: number;          // …that got a human review
  coderabbitPrs: number;        // …that CodeRabbit checked
};

const rate = (n: number, d: number): number | null => (d > 0 ? n / d : null);
const pct = (r: number | null): number | null => (r == null ? null : Math.round(r * 100));
const round1 = (n: number): number => Math.round(n * 10) / 10;
const num = (x: any): number => (Number.isFinite(Number(x)) ? Number(x) : 0);

function norm(c: Partial<RoiCounts> = {}): RoiCounts {
  return {
    sessions: num(c.sessions), cleanSessions: num(c.cleanSessions), errorSessions: num(c.errorSessions),
    deniedActions: num(c.deniedActions), escalatedActions: num(c.escalatedActions),
    dlpDetections: c.dlpDetections == null ? null : num(c.dlpDetections),
    dlpRedactions: num(c.dlpRedactions),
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
    minutesPerAutoHandledEvent: num(assumptions?.minutesPerAutoHandledEvent) || DEFAULT_ROI_ASSUMPTIONS.minutesPerAutoHandledEvent,
    minutesPerReworkSession: num(assumptions?.minutesPerReworkSession) || DEFAULT_ROI_ASSUMPTIONS.minutesPerReworkSession,
  };

  const curClean = rate(cur.cleanSessions, cur.sessions);
  const prevClean = rate(prev.cleanSessions, prev.sessions);
  const curErrRate = rate(cur.errorSessions, cur.sessions) ?? 0;
  const prevErrRate = rate(prev.errorSessions, prev.sessions) ?? 0;

  // Only genuinely MACHINE-RESOLVED events count as triage avoided: a policy auto-block + an auto-redaction.
  // Escalations (human-routed), report-only detections, and flagged threats are NOT included — handling them
  // still takes human time, so crediting hours for them would over-claim.
  const autoHandledEvents = cur.deniedActions + cur.dlpRedactions;
  const estGovernanceHoursSaved = round1((autoHandledEvents * a.minutesPerAutoHandledEvent) / 60);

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
      deniedActions: cur.deniedActions,       // auto-blocked
      escalatedActions: cur.escalatedActions, // held for a human (surfaced, not auto-handled)
      dlpDetections: cur.dlpDetections,       // all sensitive-data caught
      dlpRedactions: cur.dlpRedactions,       // the subset auto-redacted
      threats: cur.threats,                   // flagged
      reviewCoveragePct: pct(rate(cur.reviewedPrs, cur.prs)),
      aiReviewCoveragePct: pct(rate(cur.coderabbitPrs, cur.prs)),
      prs: cur.prs,
    },
    estimatedValue: {
      directional: true as const,
      autoHandledEvents,             // ONLY denied + auto-redacted — the events monetized below
      estGovernanceHoursSaved,
      reworkSessionsAvoided,
      estReworkHoursAvoided,
      estTotalHoursSaved: round1(estGovernanceHoursSaved + estReworkHoursAvoided),
      assumptions: a,
    },
  };
}

export type RoiSummary = ReturnType<typeof buildRoi>;

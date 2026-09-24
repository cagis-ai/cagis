// Pluggable evaluator contract for the quality layer. A rubric asks one calibrated question about a
// piece of (already-REDACTED) text; an evaluator answers it with a typed value + confidence. The rule
// scorer (Phase 1a) is deterministic and in-process; the Jev judge (Phase 1b) calls TypeSafe's calibrated
// model; a human evaluator could implement the same interface. Evaluators return DATA, never prose we
// persist — so a stored score never carries model-generated content.

export type EvalScoreType = "score" | "yes_no" | "choice";

export type Rubric = {
  id: string;
  version: number;
  scoreType: EvalScoreType;
  question: string;         // the calibrated question / instructions
  levels?: number;          // for scoreType=score: the number of ordered levels (default 5)
  levelLabels?: string[];   // for scoreType=score: the ORDERED level descriptions the API requires (2..10)
  choices?: string[];       // for scoreType=choice: the permitted labels
};

export type EvalResult = {
  value: number | null;       // 0-100 (score) or 0/1 probability×100 (yes_no); null for choice
  valueText: string | null;   // chosen label (choice); null otherwise
  confidence: number | null;  // 0..1 calibrated confidence, if the evaluator provides one
  rationale: string | null;   // MUST be null or already-redacted — never raw model prose
  evaluator: string;          // provenance, e.g. "jev:1.13"
};

export interface Evaluator {
  readonly name: string;
  evaluate(text: string, rubric: Rubric): Promise<EvalResult>;
}

// The Phase-1b rubric: overall session quality, judged from the redacted transcript only. A 5-level ordered
// score; the API requires `criteria` to be an ORDERED ARRAY of level descriptions (worst → best), and it
// returns a 0-indexed weighted score (0..levels-1) which we normalize to 0-100 for storage.
export const SESSION_QUALITY_RUBRIC: Rubric = {
  id: "session_quality",
  version: 1,
  scoreType: "score",
  levels: 5,
  levelLabels: [
    "Failed or went off-track",
    "Mostly unsuccessful, major friction",
    "Partially achieved with notable friction",
    "Largely achieved with minor issues",
    "Fully achieved cleanly and correctly",
  ],
  question: "Rate how well this AI coding session achieved the user's goal, judging ONLY from the transcript.",
};

// Normalize the API's 0-indexed weighted score (0..levels-1) to 0-100. Pure. The System One score is
// 0-based (e.g. on a 3-level scale it ranges 0..2, where 2 = the top level), NOT 1-based.
export function normalizeScore(raw: number, levels = 5): number {
  const L = Math.max(2, Math.floor(levels) || 5);
  const clamped = Math.min(L - 1, Math.max(0, raw));
  return Math.round((clamped / (L - 1)) * 100);
}

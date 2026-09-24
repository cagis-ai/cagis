import { Evaluator, EvalResult, Rubric, normalizeScore } from "./evaluator";

// Jev / TypeSafe "System One" evaluator — a calibrated structured-decision model ("probabilities, not
// prose"). Contracted DIRECTLY with TypeSafe under a DPA (NOT the jev-ai.pro reseller); the endpoint +
// key are per-org config, stored encrypted. Sends the REDACTED transcript as the `state` plus one typed
// question, and returns the calibrated answer. Because Jev returns no prose, we persist only the numeric
// value + confidence — never model-generated text.
//
// The exact TypeSafe request/response shape must be re-confirmed against your account's live API at first
// run (the fields below follow the published System One shape); parsing is defensive and the fetch is
// SSRF-guarded (redirect:"error", timeout). The fetch fn is injectable so the mapping is unit-testable.

export type JevConfig = { endpoint: string; apiKey: string; model?: string };
type FetchFn = (url: string, init: any) => Promise<{ ok: boolean; status: number; json: () => Promise<any>; text?: () => Promise<string> }>;

export class JevEvaluator implements Evaluator {
  readonly name = "jev";
  constructor(private readonly cfg: JevConfig, private readonly fetchFn: FetchFn = fetch as any) {}

  async evaluate(text: string, rubric: Rubric): Promise<EvalResult> {
    const type = rubric.scoreType === "yes_no" ? "noul" : rubric.scoreType === "choice" ? "choice" : "score";
    const q: any = { type, instructions: rubric.question };
    if (type === "choice" && rubric.choices?.length) q.criteria = { options: rubric.choices.slice(0, 255) };
    if (type === "score") q.criteria = { levels: rubric.levels || 5 };

    const body = { state: String(text || "").slice(0, 200_000), model: this.cfg.model || "jev-latest", questions: { q } };
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 15000);
    let json: any;
    try {
      const res = await this.fetchFn(this.cfg.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.cfg.apiKey}` },
        body: JSON.stringify(body),
        signal: ctrl.signal,
        redirect: "error",
      });
      if (!res.ok) throw new Error(`jev: HTTP ${res.status} ${(res.text ? await res.text().catch(() => "") : "").slice(0, 160)}`);
      json = await res.json();
    } finally {
      clearTimeout(t);
    }

    const a = json?.answers?.q || {};
    const provenance = `jev:${json?.model || "systemone"}`;
    const confidence = a?.confidence != null ? Number(a.confidence) : null;
    if (type === "noul") {
      return { value: a?.noul != null ? Math.round(Number(a.noul) * 100) : null, valueText: null, confidence, rationale: null, evaluator: provenance };
    }
    if (type === "choice") {
      return { value: null, valueText: a?.choice != null ? String(a.choice) : null, confidence, rationale: null, evaluator: provenance };
    }
    return { value: a?.score != null ? normalizeScore(Number(a.score), rubric.levels || 5) : null, valueText: null, confidence, rationale: null, evaluator: provenance };
  }
}

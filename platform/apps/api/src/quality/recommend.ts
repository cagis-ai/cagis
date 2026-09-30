// Deterministic recommendation core (Phase 3+) — "how to improve this score" guidance per scored subject,
// plus a per-developer model-efficiency recommendation (what was used vs. what should have been used, to
// save tokens or improve quality). Rules only: NO model, NO content, pure functions — unit-tested and
// consumed both by the per-developer Coach and rendered inline next to each score. All guidance is
// actionable and honest (directional where it estimates), never a fabricated metric.

export type Rec = { severity: "good" | "info" | "warn"; title: string; detail: string };

const num = (v: any): number => (v == null || v === "" || Number.isNaN(Number(v)) ? 0 : Number(v));

// One "how to improve" recommendation for a single scored subject, or null when there's nothing useful to
// say (mid-range, unscored, or no evidence to act on). `value` is the 0-100 score (null = unscored).
export function recommendForScore(subjectType: string, value: number | null, evidence: any = {}): Rec | null {
  const e = evidence || {};
  switch (subjectType) {
    case "session": {
      if (value == null) return null;
      // Dynamic when the caller enriched the score with THIS session's own signals (errors/denials +
      // the top offending tool). Otherwise keep the generic guidance so direct callers still work.
      const enriched = "errors" in e || "denials" in e || !!e.topErrorTool || !!e.topDenyTool;
      if (!enriched) {
        if (value < 60)
          return { severity: "warn", title: "Improve this session's quality",
            detail: "This session scored low — usually repeated tool errors or gate denials. Work in smaller, clearer steps, confirm each before moving on, and pre-approve or fix the actions that keep getting denied." };
        if (value >= 85)
          return { severity: "good", title: "Strong session", detail: "Clean run with a high quality score — a good template for similar work." };
        return null;
      }
      const errors = num(e.errors), denials = num(e.denials);
      const te = e.topErrorTool && e.topErrorTool.name ? e.topErrorTool : null;
      const td = e.topDenyTool && e.topDenyTool.name ? e.topDenyTool : null;
      // Build a SPECIFIC recommendation from what actually happened in the session.
      const parts: string[] = [];
      if (te) parts.push(`repeated ${te.name} failures (${num(te.count)}×) — check that tool's command/config before retrying`);
      else if (errors > 0) parts.push(`${errors} failed tool call${errors === 1 ? "" : "s"} — fix the tool that fails most`);
      if (td) parts.push(`${num(td.count)} ${td.name} action${num(td.count) === 1 ? "" : "s"} blocked by policy — pre-approve them or flag an over-strict rule to an admin`);
      else if (denials > 0) parts.push(`${denials} policy denial${denials === 1 ? "" : "s"} — review which actions are blocked and adjust`);
      if (parts.length)
        return { severity: value < 60 || errors >= 3 || denials >= 3 ? "warn" : "info",
          title: "What dragged this session down", detail: `This session had ${parts.join("; ")}.` };
      // Enriched but genuinely clean (no errors, no denials): the judge scored the WORK itself, not friction.
      if (value < 60)
        return { severity: "warn", title: "Low quality despite a clean run",
          detail: "No tool errors or denials here — the AI judge marked the work itself as short of the goal. Break the task into smaller, clearly-stated steps and confirm each before moving on." };
      if (value >= 85)
        return { severity: "good", title: "Strong session", detail: "Clean run, no errors or denials, high quality score — a good template for similar work." };
      return null;
    }
    case "asset": {
      const rate = num(e.errorRate);
      const es = num(e.errorSessions);
      if (value == null || es === 0) return null; // unmeasured, or no error-hitting sessions → nothing to fix
      if (rate >= 0.3)
        return { severity: "warn", title: "This asset correlates with rough sessions",
          detail: `It hit a tool error in ${Math.round(rate * 100)}% of its sessions. Check its configuration and permissions, pin a known-good version, or retire it if a more reliable alternative exists.` };
      return { severity: "info", title: "Occasional errors",
        detail: `Errors in ${Math.round(rate * 100)}% of its sessions — worth a look if that climbs, but not yet a problem.` };
    }
    case "reviewer": {
      const comments = num(e.comments);
      if (comments === 0) return null; // approved-only / nothing to judge
      const useful = num(e.useful);
      const usefulPct = comments ? useful / comments : 0;
      if (usefulPct < 0.2) {
        if (String(e.class) === "coderabbit")
          return { severity: "warn", title: "CodeRabbit comments rarely drove a change",
            detail: `Only ${useful} of ${comments} comments landed a fix or an endorsement. Tune its review profile and path filters to cut low-value noise, and make sure developers resolve/react to the ones that matter (that's the signal this score reads).` };
        return { severity: "warn", title: "Comments rarely drove a change",
          detail: `Only ${useful} of ${comments} comments were detected as driving a fix or earning a 👍 — the signal this score reads. Favor specific, blocking feedback over nits, and resolve or react to threads once addressed so useful review is captured.` };
      }
      return null;
    }
    case "pr": {
      if (num(e.humanReviews) === 0) {
        // Only claim "merged" when it actually merged — open PRs are scored too (state=all), so a fresh
        // unreviewed PR gets a forward-looking note, never a false "merged blind" alarm.
        if (e.merged)
          return { severity: "warn", title: "Merged without a human review",
            detail: "No human reviewed this PR. Require at least one human reviewer before merge — CodeRabbit is a complement, not a replacement." };
        return { severity: "info", title: "No human review yet",
          detail: "This open PR hasn't had a human review — add at least one human reviewer before merge (CodeRabbit is a complement, not a replacement)." };
      }
      if (num(e.changesRequestedRounds) > 2)
        return { severity: "warn", title: "High review friction",
          detail: `${num(e.changesRequestedRounds)} rounds of changes requested. That usually means the PR was too large or the spec unclear — split into smaller, well-scoped PRs and align on the approach first.` };
      if (e.merged && num(e.humanReviews) > 0)
        return { severity: "good", title: "Healthy PR", detail: "Landed with a human review and low friction — the pattern to keep." };
      return null;
    }
    default:
      return null;
  }
}

// ── Model efficiency ──────────────────────────────────────────────────────────────────────────────
export type ModelTier = "economy" | "standard" | "premium" | "other";

// Classify a model id into a capability/cost family. Substring match so it survives dated ids
// (claude-haiku-4-5-20251001) and future point releases.
export function modelTier(model: string): ModelTier {
  const m = String(model || "").toLowerCase();
  if (m.includes("haiku")) return "economy";
  if (m.includes("sonnet")) return "standard";
  if (m.includes("opus")) return "premium";
  return "other";
}

export type DevModelInput = {
  models: { model: string; tokens?: number; costUsd?: number }[];
  cleanRate: number | null; // 0..1, share of the developer's sessions that ran clean
  errorRate: number | null; // avg failed tool calls per session (or 0..1 share)
  savedUsd?: number;        // already-realized routing savings, if any
};

// Per-developer "model used vs. what should have been used". Deterministic heuristics, tunable:
//   • premium-heavy spend + clean, low-risk work        → suggest routing routine work to a cheaper tier
//   • economy-heavy + high error / low clean rate        → suggest a stronger model to cut rework
//   • otherwise                                          → no suggestion (mix looks appropriate)
// Shares are weighted by TOKENS (volume of work on a tier), falling back to cost only when a model's
// token count is absent; the premium-spend dollar figure comes from cost.
export function recommendModel(d: DevModelInput): { used: string; premiumShare: number; economyShare: number; suggestion: Rec | null } {
  const models = Array.isArray(d?.models) ? d.models : [];
  // Share = how much WORK runs on a tier → weight by tokens (volume), falling back to cost only when tokens
  // are absent. Cost alone would understate a cheap economy model that nonetheless does most of the work.
  const weight = (x: { tokens?: number; costUsd?: number }) => (num(x.tokens) > 0 ? num(x.tokens) : num(x.costUsd));
  const total = models.reduce((s, x) => s + weight(x), 0);
  const anyCost = models.some((x) => num(x.costUsd) > 0);

  const share = (tier: ModelTier) => (total ? models.filter((x) => modelTier(x.model) === tier).reduce((s, x) => s + weight(x), 0) / total : 0);
  const premiumShare = Number(share("premium").toFixed(3));
  const economyShare = Number(share("economy").toFixed(3));
  const premiumCost = models.filter((x) => modelTier(x.model) === "premium").reduce((s, x) => s + num(x.costUsd), 0);

  // "used" summary — top families by weight, biggest first. Empty when there's no usage.
  const byTier: Record<string, number> = {};
  for (const x of models) byTier[modelTier(x.model)] = (byTier[modelTier(x.model)] || 0) + weight(x);
  const used = total
    ? Object.entries(byTier).sort((a, b) => b[1] - a[1]).map(([t, w]) => `${t} ${Math.round((w / total) * 100)}%`).join(" · ")
    : "";

  if (!total) return { used, premiumShare, economyShare, suggestion: null };

  const clean = d.cleanRate;
  const err = d.errorRate;

  // Downgrade: mostly premium, and the work is demonstrably clean & low-risk.
  if (premiumShare >= 0.6 && clean != null && clean >= 0.8 && (err == null || err < 0.3)) {
    const spend = anyCost && premiumCost > 0 ? ` (about $${premiumCost.toFixed(2)} of premium spend this window)` : "";
    return { used, premiumShare, economyShare, suggestion: {
      severity: "info", title: "Premium model may be overkill for this work",
      detail: `Most of your usage is a premium (Opus-class) model${spend}, but your sessions run clean and low-risk. Routing routine work to a standard (Sonnet) or economy (Haiku) tier typically cuts the cost of those tokens sharply with little quality loss — reserve premium for the genuinely hard sessions.` } };
  }

  // Upgrade: mostly economy, but quality is poor.
  if (economyShare >= 0.5 && ((err != null && err >= 0.5) || (clean != null && clean < 0.5))) {
    return { used, premiumShare, economyShare, suggestion: {
      severity: "warn", title: "A stronger model may cut rework",
      detail: "Most of your work runs on an economy (Haiku-class) model, but your error/denial rate is high. Moving the harder sessions to a standard (Sonnet) or premium (Opus) tier often reduces failed attempts and rework — the token savings can be a false economy when work has to be redone." } };
  }

  return { used, premiumShare, economyShare, suggestion: null };
}

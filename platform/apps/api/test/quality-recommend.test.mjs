// Unit tests for the deterministic recommendation core (dist/quality/recommend.js) — pure, no I/O.
// Covers: per-score "how to improve" guidance for each subject type, model-tier classification, and the
// per-developer model-efficiency recommendation (used vs. what should have been used). Model-free & rules-only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { recommendForScore, modelTier, recommendModel } from "../dist/quality/recommend.js";

// ── recommendForScore ───────────────────────────────────────────────────────────────────────────
test("recommendForScore(session): low score warns with actionable guidance; strong score is positive; mid is null", () => {
  const low = recommendForScore("session", 30, { turns: 18, employee: "dev@x.test" });
  assert.equal(low.severity, "warn");
  assert.match(low.detail, /clear|smaller|step|error|denial/i);
  const good = recommendForScore("session", 92, { turns: 5 });
  assert.equal(good.severity, "good");
  assert.equal(recommendForScore("session", 70, {}), null, "mid score → no nudge");
  assert.equal(recommendForScore("session", null, {}), null, "unscored → no nudge");
});

test("recommendForScore(session): DYNAMIC — names the session's actual failing/denied tools from its signals", () => {
  const r = recommendForScore("session", 40, { turns: 12, errors: 5, denials: 2, topErrorTool: { name: "Bash", count: 4 }, topDenyTool: { name: "WebFetch", count: 2 } });
  assert.equal(r.severity, "warn");
  assert.match(r.detail, /Bash/, "names the real failing tool");
  assert.match(r.detail, /4/, "cites its count");
  assert.match(r.detail, /WebFetch/, "names the real denied tool");
  assert.doesNotMatch(r.detail, /usually repeated/i, "not the generic line");
  // Enriched but genuinely clean + low judge score → work-quality guidance, not a false 'errors' claim.
  const clean = recommendForScore("session", 45, { errors: 0, denials: 0, topErrorTool: null, topDenyTool: null });
  assert.equal(clean.severity, "warn");
  assert.match(clean.detail, /no tool errors or denials/i);
  assert.doesNotMatch(clean.detail, /Bash|WebFetch/);
  // Un-enriched (direct caller / no signals) still gets the generic guidance.
  assert.match(recommendForScore("session", 30, { turns: 3 }).detail, /usually repeated|smaller/i);
});

test("recommendForScore(asset): high error rate → retire/fix warning; clean/unmeasured → null", () => {
  const bad = recommendForScore("asset", 40, { sessions: 10, errorSessions: 6, errorRate: 0.6 });
  assert.equal(bad.severity, "warn");
  assert.match(bad.detail, /retire|fix|config|permission/i);
  assert.equal(recommendForScore("asset", 100, { sessions: 10, errorSessions: 0, errorRate: 0 }), null, "clean asset → no nudge");
  assert.equal(recommendForScore("asset", null, { sessions: 5, errorRate: 0 }), null, "unmeasured → no nudge");
});

test("recommendForScore(reviewer): noisy low-usefulness bot → tune config; no comments → null", () => {
  const cr = recommendForScore("reviewer", 5, { class: "coderabbit", comments: 405, useful: 2, changesRequested: 0 });
  assert.equal(cr.severity, "warn");
  assert.match(cr.detail, /tune|profile|filter|noise/i);
  const human = recommendForScore("reviewer", 10, { class: "human", comments: 40, useful: 3 });
  assert.equal(human.severity, "warn");
  assert.match(human.detail, /detected|signal/i, "honest proxy wording");
  assert.doesNotMatch(human.detail, /led to a change/i, "no flat causation over-claim");
  assert.equal(recommendForScore("reviewer", null, { class: "human", comments: 0 }), null, "no comments to judge → no nudge");
});

test("recommendForScore(pr): an OPEN unreviewed PR is forward-looking info — never falsely called 'merged'", () => {
  const open = recommendForScore("pr", 15, { merged: false, humanReviews: 0, changesRequestedRounds: 0 });
  assert.equal(open.severity, "info");
  assert.doesNotMatch(open.title, /merged/i, "an open PR must never be described as merged");
  assert.match(open.detail, /review/i);
});

test("recommendForScore(pr): unreviewed → require a review; high friction → split PRs; healthy → good", () => {
  const unrev = recommendForScore("pr", 55, { merged: true, humanReviews: 0, changesRequestedRounds: 0 });
  assert.equal(unrev.severity, "warn");
  assert.match(unrev.title, /merged/i);
  assert.match(unrev.detail, /review/i);
  const friction = recommendForScore("pr", 40, { merged: true, humanReviews: 2, changesRequestedRounds: 3 });
  assert.equal(friction.severity, "warn");
  assert.match(friction.detail, /split|smaller|scope|friction/i);
  const good = recommendForScore("pr", 90, { merged: true, humanReviews: 1, changesRequestedRounds: 0, coderabbitReviewed: true });
  assert.equal(good.severity, "good");
});

// ── modelTier ───────────────────────────────────────────────────────────────────────────────────
test("modelTier classifies by capability/cost family", () => {
  assert.equal(modelTier("claude-haiku-4-5-20251001"), "economy");
  assert.equal(modelTier("claude-sonnet-5"), "standard");
  assert.equal(modelTier("claude-opus-4-8"), "premium");
  assert.equal(modelTier("claude-fable-5-1"), "other");
  assert.equal(modelTier("gpt-4o"), "other");
  assert.equal(modelTier(""), "other");
});

// ── recommendModel (per-developer efficiency) ────────────────────────────────────────────────────
test("recommendModel: premium-heavy + clean, low-risk → suggest a cheaper tier (save cost)", () => {
  const r = recommendModel({
    models: [{ model: "claude-opus-4-8", tokens: 900000, costUsd: 90 }, { model: "claude-sonnet-5", tokens: 100000, costUsd: 10 }],
    cleanRate: 0.95, errorRate: 0.1, savedUsd: 0,
  });
  assert.ok(r.premiumShare > 0.6);
  assert.equal(r.suggestion.severity, "info");
  assert.match(r.suggestion.detail, /cheaper|economy|standard|routine|cost/i);
  assert.match(r.suggestion.detail, /\$90|90/, "cites the real premium spend");
});

test("recommendModel: economy-heavy + high error/low clean → suggest a stronger model (improve quality)", () => {
  const r = recommendModel({
    models: [{ model: "claude-haiku-4-5", tokens: 800000, costUsd: 8 }, { model: "claude-sonnet-5", tokens: 100000, costUsd: 10 }],
    cleanRate: 0.35, errorRate: 0.7,
  });
  assert.ok(r.economyShare > 0.5);
  assert.equal(r.suggestion.severity, "warn");
  assert.match(r.suggestion.detail, /stronger|sonnet|opus|quality|rework/i);
});

test("recommendModel: balanced/appropriate mix → no suggestion; no usage → null suggestion", () => {
  const ok = recommendModel({ models: [{ model: "claude-sonnet-5", tokens: 500000, costUsd: 50 }], cleanRate: 0.85, errorRate: 0.2 });
  assert.equal(ok.suggestion, null);
  const none = recommendModel({ models: [], cleanRate: null, errorRate: null });
  assert.equal(none.suggestion, null);
  assert.equal(none.used, "");
});

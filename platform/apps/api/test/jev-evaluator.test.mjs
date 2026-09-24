// Unit tests for the Jev/TypeSafe evaluator adapter (dist/quality/jev.evaluator.js) — the request mapping
// (rubric → System One question) and response parsing (score/noul/choice → typed EvalResult), with the
// fetch injected/mocked so no live call is made. Locks in the "no prose is ever stored" property.
import { test } from "node:test";
import assert from "node:assert/strict";
import { JevEvaluator } from "../dist/quality/jev.evaluator.js";
import { SESSION_QUALITY_RUBRIC, normalizeScore } from "../dist/quality/evaluator.js";

const ok = (payload) => async () => ({ ok: true, status: 200, json: async () => payload });

test("score rubric → System One 'score' question; score normalized to 0-100; no rationale stored", async () => {
  let captured;
  const fetchFn = async (url, init) => { captured = { url, body: JSON.parse(init.body), headers: init.headers, redirect: init.redirect }; return ok({ model: "jev-1.13", answers: { q: { score: 4, confidence: 0.9 } } })(); };
  const ev = new JevEvaluator({ endpoint: "https://api.typesafe.ai/v1/systemone", apiKey: "sk-secret" }, fetchFn);
  const r = await ev.evaluate("session transcript…", SESSION_QUALITY_RUBRIC);

  assert.equal(captured.url, "https://api.typesafe.ai/v1/systemone");
  assert.equal(captured.body.questions.q.type, "score");
  assert.equal(captured.body.questions.q.criteria.levels, 5);
  assert.match(captured.headers.authorization, /^Bearer sk-secret$/);
  assert.equal(captured.redirect, "error", "SSRF: the outbound call must not follow redirects");
  assert.equal(r.value, normalizeScore(4, 5)); // 4 on a 1..5 scale → 75
  assert.equal(r.value, 75);
  assert.equal(r.confidence, 0.9);
  assert.equal(r.rationale, null, "Jev returns no prose — nothing model-generated is stored");
  assert.match(r.evaluator, /^jev:/);
});

test("yes_no rubric → 'noul' probability ×100", async () => {
  const ev = new JevEvaluator({ endpoint: "https://x/api", apiKey: "k" }, ok({ answers: { q: { noul: 0.82, confidence: 0.7 } } }));
  const r = await ev.evaluate("t", { id: "r", version: 1, scoreType: "yes_no", question: "did it succeed?" });
  assert.equal(r.value, 82);
  assert.equal(r.valueText, null);
});

test("choice rubric → chosen label in valueText", async () => {
  const ev = new JevEvaluator({ endpoint: "https://x/api", apiKey: "k" }, ok({ answers: { q: { choice: "bug", confidence: 0.6 } } }));
  const r = await ev.evaluate("t", { id: "r", version: 1, scoreType: "choice", question: "category?", choices: ["bug", "feature"] });
  assert.equal(r.valueText, "bug");
  assert.equal(r.value, null);
});

test("non-2xx response throws (caller skips that subject, never stores a bogus score)", async () => {
  const ev = new JevEvaluator({ endpoint: "https://x/api", apiKey: "k" }, async () => ({ ok: false, status: 502, text: async () => "upstream" }));
  await assert.rejects(() => ev.evaluate("t", SESSION_QUALITY_RUBRIC), /HTTP 502/);
});

test("normalizeScore maps the 1..levels scale onto 0-100", () => {
  assert.equal(normalizeScore(1, 5), 0);
  assert.equal(normalizeScore(3, 5), 50);
  assert.equal(normalizeScore(5, 5), 100);
  assert.equal(normalizeScore(9, 5), 100); // clamps
});

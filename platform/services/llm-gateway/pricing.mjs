// CAGIS LLM gateway — model → cost table + cost computation for usage metering.
//
// Prices are USD per 1,000,000 tokens, public list prices as of early 2026. They DO change and
// vary by provider (Anthropic API vs Bedrock vs Vertex) — treat this table as a sensible default,
// not gospel. Override without a code change via env CAGIS_LLM_PRICING (JSON: family → rates),
// e.g. CAGIS_LLM_PRICING='{"sonnet":{"in":3,"out":15,"cacheRead":0.3,"cacheWrite":3.75}}'.
//
// Matching is by family (ordered substring/regex on the lowercased model id) because concrete ids
// churn (claude-opus-4-8, claude-3-5-sonnet-20241022, gpt-4o-2024-08-06, …). An unknown model
// costs 0 and is flagged (matched:false) so metering never breaks on a new/renamed model.

const PER = 1_000_000; // rates are quoted per 1M tokens

// family key -> { in, out, cacheRead, cacheWrite } in USD per 1M tokens.
const DEFAULT_PRICES = {
  // Anthropic Claude
  opus:        { in: 15,   out: 75,   cacheRead: 1.5,  cacheWrite: 18.75 },
  sonnet:      { in: 3,    out: 15,   cacheRead: 0.3,  cacheWrite: 3.75 },
  "haiku-3.5": { in: 0.8,  out: 4,    cacheRead: 0.08, cacheWrite: 1.0 },
  "haiku-3":   { in: 0.25, out: 1.25, cacheRead: 0.03, cacheWrite: 0.30 },
  // OpenAI (for the phase-2 OpenAI-format surface)
  "gpt-4o-mini": { in: 0.15, out: 0.6,  cacheRead: 0.075, cacheWrite: 0 },
  "gpt-4o":      { in: 2.5,  out: 10,   cacheRead: 1.25,  cacheWrite: 0 },
  "gpt-4.1":     { in: 2,    out: 8,    cacheRead: 0.5,   cacheWrite: 0 },
  "o-series":    { in: 15,   out: 60,   cacheRead: 7.5,   cacheWrite: 0 },
};

// Ordered family matchers — first hit wins, so put the more specific patterns first.
const MATCHERS = [
  ["opus", /opus/],
  ["sonnet", /sonnet/],
  ["haiku-3.5", /(3[.-]5[.-]haiku|haiku[.-]?(?:3[.-]5|4))/], // 3.5-haiku and 4-haiku share pricing
  ["haiku-3", /haiku/],                                        // older haiku-3 fallback
  ["gpt-4o-mini", /gpt-4o-mini|gpt-4\.1-mini|gpt-4\.1-nano/],
  ["gpt-4o", /gpt-4o/],
  ["gpt-4.1", /gpt-4\.1/],
  ["o-series", /\bo[134](?:-|\b)|o-series/],
];

let CUSTOM = {};
try { if (process.env.CAGIS_LLM_PRICING) CUSTOM = JSON.parse(process.env.CAGIS_LLM_PRICING) || {}; } catch { CUSTOM = {}; }

export function priceFamily(model) {
  const m = String(model || "").toLowerCase();
  for (const [family, rx] of MATCHERS) if (rx.test(m)) return family;
  return null;
}

// Is this a CONCRETE vendor model id (claude-…, gpt-…, o3-…, gemini-…) rather than a friendly routing
// alias ("cagis-fast")? Used by savings crediting: we only know a request's counterfactual cost when
// the requested name is a real model — a friendly alias has no meaningful baseline. Anchored at the
// start so a marketing name like "opus-fast" (which priceFamily would substring-match) is NOT concrete.
const CONCRETE_MODEL = /^(claude-[a-z0-9.\-]+|gpt-[a-z0-9.\-]+|chatgpt-[a-z0-9.\-]+|o[1345](?:-[a-z0-9.\-]+)?|gemini-[a-z0-9.\-]+)$/i;
export function isConcreteModel(id) {
  return CONCRETE_MODEL.test(String(id || "").trim());
}

// Compute cost in USD for a usage record. Accepts the Anthropic-style field names as well as the
// snake_case we persist. Returns { costUsd, family, matched } — costUsd rounded to 6 dp (the
// usage_events.cost_usd column is NUMERIC(12,6)).
export function costFor(model, usage = {}) {
  const family = priceFamily(model);
  const rates = family ? { ...DEFAULT_PRICES[family], ...(CUSTOM[family] || {}) } : null;
  const inTok = num(usage.input_tokens ?? usage.inputTokens);
  const outTok = num(usage.output_tokens ?? usage.outputTokens);
  const cacheRead = num(usage.cache_read_tokens ?? usage.cache_read_input_tokens ?? usage.cacheReadTokens);
  const cacheWrite = num(usage.cache_write_tokens ?? usage.cache_creation_input_tokens ?? usage.cacheWriteTokens);
  if (!rates) return { costUsd: 0, family: null, matched: false };
  const usd =
    (inTok * (rates.in || 0) +
      outTok * (rates.out || 0) +
      cacheRead * (rates.cacheRead || 0) +
      cacheWrite * (rates.cacheWrite || 0)) / PER;
  return { costUsd: round6(usd), family, matched: true };
}

function num(v) { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; }
function round6(n) { return Math.round((n + Number.EPSILON) * 1e6) / 1e6; }

export { DEFAULT_PRICES }; // exported for tests

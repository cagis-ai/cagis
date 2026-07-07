// Reins API — model → cost (USD per 1M tokens). Mirrors the LLM gateway's pricing.mjs so that
// OTLP-sourced usage rows (which the gateway never sees, and which used to be stored at cost 0)
// can still be priced. Keep the two tables in sync; both honor the same AIREINS_LLM_PRICING env
// override (JSON: family → rates). Matching is by family so concrete model ids can churn.
const PER = 1_000_000;

type Rates = { in: number; out: number; cacheRead: number; cacheWrite: number };

const DEFAULT_PRICES: Record<string, Rates> = {
  opus: { in: 15, out: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  sonnet: { in: 3, out: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  "haiku-3.5": { in: 0.8, out: 4, cacheRead: 0.08, cacheWrite: 1.0 },
  "haiku-3": { in: 0.25, out: 1.25, cacheRead: 0.03, cacheWrite: 0.3 },
  "gpt-4o-mini": { in: 0.15, out: 0.6, cacheRead: 0.075, cacheWrite: 0 },
  "gpt-4o": { in: 2.5, out: 10, cacheRead: 1.25, cacheWrite: 0 },
  "gpt-4.1": { in: 2, out: 8, cacheRead: 0.5, cacheWrite: 0 },
  "o-series": { in: 15, out: 60, cacheRead: 7.5, cacheWrite: 0 },
};

// Ordered — first hit wins, so put the more specific patterns first.
const MATCHERS: [string, RegExp][] = [
  ["opus", /opus/],
  ["sonnet", /sonnet/],
  ["haiku-3.5", /(3[.-]5[.-]haiku|haiku[.-]?(?:3[.-]5|4))/],
  ["haiku-3", /haiku/],
  ["gpt-4o-mini", /gpt-4o-mini|gpt-4\.1-mini|gpt-4\.1-nano/],
  ["gpt-4o", /gpt-4o/],
  ["gpt-4.1", /gpt-4\.1/],
  ["o-series", /\bo[134](?:-|\b)|o-series/],
];

let CUSTOM: Record<string, Partial<Rates>> = {};
try { if (process.env.AIREINS_LLM_PRICING) CUSTOM = JSON.parse(process.env.AIREINS_LLM_PRICING) || {}; } catch { CUSTOM = {}; }

const num = (v: any): number => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
const round6 = (n: number): number => Math.round((n + Number.EPSILON) * 1e6) / 1e6;

export function priceFamily(model?: string | null): string | null {
  const m = String(model || "").toLowerCase();
  for (const [family, rx] of MATCHERS) if (rx.test(m)) return family;
  return null;
}

// Cost in USD for a usage record. Accepts Anthropic-style and snake_case/camelCase field names.
export function costFor(model: string | null | undefined, usage: any = {}): { costUsd: number; family: string | null; matched: boolean } {
  const family = priceFamily(model);
  const rates = family ? { ...DEFAULT_PRICES[family], ...(CUSTOM[family] || {}) } : null;
  if (!rates) return { costUsd: 0, family: null, matched: false };
  const inTok = num(usage.input_tokens ?? usage.inputTokens);
  const outTok = num(usage.output_tokens ?? usage.outputTokens);
  const cacheRead = num(usage.cache_read_tokens ?? usage.cache_read_input_tokens ?? usage.cacheReadTokens);
  const cacheWrite = num(usage.cache_write_tokens ?? usage.cache_creation_input_tokens ?? usage.cacheWriteTokens);
  const usd = (inTok * (rates.in || 0) + outTok * (rates.out || 0) + cacheRead * (rates.cacheRead || 0) + cacheWrite * (rates.cacheWrite || 0)) / PER;
  return { costUsd: round6(usd), family, matched: true };
}

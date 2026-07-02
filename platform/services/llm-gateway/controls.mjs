// Reins LLM gateway — P3b control primitives: per-token rate limiting (quota), model aliases,
// and a circuit breaker for the control-plane fetch. Pure/injectable-time so they unit-test cleanly.

// Sliding-window rate limiter. allow(key, now) → false once `max` hits land within `windowMs`.
export class RateLimiter {
  constructor(max, windowMs) { this.max = max; this.windowMs = windowMs; this.hits = new Map(); }
  allow(key, now = Date.now()) {
    const cut = now - this.windowMs;
    const arr = (this.hits.get(key) || []).filter((t) => t > cut);
    if (arr.length >= this.max) { this.hits.set(key, arr); return false; }
    arr.push(now);
    this.hits.set(key, arr);
    if (this.hits.size > 5000) for (const [k, v] of this.hits) if (!v.length || v[v.length - 1] < cut) this.hits.delete(k);
    return true;
  }
}

// Circuit breaker: after `threshold` consecutive failures, open for `cooldownMs` (fast-fail without
// hammering a down dependency); allow a single probe once cooldown elapses; success() closes it.
export class CircuitBreaker {
  constructor(threshold = 3, cooldownMs = 15000) { this.threshold = threshold; this.cooldownMs = cooldownMs; this.failures = 0; this.openedAt = 0; }
  allow(now = Date.now()) {
    if (this.failures < this.threshold) return true;      // closed
    return now - this.openedAt >= this.cooldownMs;        // open → allow one probe after cooldown (half-open)
  }
  success() { this.failures = 0; this.openedAt = 0; }
  failure(now = Date.now()) { this.failures++; if (this.failures >= this.threshold) this.openedAt = now; }
  get open() { return this.failures >= this.threshold; }
}

// Per-key requests/minute gate with a per-call limit (org limits vary, so the ceiling is passed in,
// not baked into a class). maxPerMin ≤ 0 → unlimited. Shared module store, self-pruning.
const _rlStore = new Map();
export function withinRate(key, maxPerMin, now = Date.now()) {
  if (!maxPerMin || maxPerMin <= 0) return true;
  const cut = now - 60_000;
  const arr = (_rlStore.get(key) || []).filter((t) => t > cut);
  if (arr.length >= maxPerMin) { _rlStore.set(key, arr); return false; }
  arr.push(now);
  _rlStore.set(key, arr);
  if (_rlStore.size > 5000) for (const [k, v] of _rlStore) if (!v.length || v[v.length - 1] < cut) _rlStore.delete(k);
  return true;
}

// Rewrite a friendly model alias (e.g. "reins-fast" → "claude-haiku-4-5") in the request body.
// Returns { body, aliased } — body unchanged (same Buffer) when no alias applies or parse fails.
export function applyAlias(bodyBuf, aliases) {
  if (!aliases || typeof aliases !== "object" || !Object.keys(aliases).length) return { body: bodyBuf, aliased: null };
  try {
    const j = JSON.parse(bodyBuf.toString("utf8"));
    const to = j && typeof j.model === "string" ? aliases[j.model] : null;
    if (to && typeof to === "string") {
      const from = j.model;
      j.model = to;
      return { body: Buffer.from(JSON.stringify(j)), aliased: { from, to } };
    }
  } catch { /* forward original */ }
  return { body: bodyBuf, aliased: null };
}

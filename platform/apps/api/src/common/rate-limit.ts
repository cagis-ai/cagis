// Minimal in-memory sliding-window rate limiter. Per-instance (adequate for pilot scale; move to
// Redis for multi-replica). allow(key) returns false once `max` hits occur within `windowMs`.
export class RateLimiter {
  private hits = new Map<string, number[]>();
  constructor(private readonly max: number, private readonly windowMs: number) {}

  allow(key: string): boolean {
    const now = Date.now();
    const cut = now - this.windowMs;
    const arr = (this.hits.get(key) || []).filter((t) => t > cut);
    if (arr.length >= this.max) {
      this.hits.set(key, arr);
      return false;
    }
    arr.push(now);
    this.hits.set(key, arr);
    if (this.hits.size > 5000) {
      for (const [k, v] of this.hits) if (!v.length || v[v.length - 1] < cut) this.hits.delete(k); // crude prune
    }
    return true;
  }
}

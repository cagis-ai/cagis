import { CanActivate, ExecutionContext, HttpException, Injectable } from "@nestjs/common";

// Lightweight in-memory per-IP fixed-window rate limit for the PUBLIC webhooks (Twilio/Teams),
// which sit outside the agent-token/JWT auth. Single-process — matches the rest of the app
// (revisit for horizontal scale). Tunable via WEBHOOK_RATE_MAX / WEBHOOK_RATE_WINDOW_MS.
@Injectable()
export class WebhookThrottleGuard implements CanActivate {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();
  private readonly max = Number(process.env.WEBHOOK_RATE_MAX || 120);
  private readonly windowMs = Number(process.env.WEBHOOK_RATE_WINDOW_MS || 60000);

  canActivate(ctx: ExecutionContext): boolean {
    const req: any = ctx.switchToHttp().getRequest();
    const fwd = String(req.headers?.["x-forwarded-for"] || "").split(",")[0].trim();
    const ip = fwd || req.ip || req.socket?.remoteAddress || "unknown";
    const now = Date.now();
    // Opportunistic sweep so the map can't grow unbounded.
    if (this.hits.size > 10000) for (const [k, v] of this.hits) if (v.resetAt < now) this.hits.delete(k);
    const e = this.hits.get(ip);
    if (!e || e.resetAt < now) {
      this.hits.set(ip, { count: 1, resetAt: now + this.windowMs });
      return true;
    }
    if (++e.count > this.max) throw new HttpException("Too Many Requests", 429);
    return true;
  }
}

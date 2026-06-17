import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Approval, Org } from "../models";
import { randomBytes } from "node:crypto";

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

  async listByOrg(orgId: string, limit = 100) {
    const rows = await this.approvals.findAll({ where: { orgId }, order: [["created_at", "DESC"]], limit });
    return rows.map((a) => this.rowView(a));
  }

  async listByUser(userId: string, limit = 100) {
    const rows = await this.approvals.findAll({ where: { userId }, order: [["created_at", "DESC"]], limit });
    return rows.map((a) => this.rowView(a));
  }

  get(id: string) {
    return this.approvals.findByPk(id);
  }
}

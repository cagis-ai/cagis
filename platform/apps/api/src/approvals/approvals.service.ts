import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Approval, User } from "../models";
import { randomBytes } from "node:crypto";
import { Op } from "sequelize";

// Audit-only store for governance decisions. `logAuto` records each policy verdict and
// `list` powers the dashboard Audit page. (Remote resolution / escalation was removed
// when the channel + question infra was cut.)
@Injectable()
export class ApprovalsService {
  constructor(
    @InjectModel(Approval) private readonly approvals: typeof Approval,
    @InjectModel(User) private readonly users: typeof User,
  ) {}

  private rowView(a: Approval, ident?: { name: string | null; email: string | null }) {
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
      // Who the agent acted as. Resolved from users in one batch query (no N+1); null if the user
      // was since deleted. Admins see this + can filter by it; members only ever see their own rows.
      userId: a.userId,
      userName: ident?.name ?? null,
      userEmail: ident?.email ?? null,
      createdAt: a.createdAt,
      resolvedAt: a.resolvedAt,
    };
  }

  // Resolve an employee filter — a user id, or a case-insensitive username/email fragment — to the
  // set of matching user ids WITHIN the org. Returns [] when nothing matches, so the caller shows
  // zero rows (never the whole org). Org-scoped so an admin can't probe users in other tenants.
  private async resolveEmployeeIds(orgId: string, employee: string): Promise<string[]> {
    const q = String(employee || "").trim().slice(0, 120);
    if (!q) return [];
    // Canonical UUID shape only — a loose 36-char [hex-] test would let a malformed value reach the
    // uuid column and make Postgres raise 22P02 (→ 500) instead of the documented "unmatched → zero
    // rows". Non-canonical strings fall through to the text-column substring branch below.
    if (/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(q)) {
      const u = await this.users.findOne({ where: { id: q, orgId }, attributes: ["id"] });
      return u ? [String(u.id)] : [];
    }
    const like = `%${q.replace(/[%_\\]/g, (m) => "\\" + m)}%`;
    const rows = await this.users.findAll({
      where: { orgId, [Op.or]: [{ username: { [Op.iLike]: like } }, { email: { [Op.iLike]: like } }] },
      attributes: ["id"],
    });
    return rows.map((r) => String(r.id));
  }

  // status: one of the decision outcomes "allow" | "deny" | "ask"; anything else = no filter.
  private statusWhere(status?: string): any {
    return ["allow", "deny", "ask"].includes(status || "") ? { status } : {};
  }

  // Paginated, filtered audit list. scope = { orgId } (admins) or { userId } (members).
  // Returns rows + total (for the active filter) + per-outcome counts (for the tabs).
  async list(f: { orgId?: string; userId?: string; employee?: string; q?: string; status?: string; from?: string; to?: string; page?: number; pageSize?: number }) {
    const base: any = {};
    if (f.orgId) base.orgId = f.orgId;
    if (f.userId) base.userId = f.userId;
    // Admin-only employee filter. Members are already pinned to their own userId upstream (and we
    // never overwrite it here), so this can only narrow an admin's org-wide view. An id/name that
    // matches no one yields `IN (NULL)` → zero rows, not the whole org.
    if (f.employee && f.orgId && !f.userId) {
      base.userId = { [Op.in]: await this.resolveEmployeeIds(f.orgId, f.employee) };
    }
    // Free-text search over the "Action" column (subject/summary), case-insensitive. A top-level
    // [Op.or] AND-s with the other filters + the counts (which use `base`), so results and tab
    // counts both honour the search. Wildcards escaped so a literal % / _ isn't a wildcard.
    const q = String(f.q || "").trim().slice(0, 200);
    if (q) {
      const like = `%${q.replace(/[%_\\]/g, (m) => "\\" + m)}%`;
      base[Op.or] = [{ subject: { [Op.iLike]: like } }, { summary: { [Op.iLike]: like } }];
    }
    if (f.from || f.to) {
      base.createdAt = {};
      if (f.from) base.createdAt[Op.gte] = new Date(f.from);
      if (f.to) base.createdAt[Op.lte] = new Date(f.to);
    }
    const pageSize = Math.min(Math.max(Number(f.pageSize) || 25, 1), 100);
    const page = Math.max(Number(f.page) || 1, 1);
    const { rows, count } = await this.approvals.findAndCountAll({
      where: { ...base, ...this.statusWhere(f.status) },
      order: [["created_at", "DESC"]],
      limit: pageSize,
      offset: (page - 1) * pageSize,
    });
    // Batch-resolve the identities for just this page (one query, no N+1).
    const ids = [...new Set(rows.map((r) => r.userId).filter(Boolean))];
    const users = ids.length ? await this.users.findAll({ where: { id: { [Op.in]: ids } }, attributes: ["id", "username", "email"] }) : [];
    const byId = new Map(users.map((u) => [String(u.id), { name: u.username || null, email: u.email || null }]));
    const [all, allow, deny, ask] = await Promise.all([
      this.approvals.count({ where: base }),
      this.approvals.count({ where: { ...base, status: "allow" } }),
      this.approvals.count({ where: { ...base, status: "deny" } }),
      this.approvals.count({ where: { ...base, status: "ask" } }),
    ]);
    return { rows: rows.map((a) => this.rowView(a, byId.get(String(a.userId)))), total: count, page, pageSize, counts: { all, allow, deny, ask } };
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

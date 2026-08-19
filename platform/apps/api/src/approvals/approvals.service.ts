import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Approval, User, ChainHead } from "../models";
import { randomBytes, createHash } from "node:crypto";
import { Op } from "sequelize";

// --- Tamper-evident hash chain over the governance-decision log (per org) ---
const GENESIS = "0".repeat(64);
// The immutable fields whose integrity the chain protects. createdAt is hashed as epoch-ms (round-trips
// exactly through timestamptz, unlike ISO formatting edge cases).
function contentString(a: any): string {
  return JSON.stringify({
    id: a.id, orgId: a.orgId, userId: a.userId ?? null, source: a.source ?? null,
    toolName: a.toolName ?? null, subject: a.subject ?? null, risk: a.risk ?? null,
    status: a.status ?? null, decidedBy: a.decidedBy ?? null, reason: a.reason ?? null,
    createdAt: a.createdAt ? new Date(a.createdAt).getTime() : null,
  });
}
function computeRowHash(prevHash: string, seq: number, a: any): string {
  return createHash("sha256").update(`${a.orgId}|${seq}|${prevHash}|${contentString(a)}`).digest("hex");
}

// Audit-only store for governance decisions. `logAuto` records each policy verdict and
// `list` powers the dashboard Audit page. (Remote resolution / escalation was removed
// when the channel + question infra was cut.)
@Injectable()
export class ApprovalsService {
  constructor(
    @InjectModel(Approval) private readonly approvals: typeof Approval,
    @InjectModel(User) private readonly users: typeof User,
    @InjectModel(ChainHead) private readonly chainHeads: typeof ChainHead,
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

  // Log an instant auto-decision (allow/deny/ask by policy) to the audit trail, appending it to the
  // per-org tamper-evident hash chain. Serialized per org with a Postgres advisory lock inside a txn
  // so concurrent decisions can't fork the chain. Never throws (fire-and-forget caller); on a chain
  // error the row is still recorded UNCHAINED so no decision is lost.
  async logAuto(data: { orgId: string; userId: string; toolName?: string; subject?: string; risk?: string; decision: string; reason?: string }) {
    const now = new Date();
    const row: any = {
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
    };
    const seqz = this.approvals.sequelize!;
    try {
      await seqz.transaction(async (t) => {
        // Serialize per org so two concurrent decisions can't read the same head and fork the chain.
        await seqz.query("SELECT pg_advisory_xact_lock(hashtext($1)::int8)", { bind: [String(data.orgId)], transaction: t });
        const head = await this.approvals.findOne({ where: { orgId: data.orgId, seq: { [Op.ne]: null } }, order: [["seq", "DESC"]], transaction: t });
        const seq = (head ? Number(head.seq) : 0) + 1;
        const prevHash = head?.rowHash || GENESIS;
        const rowHash = computeRowHash(prevHash, seq, row);
        await this.approvals.create({ ...row, seq, prevHash, rowHash }, { transaction: t });
        // Advance the per-org head anchor (monotonic under the advisory lock) so a later verify can
        // detect tail truncation — deleting the newest rows would leave head_seq ahead of the max row.
        await this.chainHeads.upsert({ orgId: data.orgId, headSeq: seq, headHash: rowHash, updatedAt: new Date() }, { transaction: t });
      });
    } catch {
      await this.approvals.create(row).catch(() => {}); // fallback: record unchained rather than lose the decision
    }
  }

  // Walk the ENTIRE per-org hash chain (streamed in ordered batches — no fixed cap) and report the
  // first break: mutation, interior deletion/insertion (seq gap), or reorder (prev-hash mismatch).
  // Then compare the chain's tail to the persisted head anchor to catch TAIL TRUNCATION (deleting the
  // newest rows, which would otherwise leave a valid-looking prefix). Only chained rows (seq set)
  // participate — legacy pre-chain rows are counted as `unchained` but not verified.
  async verifyChain(orgId: string) {
    const total = await this.approvals.count({ where: { orgId } });
    const chainedCount = await this.approvals.count({ where: { orgId, seq: { [Op.ne]: null } } });
    if (!chainedCount) return { ok: true, chained: 0, total, unchained: total };
    const anchor = await this.chainHeads.findByPk(orgId);
    const BATCH = 10000;
    let expectPrev = GENESIS, processed = 0;
    let last: Approval | null = null;
    for (let offset = 0; ; offset += BATCH) {
      const rows = await this.approvals.findAll({ where: { orgId, seq: { [Op.ne]: null } }, order: [["seq", "ASC"]], limit: BATCH, offset });
      if (!rows.length) break;
      for (const r of rows) {
        const seq = Number(r.seq);
        const expectedSeq = processed + 1;
        if (seq !== expectedSeq) return { ok: false, chained: chainedCount, total, brokenAtSeq: expectedSeq, reason: `sequence gap near ${seq} — a chained row was deleted or inserted` };
        if ((r.prevHash || "") !== expectPrev) return { ok: false, chained: chainedCount, total, brokenAtSeq: seq, reason: "previous-hash link mismatch — a row was altered or reordered" };
        if (computeRowHash(r.prevHash, seq, r) !== r.rowHash) return { ok: false, chained: chainedCount, total, brokenAtSeq: seq, reason: "row content no longer matches its hash — tampered" };
        expectPrev = r.rowHash!; last = r; processed++;
      }
      if (rows.length < BATCH) break;
    }
    // Tail-truncation check: the highest present row must match the recorded head anchor. A shortfall
    // means the newest chained rows were deleted. (Legacy chains predating the anchor have none → skip.)
    if (anchor) {
      const lastSeq = last ? Number(last.seq) : 0;
      if (lastSeq < Number(anchor.headSeq)) {
        return { ok: false, chained: chainedCount, total, brokenAtSeq: Number(anchor.headSeq), reason: `chain truncated — ${Number(anchor.headSeq) - lastSeq} newest decision(s) above seq ${lastSeq} were deleted` };
      }
      if (last && last.rowHash !== anchor.headHash) {
        return { ok: false, chained: chainedCount, total, brokenAtSeq: lastSeq, reason: "head-hash mismatch — the latest decision was altered" };
      }
    }
    return { ok: true, chained: processed, total, unchained: total - processed, throughSeq: last ? Number(last.seq) : 0, head: last?.rowHash };
  }

  get(id: string) {
    return this.approvals.findByPk(id);
  }
}

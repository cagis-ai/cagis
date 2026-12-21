import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Approval, User, ChainHead } from "../models";
import { randomBytes } from "node:crypto";
import { Op } from "sequelize";
import { WebhooksService } from "../webhooks/webhooks.service";
import { GENESIS, CHAIN_ALG as SHARED_CHAIN_ALG, hashRow, signCheckpoint } from "../common/chain";
import { AGENT_IDS, DEFAULT_AGENT, isAgentId, normalizeAgent } from "../common/agent-source";
import { storableScalar } from "../common/storable-text";

// --- Tamper-evident hash chain over the governance-decision log (per org) ---
// Rows are KEYED (HMAC, see common/chain.ts chainKey): a DB-only actor without the signing secret can't
// recompute valid row hashes, so rewriting/forging history is caught. verify enforces HMAC by SERVER
// POLICY (it does NOT trust the row's attacker-writable hashAlg column); genuine legacy sha256 rows
// require a re-key or the opt-in AUDIT_ALLOW_LEGACY_SHA256=1 mode. An in-DB DELETE/TRUNCATE of rows +
// the anchor is only detectable via the out-of-band signed checkpoint (now emitted per decision).
export const CHAIN_ALG = SHARED_CHAIN_ALG;

// The immutable fields whose integrity the chain protects. createdAt is hashed as epoch-ms (round-trips
// exactly through timestamptz). v2 (content_ver=2) ADDITIONALLY binds the matched rule id + the
// effective-policy snapshot hash (#2), so "why was this allowed" is itself tamper-evident and the
// decision is deterministically replayable. v1 (content_ver null — legacy rows) stays byte-identical to
// the original formula so pre-existing chained rows still verify. content_ver rides INSIDE the hashed
// payload (the `v` key), so downgrading a v2 row to v1 to strip those fields changes the hash → caught.
function contentString(a: any): string {
  const base = {
    id: a.id, orgId: a.orgId, userId: a.userId ?? null, source: a.source ?? null,
    toolName: a.toolName ?? null, subject: a.subject ?? null, risk: a.risk ?? null,
    status: a.status ?? null, decidedBy: a.decidedBy ?? null, reason: a.reason ?? null,
    createdAt: a.createdAt ? new Date(a.createdAt).getTime() : null,
  };
  if (Number(a.contentVer) >= 2) {
    return JSON.stringify({ v: 2, ...base, matchedRuleId: a.matchedRuleId ?? null, policyHash: a.policyHash ?? null });
  }
  return JSON.stringify(base);
}
export function computeRowHash(alg: string, prevHash: string, seq: number, a: any): string {
  return hashRow(alg, a.orgId, seq, prevHash, contentString(a));
}
// Signature over a checkpoint statement — proves CAGIS emitted this head record (authenticity).
export function checkpointSig(orgId: string, throughSeq: number, headHash: string, ts: string): string {
  return signCheckpoint(orgId, throughSeq, headHash, ts);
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
    private readonly webhooks: WebhooksService,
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
  async list(f: { orgId?: string; userId?: string; employee?: string; q?: string; status?: string; risk?: string; tool?: string; source?: string | null; from?: string; to?: string; page?: number; pageSize?: number }) {
    const base: any = {};
    if (f.orgId) base.orgId = f.orgId;
    if (f.userId) base.userId = f.userId;
    // Agent filter (the controller has already parsed it with agentFilter → a canonical id). Re-checked
    // here as defence in depth: a value outside the vocabulary matches NO rows rather than being dropped
    // (dropping would widen the view to every agent). The buckets partition the log, so every row is in
    // exactly one: claude-code also matches legacy rows with no recorded source (a missing source means an
    // old Claude Code plugin); `other` is "anything unrecognised", so besides the literal "other" it matches
    // every non-NULL source that is not another known id, which reaches the free text the removed
    // /v1/approvals endpoint stored. ANDs into `base`, so the tab counts honour it too.
    if (f.source) {
      if (!isAgentId(f.source)) base.source = { [Op.in]: [] };
      else if (f.source === DEFAULT_AGENT) base.source = { [Op.or]: [DEFAULT_AGENT, null] };
      else if (f.source === "other") base.source = { [Op.notIn]: AGENT_IDS.filter((id) => id !== "other"), [Op.not]: null };
      else base.source = f.source;
    }
    // Risk + tool filters power the security-overview tile drill-downs ("High-risk actions",
    // "Most-blocked tools"). Risk is an allow-list (a bogus value is ignored, never a literal); tool is
    // an exact tool_name match, bounded. Both AND into `base` so the tab counts honour them too.
    if (["low", "medium", "high"].includes(String(f.risk || ""))) base.risk = f.risk;
    if (f.tool) base.toolName = String(f.tool).slice(0, 200);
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
  // `source` is the agent id the client reported. It is normalised HERE, before the row hash is computed
  // (contentString binds it), so the chained value is always one of AGENT_IDS. Attribution only.
  // Every other text value is made STORABLE here too (common/storable-text), for the same reason: verify
  // recomputes the hash over what Postgres returns, so a value Postgres would alter on the way in (a lone
  // surrogate from cutting an emoji, a NUL, a number in a text column) must be fixed BEFORE it is hashed,
  // or that row (and verify for the whole org from then on) reads as tampered.
  async logAuto(data: { orgId: string; userId: string; source?: unknown; toolName?: unknown; subject?: unknown; risk?: unknown; decision: string; reason?: unknown; matchedRuleId?: string | null; policyHash?: string | null; sessionId?: unknown; cwd?: unknown }) {
    const now = new Date();
    const row: any = {
      id: "ap_" + randomBytes(12).toString("hex"),
      orgId: data.orgId,
      userId: data.userId,
      source: normalizeAgent(data.source),
      toolName: storableScalar(data.toolName, 200) ?? null,
      summary: null,
      subject: storableScalar(data.subject) ?? null,
      risk: storableScalar(data.risk) ?? null,
      cwd: storableScalar(data.cwd, 500) ?? null,
      sessionId: storableScalar(data.sessionId, 200) ?? null, // #15 — correlate the decision to its session (powers coverage attestation)
      status: data.decision,
      decidedBy: "policy",
      reason: storableScalar(data.reason) ?? null, // may quote client-sent DLP detector names
      // #2 — bind the decision to the rule that fired + a content hash of the effective policy in force
      // at evaluate() time, so a past decision can be deterministically re-derived (the snapshot itself
      // is stored content-addressed in policy_snapshots). content_ver=2 pulls these into the row hash.
      matchedRuleId: storableScalar(data.matchedRuleId) ?? null,
      policyHash: storableScalar(data.policyHash) ?? null,
      contentVer: 2,
      createdAt: now,
      resolvedAt: now,
    };
    const seqz = this.approvals.sequelize!;
    let committedSeq = 0;
    let committedHash = "";
    try {
      await seqz.transaction(async (t) => {
        // Serialize per org so two concurrent decisions can't read the same head and fork the chain.
        await seqz.query("SELECT pg_advisory_xact_lock(hashtext($1)::int8)", { bind: [String(data.orgId)], transaction: t });
        const head = await this.approvals.findOne({ where: { orgId: data.orgId, seq: { [Op.ne]: null } }, order: [["seq", "DESC"]], transaction: t });
        const seq = (head ? Number(head.seq) : 0) + 1;
        const prevHash = head?.rowHash || GENESIS;
        const rowHash = computeRowHash(CHAIN_ALG, prevHash, seq, row);
        await this.approvals.create({ ...row, seq, prevHash, rowHash, hashAlg: CHAIN_ALG }, { transaction: t });
        // Advance the per-org head anchor (monotonic under the advisory lock) so a later verify can
        // detect tail truncation — deleting the newest rows would leave head_seq ahead of the max row.
        await this.chainHeads.upsert({ orgId: data.orgId, headSeq: seq, headHash: rowHash, updatedAt: new Date() }, { transaction: t });
        committedSeq = seq;
        committedHash = rowHash;
      });
    } catch {
      await this.approvals.create(row).catch(() => {}); // fallback: record unchained rather than lose the decision
    }
    // #10 — CONTINUOUS out-of-band anchoring: emit a signed checkpoint on EVERY committed decision (not
    // every Nth), so a subscribed SIEM holds an append-only record of the head after each row. A later
    // rewrite is then detectable even by a server-secret holder, against the copy delivered before the
    // compromise. Built from the in-hand head (no extra DB read); fire-and-forget; no-op with no
    // subscriber. deliver() is internally rate/health-managed, so a busy chain can't stampede a SIEM.
    if (committedSeq) {
      const ts = new Date().toISOString();
      const cp = { orgId: data.orgId, throughSeq: committedSeq, headHash: committedHash, alg: CHAIN_ALG, ts, sig: checkpointSig(data.orgId, committedSeq, committedHash, ts) };
      this.webhooks.deliver(data.orgId, "audit.checkpoint", cp).catch(() => {});
    }
  }

  // A SIGNED statement of the current chain head, for out-of-band archival (webhook/SIEM or the admin
  // endpoint). Comparing the live chain against a previously-archived checkpoint reveals a rewrite of
  // history up to that point — even one made by a server-secret holder — because the external copy
  // was recorded before the compromise.
  async checkpoint(orgId: string) {
    const anchor = await this.chainHeads.findByPk(orgId);
    const throughSeq = anchor ? Number(anchor.headSeq) : 0;
    const headHash = anchor?.headHash || GENESIS;
    const ts = new Date().toISOString();
    return { orgId, throughSeq, headHash, alg: CHAIN_ALG, ts, sig: checkpointSig(orgId, throughSeq, headHash, ts) };
  }

  // Walk the ENTIRE per-org hash chain (streamed in ordered batches — no fixed cap) and report the
  // first break: mutation, interior deletion/insertion (seq gap), or reorder (prev-hash mismatch).
  // Then compare the chain's tail to the persisted head anchor to catch TAIL TRUNCATION (deleting the
  // newest rows, which would otherwise leave a valid-looking prefix). Only chained rows (seq set)
  // participate — legacy pre-chain rows are counted as `unchained` but not verified.
  async verifyChain(orgId: string, opts: { sinceSeq?: number; sinceHash?: string } = {}) {
    const total = await this.approvals.count({ where: { orgId } });
    const chainedCount = await this.approvals.count({ where: { orgId, seq: { [Op.ne]: null } } });
    const wantCp = !!(opts.sinceSeq && opts.sinceHash);
    if (!chainedCount) {
      // Nothing to walk. If an archived out-of-band checkpoint expects a row, an EMPTY chain proves the
      // history was erased/truncated (a DB actor can DELETE the rows AND the anchor, but not the copy a
      // SIEM already received). This MUST precede the empty short-circuit, or a full erase reads clean.
      if (wantCp) return { ok: false, chained: 0, total, brokenAtSeq: Number(opts.sinceSeq), reason: `chain is empty but an archived checkpoint expects seq ${opts.sinceSeq} — history was erased` };
      return { ok: true, chained: 0, total, unchained: total };
    }
    const anchor = await this.chainHeads.findByPk(orgId);
    // The verification algorithm is fixed by SERVER POLICY (HMAC), NOT read from the row's
    // attacker-writable hashAlg column — otherwise a DB-only actor could relabel EVERY row "sha256"
    // and recompute unkeyed hashes (no SESSION_SECRET needed) to forge the whole chain. Genuine legacy
    // (pre-hardening) sha256 rows need a re-key, or the opt-in weaker AUDIT_ALLOW_LEGACY_SHA256=1 mode.
    const legacyMode = process.env.AUDIT_ALLOW_LEGACY_SHA256 === "1";
    const BATCH = 10000;
    let expectPrev = GENESIS, processed = 0, atCheckpoint: string | null = null;
    let last: Approval | null = null;
    for (let offset = 0; ; offset += BATCH) {
      const rows = await this.approvals.findAll({ where: { orgId, seq: { [Op.ne]: null } }, order: [["seq", "ASC"]], limit: BATCH, offset });
      if (!rows.length) break;
      for (const r of rows) {
        const seq = Number(r.seq);
        const expectedSeq = processed + 1;
        if (seq !== expectedSeq) return { ok: false, chained: chainedCount, total, brokenAtSeq: expectedSeq, reason: `sequence gap near ${seq} — a chained row was deleted or inserted` };
        if ((r.prevHash || "") !== expectPrev) return { ok: false, chained: chainedCount, total, brokenAtSeq: seq, reason: "previous-hash link mismatch — a row was altered or reordered" };
        // Recompute with the SERVER-fixed algorithm (HMAC by default — see legacyMode). A DB actor
        // without SESSION_SECRET can't produce a matching keyed hash, so any content edit OR a
        // wholesale sha256 downgrade fails here regardless of what hashAlg the rows claim.
        const alg = legacyMode ? ((r as any).hashAlg || "sha256") : "hmac-sha256";
        if (computeRowHash(alg, r.prevHash, seq, r) !== r.rowHash) return { ok: false, chained: chainedCount, total, brokenAtSeq: seq, reason: legacyMode ? "row content no longer matches its hash — tampered" : "row is not a valid keyed (HMAC) hash — tampered or downgraded" };
        if (opts.sinceSeq && seq === Number(opts.sinceSeq)) atCheckpoint = r.rowHash!;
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
    // Out-of-band anchor: compare against a previously-archived checkpoint {sinceSeq, sinceHash}. A
    // divergence means history at/before that point was rewritten (caught even if the attacker has the
    // server secret, because the archived copy predates the compromise).
    if (opts.sinceSeq && opts.sinceHash) {
      if (atCheckpoint === null) return { ok: false, chained: chainedCount, total, brokenAtSeq: Number(opts.sinceSeq), reason: `archived checkpoint seq ${opts.sinceSeq} is missing from the chain — history was truncated or rewritten` };
      if (atCheckpoint !== opts.sinceHash) return { ok: false, chained: chainedCount, total, brokenAtSeq: Number(opts.sinceSeq), reason: `chain diverges from the archived checkpoint at seq ${opts.sinceSeq} — history was rewritten` };
    }
    return { ok: true, chained: processed, total, unchained: total - processed, throughSeq: last ? Number(last.seq) : 0, head: last?.rowHash };
  }

  get(id: string) {
    return this.approvals.findByPk(id);
  }
}

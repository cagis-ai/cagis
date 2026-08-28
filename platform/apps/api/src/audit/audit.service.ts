import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { AuditLog, AuditChainHead } from "../models";
import { generateId } from "../common/crypto";
import { GENESIS, CHAIN_ALG, hashRow, signCheckpoint } from "../common/chain";
import { Op } from "sequelize";

// The immutable admin-audit fields the chain protects. ts is hashed as epoch-ms; detail as canonical JSON.
function contentString(a: any): string {
  return JSON.stringify({
    id: a.id, orgId: a.orgId, actorId: a.actorId ?? null, actorUsername: a.actorUsername ?? null,
    action: a.action ?? null, resource: a.resource ?? null,
    detail: a.detail === undefined ? null : a.detail,
    ts: a.ts ? new Date(a.ts).getTime() : null,
  });
}
export function computeAuditRowHash(alg: string, prevHash: string, seq: number, a: any): string {
  return hashRow(alg, a.orgId, seq, prevHash, contentString(a));
}

// Process-local counter of audit records that could not be durably CHAINED (fell back to unchained, or
// were lost). Non-zero means the tamper-evident guarantee has gaps — surfaced on verify + via a SIEM
// alert so it can't pass silently. (Full transactional fail-closed — rolling back the config change
// itself when its audit can't be chained — is the deeper follow-up; it needs a txn threaded through the
// ~27 mutation call sites.)
let droppedWrites = 0;
export function auditDroppedWrites(): number { return droppedWrites; }

// Admin-action audit trail, now APPENDED TO A PER-ORG TAMPER-EVIDENT HASH CHAIN (#1). record() chains
// each privileged config change; a DB-only actor can't alter/delete history without failing verify.
@Injectable()
export class AuditService {
  constructor(
    @InjectModel(AuditLog) private readonly logs: typeof AuditLog,
    @InjectModel(AuditChainHead) private readonly heads: typeof AuditChainHead,
  ) {}

  async record(orgId: string, actor: { id?: string; username?: string } | null, action: string, resource?: string | null, detail?: any): Promise<void> {
    if (!orgId) return;
    const row: any = {
      id: generateId(),
      orgId,
      actorId: actor?.id || null,
      actorUsername: actor?.username || null,
      action: String(action).slice(0, 80),
      resource: resource ? String(resource).slice(0, 200) : null,
      detail: detail ?? null,
      ts: new Date(),
    };
    const seqz = this.logs.sequelize!;
    try {
      await seqz.transaction(async (t) => {
        // Serialize per org (distinct lock namespace from the approvals chain via the ':audit' suffix)
        // so concurrent admin actions can't fork the chain.
        await seqz.query("SELECT pg_advisory_xact_lock(hashtext($1)::int8)", { bind: [String(orgId) + ":audit"], transaction: t });
        const head = await this.logs.findOne({ where: { orgId, seq: { [Op.ne]: null } }, order: [["seq", "DESC"]], transaction: t });
        const seq = (head ? Number(head.seq) : 0) + 1;
        const prevHash = head?.rowHash || GENESIS;
        const rowHash = computeAuditRowHash(CHAIN_ALG, prevHash, seq, row);
        await this.logs.create({ ...row, seq, prevHash, rowHash, hashAlg: CHAIN_ALG }, { transaction: t });
        await this.heads.upsert({ orgId, headSeq: seq, headHash: rowHash, updatedAt: new Date() }, { transaction: t });
      });
    } catch (e: any) {
      // Chaining failed. Never lose the record: write it UNCHAINED, and make the gap LOUD (a monotonic
      // counter, surfaced on verify + logged) rather than swallow it silently, so a tamper-evidence gap
      // in the admin trail is visible. (External SIEM anchoring of THIS chain is a follow-up — it needs
      // the webhooks↔audit module cycle decoupled; the approvals chain already anchors continuously.)
      droppedWrites++;
      await this.logs.create(row).catch(() => { /* even the unchained write failed — the counter is the signal */ });
      console.warn(`[audit] chain write FAILED for ${action} (dropped=${droppedWrites}): ${e?.message || e}`);
    }
  }

  // A SIGNED statement of the current audit-chain head (out-of-band archival / admin endpoint).
  async checkpoint(orgId: string) {
    const anchor = await this.heads.findByPk(orgId);
    const throughSeq = anchor ? Number(anchor.headSeq) : 0;
    const headHash = anchor?.headHash || GENESIS;
    const ts = new Date().toISOString();
    return { orgId, chain: "audit", throughSeq, headHash, alg: CHAIN_ALG, ts, sig: signCheckpoint(orgId, throughSeq, headHash, ts) };
  }

  // Walk the per-org admin-audit chain and report the first break (mutation, deletion/insertion gap,
  // reorder), then compare the tail to the head anchor (tail-truncation), and optionally against a
  // previously-archived checkpoint. Mirrors approvals.verifyChain; HMAC is enforced by server policy.
  async verifyChain(orgId: string, opts: { sinceSeq?: number; sinceHash?: string } = {}) {
    const total = await this.logs.count({ where: { orgId } });
    const chainedCount = await this.logs.count({ where: { orgId, seq: { [Op.ne]: null } } });
    const wantCp = !!(opts.sinceSeq && opts.sinceHash);
    if (!chainedCount) {
      if (wantCp) return { ok: false, chained: 0, total, dropped: droppedWrites, brokenAtSeq: Number(opts.sinceSeq), reason: `audit chain is empty but an archived checkpoint expects seq ${opts.sinceSeq} — history was erased` };
      return { ok: true, chained: 0, total, unchained: total, dropped: droppedWrites };
    }
    const anchor = await this.heads.findByPk(orgId);
    const legacyMode = process.env.AUDIT_ALLOW_LEGACY_SHA256 === "1";
    const BATCH = 10000;
    let expectPrev = GENESIS, processed = 0, atCheckpoint: string | null = null;
    let last: AuditLog | null = null;
    for (let offset = 0; ; offset += BATCH) {
      const rows = await this.logs.findAll({ where: { orgId, seq: { [Op.ne]: null } }, order: [["seq", "ASC"]], limit: BATCH, offset });
      if (!rows.length) break;
      for (const r of rows) {
        const seq = Number(r.seq);
        const expectedSeq = processed + 1;
        if (seq !== expectedSeq) return { ok: false, chained: chainedCount, total, dropped: droppedWrites, brokenAtSeq: expectedSeq, reason: `sequence gap near ${seq} — an audit row was deleted or inserted` };
        if ((r.prevHash || "") !== expectPrev) return { ok: false, chained: chainedCount, total, dropped: droppedWrites, brokenAtSeq: seq, reason: "previous-hash link mismatch — an audit row was altered or reordered" };
        const alg = legacyMode ? ((r as any).hashAlg || "sha256") : "hmac-sha256";
        if (computeAuditRowHash(alg, r.prevHash!, seq, r) !== r.rowHash) return { ok: false, chained: chainedCount, total, dropped: droppedWrites, brokenAtSeq: seq, reason: legacyMode ? "audit row content no longer matches its hash — tampered" : "audit row is not a valid keyed (HMAC) hash — tampered or downgraded" };
        if (opts.sinceSeq && seq === Number(opts.sinceSeq)) atCheckpoint = r.rowHash!;
        expectPrev = r.rowHash!; last = r; processed++;
      }
      if (rows.length < BATCH) break;
    }
    if (anchor) {
      const lastSeq = last ? Number(last.seq) : 0;
      if (lastSeq < Number(anchor.headSeq)) return { ok: false, chained: chainedCount, total, dropped: droppedWrites, brokenAtSeq: Number(anchor.headSeq), reason: `audit chain truncated — ${Number(anchor.headSeq) - lastSeq} newest record(s) above seq ${lastSeq} were deleted` };
      if (last && last.rowHash !== anchor.headHash) return { ok: false, chained: chainedCount, total, dropped: droppedWrites, brokenAtSeq: lastSeq, reason: "head-hash mismatch — the latest audit record was altered" };
    }
    if (opts.sinceSeq && opts.sinceHash) {
      if (atCheckpoint === null) return { ok: false, chained: chainedCount, total, dropped: droppedWrites, brokenAtSeq: Number(opts.sinceSeq), reason: `archived checkpoint seq ${opts.sinceSeq} is missing from the audit chain — history was truncated or rewritten` };
      if (atCheckpoint !== opts.sinceHash) return { ok: false, chained: chainedCount, total, dropped: droppedWrites, brokenAtSeq: Number(opts.sinceSeq), reason: `audit chain diverges from the archived checkpoint at seq ${opts.sinceSeq} — history was rewritten` };
    }
    return { ok: true, chained: processed, total, unchained: total - processed, dropped: droppedWrites, throughSeq: last ? Number(last.seq) : 0, head: last?.rowHash };
  }

  async list(orgId: string, opts: { page?: number; pageSize?: number; from?: string; to?: string; action?: string } = {}) {
    const page = Math.max(1, Number(opts.page) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(opts.pageSize) || 50));
    const where: any = { orgId };
    const ts: any = {};
    if (opts.from) ts[Op.gte] = new Date(opts.from);
    if (opts.to) ts[Op.lte] = new Date(opts.to);
    if (Object.keys(ts).length) where.ts = ts;
    if (opts.action) where.action = opts.action;
    const { rows, count } = await this.logs.findAndCountAll({ where, order: [["ts", "DESC"]], limit: pageSize, offset: (page - 1) * pageSize });
    return {
      rows: rows.map((r) => ({ id: r.id, ts: r.ts, actor: r.actorUsername, action: r.action, resource: r.resource, detail: r.detail })),
      total: count,
      page,
      pageSize,
    };
  }
}

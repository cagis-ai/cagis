import { BadRequestException, Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Detection, Org, AuditBody } from "../models";
import { generateId, encryptSecret, decryptSecret } from "../common/crypto";
import { DETECTORS, scanText, scanWith, redactForStorage, compileEmailAllowlist, EmailAllow } from "./detectors";
import { compileSafe } from "./threats";
import { WebhooksService } from "../webhooks/webhooks.service";
import { Op, fn, col } from "sequelize";

const slug = (s: string) => "cd_" + String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32);

// Per-detector enforcement actions an admin can set. "default" (or absent) = built-in baseline
// (secret → block on prompt / tokenize on output / escalate on action; PII → log).
export const DLP_ACTIONS = ["allow", "log", "mask", "redact", "tokenize", "block"];

// DLP scan engine (metadata-only logging — never persists the matched value) + the per-org
// detector-action policy that the dashboard edits and the hooks enforce.
@Injectable()
export class DlpService {
  constructor(
    @InjectModel(Detection) private readonly detections: typeof Detection,
    @InjectModel(Org) private readonly orgs: typeof Org,
    @InjectModel(AuditBody) private readonly auditBodies: typeof AuditBody,
    private readonly webhooks: WebhooksService,
  ) {}

  // ---- Forensic content-review tier (redacted, encrypted body retention) ----

  // Org policy for the tier. Phase 1: form is always "redacted"; mode/retention configurable.
  //   mode "flagged" = retain only bodies with a detection; "all" = retain every body.
  async getForensicsPolicy(orgId: string): Promise<{ mode: string; form: string; retentionDays: number }> {
    const org = await this.orgs.findByPk(orgId);
    const p = (org?.forensicsPolicy as any) || {};
    return { mode: p.mode === "all" ? "all" : "flagged", form: "redacted", retentionDays: Number(p.retentionDays) || 30 };
  }

  async setForensicsPolicy(orgId: string, p: { mode?: string; retentionDays?: number }) {
    const org = await this.orgs.findByPk(orgId);
    const next: any = { ...((org?.forensicsPolicy as any) || {}) };
    if (p?.mode !== undefined) next.mode = p.mode === "all" ? "all" : "flagged";
    if (p?.retentionDays !== undefined) next.retentionDays = Math.min(365, Math.max(1, Number(p.retentionDays) || 30));
    await this.orgs.update({ forensicsPolicy: next }, { where: { id: orgId } });
    return this.getForensicsPolicy(orgId);
  }

  // Cowork transcript ingestion policy (Anthropic Compliance API session endpoints). OFF by default —
  // enabling it opts the org into retaining redacted Cowork conversation transcripts. `captureLocal`
  // additionally pulls Claude-Desktop (local) Cowork sessions, which have no server-side user filter,
  // so those are dropped-before-store for users without hosted_visibility. WHO is captured is governed
  // by the existing hosted_visibility capability (org + per-user); this policy is only the org on/off +
  // retention. Bodies are stored redacted + encrypted in the shared forensic tier (audit_bodies).
  async getCoworkPolicy(orgId: string): Promise<{ enabled: boolean; retentionDays: number; captureLocal: boolean }> {
    const org = await this.orgs.findByPk(orgId);
    const p = (org?.coworkPolicy as any) || {};
    return { enabled: p.enabled === true, retentionDays: Number(p.retentionDays) || 30, captureLocal: p.captureLocal === true };
  }

  async setCoworkPolicy(orgId: string, p: { enabled?: boolean; retentionDays?: number; captureLocal?: boolean }) {
    const org = await this.orgs.findByPk(orgId);
    const next: any = { ...((org?.coworkPolicy as any) || {}) };
    if (p?.enabled !== undefined) next.enabled = !!p.enabled;
    if (p?.captureLocal !== undefined) next.captureLocal = !!p.captureLocal;
    if (p?.retentionDays !== undefined) next.retentionDays = Math.min(365, Math.max(1, Number(p.retentionDays) || 30));
    await this.orgs.update({ coworkPolicy: next }, { where: { id: orgId } });
    return this.getCoworkPolicy(orgId);
  }

  // Redact + encrypt + store one body. Called from the OTLP ingest (extId null) and the transcript-forensic
  // ingest (extId = sessionId:messageUuid). When extId is set, dedup via the partial unique index on
  // (org_id, ext_id) — ON CONFLICT DO NOTHING — so a Stop hook re-sending the same turn never double-stores.
  async storeBody(orgId: string, userEmail: string | null, surface: string, rawText: string, hits: any[], dets: any[], retentionDays = 30, extId: string | null = null, sessionId: string | null = null) {
    const now = new Date();
    const row = {
      id: generateId(),
      orgId,
      userEmail: userEmail || null,
      ts: now,
      surface,
      form: "redacted",
      bodyEncrypted: encryptSecret(redactForStorage(rawText, dets)),
      detections: hits,
      sessionId: sessionId || null,
      extId: extId || null,
      createdAt: now,
      expiresAt: new Date(now.getTime() + retentionDays * 86400000),
    };
    if (extId) await this.auditBodies.bulkCreate([row] as any, { ignoreDuplicates: true }); // dedup on (org_id, ext_id)
    else await this.auditBodies.create(row as any);
  }

  // Paginated list (metadata only — never the encrypted body) of non-expired bodies + facets. Pass `session`
  // to narrow to one conversation (the thread view links here with a sessionId).
  async listBodies(orgId: string, opts: { page?: number; pageSize?: number; from?: string; to?: string; employee?: string; surface?: string; session?: string } = {}) {
    const page = Math.max(1, Number(opts.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(opts.pageSize) || 25));
    const where: any = { orgId, expiresAt: { [Op.gt]: new Date() } };
    const ts: any = {};
    if (opts.from) ts[Op.gte] = new Date(opts.from);
    if (opts.to) ts[Op.lte] = new Date(opts.to);
    if (Object.keys(ts).length) where.ts = ts;
    if (opts.employee) where.userEmail = opts.employee;
    if (opts.surface) where.surface = opts.surface;
    if (opts.session) where.sessionId = String(opts.session).slice(0, 200);
    const { rows, count } = await this.auditBodies.findAndCountAll({
      where, order: [["ts", "DESC"]], limit: pageSize, offset: (page - 1) * pageSize,
      attributes: { exclude: ["bodyEncrypted"] },
    });
    const distinct = async (attr: string) =>
      (await this.auditBodies.findAll({ where: { orgId }, attributes: [attr], group: [attr], raw: true })).map((r: any) => r[attr]).filter((v) => v != null).sort();
    return { rows, total: count, page, pageSize, facets: { employees: await distinct("userEmail"), surfaces: await distinct("surface") } };
  }

  // Group retained bodies into conversations by sessionId — one row per session with its turn count and time
  // span, newest conversation first. Rows with no sessionId (e.g. some OTEL bodies) and expired rows are
  // excluded; a session belongs to one user, so employee is that user's email. Org-scoped.
  async listSessions(orgId: string, opts: { page?: number; pageSize?: number; from?: string; to?: string; employee?: string } = {}) {
    const page = Math.max(1, Number(opts.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(opts.pageSize) || 25));
    const where: any = { orgId, expiresAt: { [Op.gt]: new Date() }, sessionId: { [Op.ne]: null } };
    const ts: any = {};
    if (opts.from) ts[Op.gte] = new Date(opts.from);
    if (opts.to) ts[Op.lte] = new Date(opts.to);
    if (Object.keys(ts).length) where.ts = ts;
    if (opts.employee) where.userEmail = opts.employee;
    const grouped: any[] = await this.auditBodies.findAll({
      where,
      attributes: [
        "sessionId",
        [fn("COUNT", col("id")), "turns"],
        [fn("MIN", col("ts")), "firstTs"],
        [fn("MAX", col("ts")), "lastTs"],
        [fn("MIN", col("user_email")), "employee"],
      ],
      group: ["sessionId"],
      order: [[fn("MAX", col("ts")), "DESC"]],
      limit: pageSize, offset: (page - 1) * pageSize,
      raw: true,
    });
    const total = await this.auditBodies.count({ where, distinct: true, col: "sessionId" });
    const rows = grouped.map((r) => ({ sessionId: r.sessionId, turns: Number(r.turns), firstTs: r.firstTs, lastTs: r.lastTs, employee: r.employee }));
    return { rows, total, page, pageSize };
  }

  // One conversation as an ordered thread (oldest→newest). Metadata only by default; withBodies decrypts each
  // turn's (redacted) content inline so the UI can render it as a chat — the redacted body carries no live
  // secrets. Never ships the ciphertext. Org-scoped; blank/expired sessions read as empty.
  async getSessionThread(orgId: string, sessionId: string, opts: { withBodies?: boolean } = {}) {
    const sid = String(sessionId || "").slice(0, 200);
    if (!sid) return { sessionId: sid, turns: [] };
    const rows = await this.auditBodies.findAll({
      where: { orgId, sessionId: sid, expiresAt: { [Op.gt]: new Date() } },
      order: [["ts", "ASC"]], limit: 500,
      attributes: opts.withBodies ? undefined : { exclude: ["bodyEncrypted"] },
    });
    const turns = rows.map((b) => {
      const t: any = { id: b.id, ts: b.ts, userEmail: b.userEmail, surface: b.surface, form: b.form, detections: b.detections, sessionId: b.sessionId };
      if (opts.withBodies) { try { t.body = decryptSecret(b.bodyEncrypted); } catch { t.body = "(unable to decrypt)"; } }
      return t;
    });
    return { sessionId: sid, turns };
  }

  // Decrypt + return one body (org-scoped). The redacted content carries no live secrets.
  async getBody(orgId: string, id: string) {
    const b = await this.auditBodies.findOne({ where: { id, orgId } });
    if (!b) return null;
    let body = "";
    try { body = decryptSecret(b.bodyEncrypted); } catch { body = "(unable to decrypt)"; }
    return { id: b.id, ts: b.ts, userEmail: b.userEmail, surface: b.surface, form: b.form, detections: b.detections, sessionId: b.sessionId, body };
  }

  async purgeExpiredBodies(): Promise<number> {
    return this.auditBodies.destroy({ where: { expiresAt: { [Op.lt]: new Date() } } });
  }

  // --- custom detectors (admin-defined, per org) ---
  async customDetectors(orgId: string): Promise<{ id: string; name: string; category: string; pattern: string; flags?: string }[]> {
    const org = await this.orgs.findByPk(orgId);
    return Array.isArray(org?.customDetectors) ? (org!.customDetectors as any) : [];
  }

  // Admin custom detectors run against agent-controlled content on the governance path, so they must
  // NOT be able to ReDoS it. Compile them with the linear-time RE2 engine (re2js) — never a native
  // backtracking RegExp — mirroring the custom-threat path (threats.ts). A pattern RE2 can't represent
  // (lookaround/backreferences) is rejected at add time, so a null here only means legacy data; skip it.
  private compile(custom: any[]): { id: string; name: string; category: string; re2: any }[] {
    const out: any[] = [];
    for (const c of custom || []) {
      const re2 = compileSafe(String(c.pattern || ""), String(c.flags || ""));
      if (re2) out.push({ id: c.id, name: c.name, category: c.category === "secret" ? "secret" : "pii", re2 });
    }
    return out;
  }

  async addCustomDetector(orgId: string, d: { name?: string; category?: string; pattern?: string; flags?: string }) {
    const name = String(d?.name || "").trim();
    const pattern = String(d?.pattern || "");
    if (!name || !pattern) throw new BadRequestException("name and pattern required");
    if (pattern.length > 200) throw new BadRequestException("pattern too long (max 200 characters)");
    try { new RegExp(pattern); } catch { throw new BadRequestException("invalid regex pattern"); }
    // Must compile under the linear-time RE2 engine we run detectors with (so it can't ReDoS the
    // scan path). RE2 can't represent lookahead/lookbehind/backreferences — reject those up front
    // rather than silently storing a detector that never matches.
    if (!compileSafe(pattern, String(d?.flags || ""))) throw new BadRequestException("pattern uses features unsupported by the safe (linear-time) engine — avoid lookahead/lookbehind and backreferences");
    const org = await this.orgs.findByPk(orgId);
    const list = Array.isArray(org?.customDetectors) ? [...(org!.customDetectors as any[])] : [];
    if (list.length >= 100) throw new BadRequestException("too many custom detectors (max 100) — every detector runs on each scan");
    let id = slug(name); let n = 1;
    while (list.some((x) => x.id === id) || DETECTORS.some((b) => b.id === id)) id = slug(name) + "_" + ++n;
    list.push({ id, name, category: d?.category === "secret" ? "secret" : "pii", pattern, flags: d?.flags || undefined });
    await this.orgs.update({ customDetectors: list }, { where: { id: orgId } });
    return { id, name, category: d?.category === "secret" ? "secret" : "pii", pattern };
  }

  async removeCustomDetector(orgId: string, id: string) {
    const org = await this.orgs.findByPk(orgId);
    const list = (Array.isArray(org?.customDetectors) ? (org!.customDetectors as any[]) : []).filter((x) => x.id !== id);
    await this.orgs.update({ customDetectors: list }, { where: { id: orgId } });
  }

  async detectorList(orgId?: string) {
    const builtin = DETECTORS.map((d) => ({ id: d.id, name: d.name, category: d.category, custom: false }));
    const custom = orgId ? (await this.customDetectors(orgId)).map((d) => ({ id: d.id, name: d.name, category: d.category, custom: true })) : [];
    return [...builtin, ...custom];
  }

  // Raw per-detector override map { detectorId: action }. Absent detector = default baseline.
  async getPolicy(orgId: string): Promise<Record<string, string>> {
    const org = await this.orgs.findByPk(orgId);
    return (org?.dlpPolicy as any) || {};
  }

  // Detectors (built-in + custom) annotated with their effective action — for the UI.
  async policyView(orgId: string) {
    const overrides = await this.getPolicy(orgId);
    const dets = await this.detectorList(orgId);
    return dets.map((d) => ({ ...d, action: overrides[d.id] || "default" }));
  }

  // Set (action in DLP_ACTIONS) or clear (action "default"/null/empty) one detector's override.
  async setDetectorAction(orgId: string, detector: string, action: string | null) {
    const known = DETECTORS.some((d) => d.id === detector) || (await this.customDetectors(orgId)).some((d) => d.id === detector);
    if (!known) throw new BadRequestException("unknown detector");
    const org = await this.orgs.findByPk(orgId);
    const map = { ...((org?.dlpPolicy as any) || {}) };
    if (action && DLP_ACTIONS.includes(action)) map[detector] = action;
    else if (action && action !== "default") throw new BadRequestException("invalid action");
    else delete map[detector]; // "default"/null → remove the override
    await this.orgs.update({ dlpPolicy: map }, { where: { id: orgId } });
    return map;
  }

  // Built-in + org custom detectors, compiled for scanWith().
  async allDetectorRx(orgId?: string) {
    return [...DETECTORS, ...(orgId ? this.compile(await this.customDetectors(orgId)) : [])];
  }

  // --- email allowlist (admin-defined, per org): internal domains / specific addresses whose emails are
  // NOT flagged as PII, while external addresses still are. Stored on the org; served to hooks via the
  // agent policy and applied server-side in scan()/retainAndScan. ---
  async getEmailAllowlist(orgId: string): Promise<{ domains: string[]; addresses: string[] }> {
    const org = await this.orgs.findByPk(orgId);
    const a = (org?.dlpAllowlist as any) || {};
    const arr = (v: any) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);
    return { domains: arr(a.domains), addresses: arr(a.addresses) };
  }

  // Compiled (Set-based) allowlist for threading into scanWith — null when the org allowlists nothing.
  async emailAllowlistRx(orgId?: string): Promise<EmailAllow> {
    return orgId ? compileEmailAllowlist(await this.getEmailAllowlist(orgId)) : null;
  }

  // Replace the org's email allowlist. Normalizes (trim/lowercase/strip leading @), validates shape, and
  // bounds the list — every entry runs on each scan, and a bad entry must never widen the flag surface.
  async setEmailAllowlist(orgId: string, list: { domains?: any; addresses?: any }): Promise<{ domains: string[]; addresses: string[] }> {
    const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
    const ADDR_RE = /^[^\s@]+@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
    const norm = (v: any) => String(v ?? "").trim().toLowerCase();
    const dedupe = (xs: string[]) => Array.from(new Set(xs)).slice(0, 200); // cap: every entry scans
    const rawDomains = Array.isArray(list?.domains) ? list!.domains : [];
    const rawAddrs = Array.isArray(list?.addresses) ? list!.addresses : [];
    const domains: string[] = [];
    for (const d of rawDomains) {
      const s = norm(d).replace(/^@/, "");
      if (!s) continue;
      if (!DOMAIN_RE.test(s)) throw new BadRequestException(`invalid domain: "${String(d).slice(0, 60)}" — use a bare domain like acme.com (no @, no path)`);
      domains.push(s);
    }
    const addresses: string[] = [];
    for (const a of rawAddrs) {
      const s = norm(a);
      if (!s) continue;
      if (!ADDR_RE.test(s)) throw new BadRequestException(`invalid email address: "${String(a).slice(0, 60)}" — use a full address like ceo@acme.com`);
      addresses.push(s);
    }
    const next = { domains: dedupe(domains), addresses: dedupe(addresses) };
    await this.orgs.update({ dlpAllowlist: next }, { where: { id: orgId } });
    return next;
  }

  async scan(text: string, orgId?: string) {
    return scanWith(text, await this.allDetectorRx(orgId), await this.emailAllowlistRx(orgId));
  }

  async record(orgId: string, source: string, userEmail: string | null, hits: { detector: string; count: number }[], action = "logged", sample: string | null = null) {
    const now = new Date();
    // `sample` is an ALREADY-REDACTED snippet (see redactedSample) captured only on paths that legitimately
    // hold the text; the metadata-only hook path passes null. Bound it defensively even so.
    const samp = sample ? String(sample).slice(0, 280) : null;
    const rows = hits.map((h) => ({ id: generateId(), orgId, ts: now, source, channel: source, detector: h.detector, action, count: h.count, userEmail, sample: samp, meta: null }));
    if (!rows.length) return;
    await this.detections.bulkCreate(rows as any);
    // Emit a PII-detection event to client webhooks (Integrations). Metadata ONLY (detector + count)
    // — the matched value never reaches here, so the scan-and-discard guarantee holds end to end.
    this.webhooks.deliver(orgId, "pii.detected", { source, action, detectors: hits, user: userEmail || null }).catch(() => {});
  }

  // Paginated + filtered detections, plus distinct facet values for the filter dropdowns.
  // Filters: date range, employee, detector, source, action (tokenize/mask/redact/block/…),
  // and category (pii|secret). Category isn't stored per row — it's derived from the detector.
  async list(orgId: string, opts: { page?: number; pageSize?: number; from?: string; to?: string; employee?: string; detector?: string; source?: string; action?: string; category?: string } = {}) {
    const page = Math.max(1, Number(opts.page) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(opts.pageSize) || 25));

    // detector → category, so we can both filter by category and annotate each row for display.
    const dets = await this.detectorList(orgId);
    const catOf: Record<string, string> = {};
    for (const d of dets) catOf[d.id] = d.category;

    const where: any = { orgId };
    const ts: any = {};
    if (opts.from) ts[Op.gte] = new Date(opts.from);
    if (opts.to) ts[Op.lte] = new Date(opts.to);
    if (Object.keys(ts).length) where.ts = ts;
    if (opts.employee) where.userEmail = opts.employee;
    if (opts.source) where.source = opts.source;
    if (opts.action) where.action = opts.action;
    if (opts.category) {
      let ids = dets.filter((d) => d.category === opts.category).map((d) => d.id);
      if (opts.detector) ids = ids.includes(opts.detector) ? [opts.detector] : [];
      where.detector = { [Op.in]: ids.length ? ids : ["__none__"] }; // sentinel → matches nothing
    } else if (opts.detector) {
      where.detector = opts.detector;
    }

    const { rows, count } = await this.detections.findAndCountAll({ where, order: [["ts", "DESC"]], limit: pageSize, offset: (page - 1) * pageSize });
    const distinct = async (attr: string) =>
      (await this.detections.findAll({ where: { orgId }, attributes: [attr], group: [attr], raw: true })).map((r: any) => r[attr]).filter((v) => v != null).sort();
    return {
      rows: rows.map((r: any) => ({ ...r.toJSON(), category: catOf[r.detector] ?? null })),
      total: count,
      page,
      pageSize,
      facets: {
        employees: await distinct("userEmail"),
        detectors: await distinct("detector"),
        sources: await distinct("source"),
        actions: await distinct("action"),
      },
    };
  }
}

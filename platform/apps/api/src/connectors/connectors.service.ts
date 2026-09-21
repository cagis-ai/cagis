import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Connector, UsageEvent, ComplianceEvent, CcAnalyticsDay, EngagementDay, UserActivityDay, Org, User } from "../models";
import { generateId, encryptSecret, decryptSecret } from "../common/crypto";
import { assertPublicHttps } from "../common/ssrf";
import { syncAnthropic, syncWindow } from "./anthropic.poller";
import { complianceWindow, resolveOrgMembers, fetchActivities, mapActivity, listOrgs, fetchOrgGovernance } from "./compliance.poller";
import { coworkWindow, fetchCoworkSessions, fetchSessionMessages, mapCoworkSession, renderTurnText, localSessionAllowed, remoteSessionAllowed } from "./cowork-sessions.poller";
import { ccWindow, syncClaudeCodeAnalytics } from "./cc-analytics.poller";
import { engagementStart, syncEngagement, syncUserActivity, fetchUserCostMap, fetchAdoptionBreakdowns } from "./enterprise.poller";
import { effectiveCaps } from "../users/users.service";
import { DlpService } from "../dlp/dlp.service";
import { scanWith } from "../dlp/detectors";
import { Op, fn, col } from "sequelize";

// Provider connectors. Credentials encrypted at rest (configEncrypted).
//  - anthropic_admin: cost/usage from the Anthropic Usage & Cost Admin API.
//  - compliance_anthropic: hosted-surface ACTIVITY (claude.ai/Chat) from the Compliance API,
//    fetched ONLY for employees with `hosted_visibility` enabled (server-side actor allow-list).
//  - claude_code_analytics: daily Claude Code productivity metrics (Admin API); stored ONLY for
//    employees with `hosted_visibility` enabled (ingest-side filter — that API has no actor filter).
//  - enterprise_analytics: org-wide engagement/adoption (Enterprise Analytics API /summaries,
//    Analytics key). Aggregate counts only → no per-employee gating. Also powers the live-read
//    org-governance view (settings/roles/groups) when it's a Compliance Access key.
const TYPES: Record<string, { provider: string; label: string }> = {
  anthropic_admin: { provider: "anthropic", label: "Claude (Anthropic Admin API)" },
  compliance_anthropic: { provider: "anthropic", label: "Claude activity (Compliance API)" },
  cowork_transcripts: { provider: "anthropic", label: "Claude Cowork transcripts (Compliance API)" },
  claude_code_analytics: { provider: "anthropic", label: "Claude Code analytics (Admin API)" },
  enterprise_analytics: { provider: "anthropic", label: "Claude Enterprise analytics (Analytics API)" },
};

// Connector types that require a Claude Enterprise plan (their APIs are Enterprise-only).
const ENTERPRISE_TYPES = new Set(["enterprise_analytics", "compliance_anthropic", "cowork_transcripts"]);

// The Cowork poller's network functions, injectable so the per-user-exclusion + store wiring can be
// unit-tested deterministically (stub the fetchers; assert storeBody is called ONLY for allowed actors).
export type CoworkDeps = {
  fetchCoworkSessions: typeof fetchCoworkSessions;
  fetchSessionMessages: typeof fetchSessionMessages;
  resolveOrgMembers: typeof resolveOrgMembers;
};
const REAL_COWORK_DEPS: CoworkDeps = { fetchCoworkSessions, fetchSessionMessages, resolveOrgMembers };

@Injectable()
export class ConnectorsService {
  constructor(
    @InjectModel(Connector) private readonly connectors: typeof Connector,
    @InjectModel(UsageEvent) private readonly events: typeof UsageEvent,
    @InjectModel(ComplianceEvent) private readonly compliance: typeof ComplianceEvent,
    @InjectModel(CcAnalyticsDay) private readonly ccDays: typeof CcAnalyticsDay,
    @InjectModel(EngagementDay) private readonly engagement: typeof EngagementDay,
    @InjectModel(UserActivityDay) private readonly userActivity: typeof UserActivityDay,
    @InjectModel(Org) private readonly orgs: typeof Org,
    @InjectModel(User) private readonly users: typeof User,
    private readonly dlp: DlpService,
  ) {}

  private view(c: Connector) {
    return { id: c.id, type: c.type, name: c.name, status: c.status || "configured", lastSyncAt: c.lastSyncAt || null, lastError: c.lastError || null, provider: TYPES[c.type]?.provider || c.type };
  }

  async list(orgId: string) {
    const rows = await this.connectors.findAll({ where: { orgId }, order: [["createdAt", "ASC"]] });
    return rows.map((c) => this.view(c));
  }

  async create(orgId: string, body: any) {
    const type = String(body?.type || "anthropic_admin");
    if (!TYPES[type]) throw new BadRequestException("unsupported connector type");
    if (ENTERPRISE_TYPES.has(type)) {
      const org = await this.orgs.findByPk(orgId);
      if (org?.plan !== "enterprise") throw new BadRequestException("This connector requires a Claude Enterprise plan. Set the tenant plan to Enterprise (Team page) once your org is upgraded.");
    }
    const apiKey = String(body?.apiKey || "").trim();
    if (!apiKey) throw new BadRequestException("apiKey required");
    // A custom baseUrl is a server-side fetch target (the pollers call it). Defense in depth against
    // SSRF: (1) config-time — reject a non-public/non-https host here (assertPublicHttps, the same
    // guard webhooks use); (2) request-time — the pollers fetch with redirect:"error", so a public
    // host can't 302 the server onward to an internal/metadata endpoint. Undefined baseUrl → the
    // provider's real API base (fine). TODO: route poller fetches through a connect-time IP-validating
    // client (guardedLookup) to also close DNS-rebind, matching ssrfSafeFetch's rebind protection.
    const baseUrl = body?.baseUrl ? String(body.baseUrl).trim() : undefined;
    if (baseUrl) await assertPublicHttps(baseUrl, "Connector base URL");
    const c = await this.connectors.create({
      id: generateId(), orgId, type, name: String(body?.name || TYPES[type].label),
      configEncrypted: encryptSecret(JSON.stringify({ apiKey, baseUrl })),
      status: "configured", createdAt: new Date(),
    } as any);
    return this.view(c);
  }

  async remove(orgId: string, id: string) {
    const c = await this.connectors.findOne({ where: { id, orgId } });
    if (!c) throw new NotFoundException();
    await this.connectors.destroy({ where: { id, orgId } });
  }

  // Manual sync. Dispatches by connector type. Always fail-closed on error (status=error, no
  // partial guarantee broken — the compliance path refuses to store anything without a valid
  // enabled-employee allow-list).
  // `full` ignores lastSyncAt and re-pulls the default backfill window (30 days) — used to recover
  // data the old gating dropped, or to seed a connector created before a fix.
  async sync(orgId: string, id: string, full = false) {
    const c = await this.connectors.findOne({ where: { id, orgId } });
    if (!c) throw new NotFoundException();
    let cfg: any = {};
    try { cfg = JSON.parse(decryptSecret(c.configEncrypted)); } catch { throw new BadRequestException("connector config unreadable"); }
    await this.connectors.update({ status: "syncing", lastError: null }, { where: { id } });
    try {
      const result = c.type === "compliance_anthropic"
        ? await this.syncCompliance(orgId, c, cfg, full)
        : c.type === "cowork_transcripts"
        ? await this.syncCoworkTranscripts(orgId, c, cfg, full)
        : c.type === "claude_code_analytics"
        ? await this.syncCcAnalytics(orgId, c, cfg, full)
        : c.type === "enterprise_analytics"
        ? await this.syncEngagement(orgId, c, cfg, full)
        : await this.syncUsage(orgId, c, cfg, full);
      await this.connectors.update({ status: "active", lastSyncAt: result.end, lastError: null }, { where: { id } });
      return result.summary;
    } catch (e: any) {
      const msg = (String(e?.message || e) + this.keyHint(c.type, String(e?.message || e))).slice(0, 400);
      await this.connectors.update({ status: "error", lastError: msg }, { where: { id } });
      throw new BadRequestException(`Sync failed: ${msg.slice(0, 280)}`);
    }
  }

  // Turn an opaque scope/permission error into actionable "use this key type" guidance.
  private keyHint(type: string, err: string): string {
    if (!/Missing required scopes|permission_error|read:analytics|read:compliance/i.test(err)) return "";
    if (type === "enterprise_analytics") return "  → Requires a Claude ENTERPRISE plan + an Analytics API key (read:analytics) from claude.ai → Org settings → API (primary owner). Not available on Team/Pro, and an Admin key (api:admin) can't call it.";
    if (type === "compliance_anthropic") return "  → Requires a Claude ENTERPRISE plan + a Compliance Access key (sk-ant-api01-…) from claude.ai. Not available on Team/Pro, and an Admin key (api:admin) can't call it.";
    if (type === "cowork_transcripts") return "  → Requires a Claude ENTERPRISE plan + a Compliance Access key (sk-ant-api01-…) with read:compliance_user_data. Not available on Team/Pro, and an Admin key (api:admin) can't call it.";
    return "";
  }

  // Usage/cost path (replace this provider's admin_api events in the window, then insert fresh).
  private async syncUsage(orgId: string, c: Connector, cfg: any, full = false) {
    const provider = TYPES[c.type]?.provider || c.type;
    const { start, end } = syncWindow(full ? null : c.lastSyncAt || null);
    const rows = c.type === "anthropic_admin" ? await syncAnthropic(cfg.apiKey, cfg.baseUrl, start) : [];
    await this.events.destroy({ where: { orgId, provider, source: "admin_api", ts: { [Op.gte]: start } } });
    if (rows.length) await this.events.bulkCreate(rows.map((r) => ({ id: generateId(), orgId, ...r })) as any);
    return { end, summary: { events: rows.length, window: { from: start, to: end } } };
  }

  // Set of THIS org's employee emails (lowercased) whose effective hosted_visibility is ON
  // (org AND user). Empty if org-level disabled.
  private async enabledEmployeeEmails(orgId: string): Promise<string[]> {
    const org = await this.orgs.findByPk(orgId);
    if (!effectiveCaps(org?.capabilities).hosted_visibility) return []; // org-level off → nobody
    const users = await this.users.findAll({ where: { orgId } });
    return users
      .filter((u) => u.email && effectiveCaps(u.capabilities).hosted_visibility)
      .map((u) => String(u.email).toLowerCase());
  }

  // Analytics gating (CC + per-user activity): BLOCK-list, not allow-list. Productivity analytics
  // is keyed by Claude account email or an API-key name (no email) — an allow-list would drop all
  // API-key actors and any unmatched email. So instead: org-level off → store nothing; otherwise
  // store everything EXCEPT employees who explicitly disabled hosted_visibility.
  private async disabledEmployeeEmails(orgId: string): Promise<{ orgOff: boolean; emails: Set<string> }> {
    const org = await this.orgs.findByPk(orgId);
    if (!effectiveCaps(org?.capabilities).hosted_visibility) return { orgOff: true, emails: new Set() };
    const users = await this.users.findAll({ where: { orgId } });
    const emails = new Set(
      users.filter((u) => u.email && !effectiveCaps(u.capabilities).hosted_visibility).map((u) => String(u.email).toLowerCase()),
    );
    return { orgOff: false, emails };
  }

  // Compliance/activity path. Fetches ONLY enabled employees' events via the server-side
  // actor_ids[] allow-list — disabled employees' data is never requested. Fail-closed throughout.
  private async syncCompliance(orgId: string, c: Connector, cfg: any, full = false) {
    const { start, end } = complianceWindow(full ? null : c.lastSyncAt || null);

    // 1) Who is allowed? (enabled employees, by email)
    const enabledEmails = await this.enabledEmployeeEmails(orgId);
    if (!enabledEmails.length) throw new Error("No employees have Hosted visibility enabled (org- or user-level), so nothing is fetched.");

    // 2) Resolve email → Anthropic user_id (org member directory) and build the allow-list.
    const members = await resolveOrgMembers(cfg.apiKey, cfg.baseUrl);
    const allowIds = enabledEmails.map((e) => members[e]).filter(Boolean) as string[];
    if (!allowIds.length) throw new Error("Could not resolve any enabled employee to an Anthropic user (check employee emails match their Claude accounts).");
    const allow = new Set(allowIds);

    // 3) Fetch ONLY those actors' events, then map + belt-and-suspenders filter before storing.
    const raw = await fetchActivities(cfg.apiKey, cfg.baseUrl, { actorIds: allowIds, sinceISO: start.toISOString() });
    const rows = raw
      .map(mapActivity)
      .filter((r) => r.externalId && r.actorUserId && allow.has(r.actorUserId)); // never store a non-allowed actor

    // 4) Idempotent upsert (unique on org_id, external_id).
    if (rows.length) {
      await this.compliance.bulkCreate(
        rows.map((r) => ({ id: generateId(), orgId, provider: "anthropic", createdAt: new Date(), ...r })) as any,
        { ignoreDuplicates: true },
      );
    }
    return { end, summary: { events: rows.length, fetched: raw.length, employees: allowIds.length, window: { from: start, to: end } } };
  }

  // Cowork transcript path (CONTENT). Pulls Cowork session transcripts from the Compliance API session
  // endpoints and stores each turn DLP-REDACTED + encrypted in the forensic tier (audit_bodies, surface
  // cowork:remote|cowork:local). Gated by the org coworkPolicy (opt-in) AND the existing hosted_visibility
  // capability. WHO is captured:
  //   • remote (cloud) — the server-side user_ids[] allow-list from enabled employees ⇒ excluded users
  //     (e.g. the CEO) are NEVER fetched; fail-closed on an empty list; belt-and-suspenders in-memory filter.
  //   • local (desktop) — no server-side filter ⇒ drop-before-store any session whose actor isn't an
  //     enabled employee (localSessionAllowed, fail-closed on an unresolvable actor). Off unless captureLocal.
  private async syncCoworkTranscripts(orgId: string, c: Connector, cfg: any, full = false, deps: CoworkDeps = REAL_COWORK_DEPS) {
    const pol = await this.dlp.getCoworkPolicy(orgId);
    if (!pol.enabled) throw new Error("Cowork transcript capture is disabled for this org — enable it on the PII / DLP page (Cowork capture).");
    const { sinceISO, end } = coworkWindow(full ? null : c.lastSyncAt || null);
    const dets = await this.dlp.allDetectorRx(orgId);
    const allow = await this.dlp.emailAllowlistRx(orgId);

    // Enabled-employee allow-list (fail-closed): org- or user-level hosted_visibility gates who is captured.
    const enabledEmails = await this.enabledEmployeeEmails(orgId);
    if (!enabledEmails.length) throw new Error("No employees have Hosted visibility enabled (org- or user-level), so no Cowork sessions are fetched.");
    const members = await deps.resolveOrgMembers(cfg.apiKey, cfg.baseUrl);
    const allowIds = enabledEmails.map((e) => members[e]).filter(Boolean) as string[];
    if (!allowIds.length) throw new Error("Could not resolve any enabled employee to an Anthropic user (check employee emails match their Claude accounts).");
    const allowIdSet = new Set(allowIds);

    let sessions = 0, turns = 0;

    // REMOTE (claude.ai web/mobile Cowork): never-fetch excluded users via user_ids[].
    const remote = await deps.fetchCoworkSessions(cfg.apiKey, cfg.baseUrl, { scope: "remote", userIds: allowIds, sinceISO });
    for (const s of remote) {
      const m = mapCoworkSession(s);
      if (!m.sessionId || !remoteSessionAllowed(m.actorUserId, allowIdSet)) continue; // belt-and-suspenders
      turns += await this.storeCoworkSession(orgId, cfg, "remote", m, dets, allow, pol.retentionDays, deps);
      sessions++;
    }

    // LOCAL (Claude Desktop Cowork): no user filter — drop-before-store anyone not enabled.
    if (pol.captureLocal) {
      const { orgOff, emails: disabled } = await this.disabledEmployeeEmails(orgId);
      const enabledSet = new Set(enabledEmails);
      if (!orgOff) {
        const local = await deps.fetchCoworkSessions(cfg.apiKey, cfg.baseUrl, { scope: "local", sinceISO });
        for (const s of local) {
          const m = mapCoworkSession(s);
          if (!m.sessionId || !localSessionAllowed(m.actorEmail, enabledSet, disabled)) continue; // fail-closed
          turns += await this.storeCoworkSession(orgId, cfg, "local", m, dets, allow, pol.retentionDays, deps);
          sessions++;
        }
      }
    }

    await this.dlp.purgeExpiredBodies(); // enforce the retention horizon (hard-delete expired bodies)
    return { end, summary: { sessions, turns, employees: allowIds.length, window: { since: sinceISO, to: end } } };
  }

  // Fetch one Cowork session's transcript and store each turn redacted+encrypted in the forensic tier.
  // Reuses DlpService.storeBody (redactForStorage → encryptSecret → retention + ext_id dedup). Returns
  // the number of turns stored.
  private async storeCoworkSession(orgId: string, cfg: any, scope: "remote" | "local", m: { sessionId: string; actorEmail: string | null }, dets: any[], allow: any, retentionDays: number, deps: CoworkDeps = REAL_COWORK_DEPS): Promise<number> {
    const msgs = await deps.fetchSessionMessages(cfg.apiKey, cfg.baseUrl, scope, m.sessionId);
    let n = 0;
    for (const msg of msgs) {
      const messageId = String(msg?.id || "");
      if (!messageId) continue;
      const text = renderTurnText(msg);
      if (!text) continue;
      const hits = scanWith(text, dets, allow);
      await this.dlp.storeBody(orgId, m.actorEmail, `cowork:${scope}`, text, hits, dets, retentionDays, `${m.sessionId}:${messageId}`, m.sessionId);
      n++;
    }
    return n;
  }

  // Paginated + filtered hosted-activity view (org-admin). Only stored (= enabled-employee) events.
  async listEvents(orgId: string, opts: { page?: number; pageSize?: number; from?: string; to?: string; employee?: string; action?: string } = {}) {
    const page = Math.max(1, Number(opts.page) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(opts.pageSize) || 25));
    const where: any = { orgId };
    const ts: any = {};
    if (opts.from) ts[Op.gte] = new Date(opts.from);
    if (opts.to) ts[Op.lte] = new Date(opts.to);
    if (Object.keys(ts).length) where.ts = ts;
    if (opts.employee) where.actorEmail = opts.employee;
    if (opts.action) where.action = opts.action;
    const { rows, count } = await this.compliance.findAndCountAll({
      where, order: [["ts", "DESC"]], limit: pageSize, offset: (page - 1) * pageSize,
      attributes: { exclude: ["raw"] },
    });
    const distinct = async (attr: string) =>
      (await this.compliance.findAll({ where: { orgId }, attributes: [attr], group: [attr], raw: true })).map((r: any) => r[attr]).filter((v) => v != null).sort();
    return { rows, total: count, page, pageSize, facets: { employees: await distinct("actorEmail"), actions: await distinct("action") } };
  }

  // Claude Code analytics path. The API has no actor filter, so we fetch the window then keep ONLY
  // enabled employees' rows at ingest (disabled employees + api-key actors are dropped).
  private async syncCcAnalytics(orgId: string, c: Connector, cfg: any, full = false) {
    const { start, end } = ccWindow(full ? null : c.lastSyncAt || null);
    const { orgOff, emails: disabled } = await this.disabledEmployeeEmails(orgId);
    const fetched = await syncClaudeCodeAnalytics(cfg.apiKey, cfg.baseUrl, start, end);
    const rows = orgOff ? [] : fetched.filter((r) => !(r.actorEmail && disabled.has(r.actorEmail.toLowerCase())));
    if (rows.length) {
      await this.ccDays.bulkCreate(
        rows.map((r) => ({ id: generateId(), orgId, provider: "anthropic", createdAt: new Date(), ...r })) as any,
        { ignoreDuplicates: true },
      );
    }
    return { end, summary: { events: rows.length, fetched: fetched.length, excludedDisabled: orgOff ? "org-disabled" : disabled.size, window: { from: start, to: end } } };
  }

  // Paginated Claude Code analytics + a totals summary for the dashboard tiles (filtered set).
  async listCcAnalytics(orgId: string, opts: { page?: number; pageSize?: number; from?: string; to?: string; employee?: string } = {}) {
    const page = Math.max(1, Number(opts.page) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(opts.pageSize) || 25));
    const where: any = { orgId };
    const ts: any = {};
    if (opts.from) ts[Op.gte] = new Date(opts.from);
    if (opts.to) ts[Op.lte] = new Date(opts.to);
    if (Object.keys(ts).length) where.date = ts;
    if (opts.employee) where.actorEmail = opts.employee;
    const { rows, count } = await this.ccDays.findAndCountAll({
      where, order: [["date", "DESC"]], limit: pageSize, offset: (page - 1) * pageSize,
      attributes: { exclude: ["toolActions", "models"] },
    });
    const t: any = await this.ccDays.findOne({
      where, raw: true,
      attributes: [
        [fn("COALESCE", fn("SUM", col("num_sessions")), 0), "sessions"],
        [fn("COALESCE", fn("SUM", col("lines_added")), 0), "linesAdded"],
        [fn("COALESCE", fn("SUM", col("lines_removed")), 0), "linesRemoved"],
        [fn("COALESCE", fn("SUM", col("commits")), 0), "commits"],
        [fn("COALESCE", fn("SUM", col("pull_requests")), 0), "pullRequests"],
        [fn("COALESCE", fn("SUM", col("cost_usd")), 0), "costUsd"],
        [fn("COUNT", fn("DISTINCT", col("actor_email"))), "developers"],
      ],
    });
    const employees = (await this.ccDays.findAll({ where: { orgId }, attributes: ["actorEmail"], group: ["actorEmail"], raw: true })).map((r: any) => r.actorEmail).filter(Boolean).sort();
    return {
      rows, total: count, page, pageSize,
      totals: {
        sessions: Number(t?.sessions) || 0, linesAdded: Number(t?.linesAdded) || 0, linesRemoved: Number(t?.linesRemoved) || 0,
        commits: Number(t?.commits) || 0, pullRequests: Number(t?.pullRequests) || 0,
        costUsd: Number(t?.costUsd) || 0, developers: Number(t?.developers) || 0,
      },
      facets: { employees },
    };
  }

  // Enterprise Analytics: org-wide engagement/adoption (aggregate → no gate) PLUS per-user activity
  // for the last 7 finalized days (per-person → kept only for enabled employees, ingest-side).
  private async syncEngagement(orgId: string, c: Connector, cfg: any, full = false) {
    const start = engagementStart(full ? null : c.lastSyncAt || null);
    const rows = await syncEngagement(cfg.apiKey, cfg.baseUrl, start);
    if (rows.length) {
      await this.engagement.bulkCreate(
        rows.map((r) => ({ id: generateId(), orgId, provider: "anthropic", createdAt: new Date(), ...r })) as any,
        { updateOnDuplicate: ["assignedSeats", "dau", "wau", "mau", "dailyAdoptionRate", "weeklyAdoptionRate", "monthlyAdoptionRate", "coworkDau", "coworkWau", "coworkMau", "pendingInvites"] },
      );
    }
    // Per-user activity (exclude explicitly-disabled employees), enriched with per-user cost (best-effort).
    const { orgOff, emails: disabled } = await this.disabledEmployeeEmails(orgId);
    const ua = orgOff ? [] : (await syncUserActivity(cfg.apiKey, cfg.baseUrl, 7)).filter((r) => !(r.actorEmail && disabled.has(r.actorEmail.toLowerCase())));
    let costMap: Record<string, number> = {};
    try { costMap = await fetchUserCostMap(cfg.apiKey, cfg.baseUrl, 7); } catch { /* cost is additive — keep activity if it fails */ }
    for (const r of ua) r.costUsd = costMap[`${r.date.toISOString().slice(0, 10)}|${(r.actorEmail || "").toLowerCase()}`] || 0;
    if (ua.length) {
      await this.userActivity.bulkCreate(
        ua.map((r) => ({ id: generateId(), orgId, provider: "anthropic", createdAt: new Date(), ...r })) as any,
        { updateOnDuplicate: ["actorUserId", "chatMessages", "chatConversations", "chatProjects", "skillsUsed", "connectorsUsed", "ccSessions", "ccCommits", "ccPullRequests", "ccLinesAdded", "ccLinesRemoved", "coworkActions", "webSearches", "costUsd", "meta"] },
      );
    }
    return { end: new Date(), summary: { events: rows.length, userActivityRows: ua.length, excludedDisabled: orgOff ? "org-disabled" : disabled.size, since: start } };
  }

  // Paginated per-user activity (enabled employees only — that's all that's stored).
  async listUserActivity(orgId: string, opts: { page?: number; pageSize?: number; from?: string; to?: string; employee?: string } = {}) {
    const page = Math.max(1, Number(opts.page) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(opts.pageSize) || 25));
    const where: any = { orgId };
    const ts: any = {};
    if (opts.from) ts[Op.gte] = new Date(opts.from);
    if (opts.to) ts[Op.lte] = new Date(opts.to);
    if (Object.keys(ts).length) where.date = ts;
    if (opts.employee) where.actorEmail = opts.employee;
    const { rows, count } = await this.userActivity.findAndCountAll({
      where, order: [["date", "DESC"]], limit: pageSize, offset: (page - 1) * pageSize, attributes: { exclude: ["meta"] },
    });
    const employees = (await this.userActivity.findAll({ where: { orgId }, attributes: ["actorEmail"], group: ["actorEmail"], raw: true })).map((r: any) => r.actorEmail).filter(Boolean).sort();
    return { rows, total: count, page, pageSize, facets: { employees } };
  }

  // Live-read org adoption breakdowns (top skills / connectors / chat projects) via the Enterprise
  // analytics connector key. Aggregate counts → no gating. {configured:false} if no connector.
  async adoptionBreakdowns(orgId: string) {
    const c = await this.connectors.findOne({ where: { orgId, type: "enterprise_analytics" } });
    if (!c) return { configured: false as const };
    let cfg: any = {};
    try { cfg = JSON.parse(decryptSecret(c.configEncrypted)); } catch { throw new BadRequestException("connector config unreadable"); }
    return { configured: true as const, ...(await fetchAdoptionBreakdowns(cfg.apiKey, cfg.baseUrl)) };
  }

  // Engagement rows for the dashboard (most recent first) + the latest-day snapshot.
  async listEngagement(orgId: string, opts: { from?: string; to?: string; limit?: number } = {}) {
    const where: any = { orgId };
    const ts: any = {};
    if (opts.from) ts[Op.gte] = new Date(opts.from);
    if (opts.to) ts[Op.lte] = new Date(opts.to);
    if (Object.keys(ts).length) where.date = ts;
    const rows = await this.engagement.findAll({ where, order: [["date", "DESC"]], limit: Math.min(400, Math.max(1, Number(opts.limit) || 90)) });
    return { rows, latest: rows[0] || null };
  }

  // Live-read org governance (Compliance Org Data): effective settings + roles + groups. Uses the
  // configured Compliance connector's key; nothing is stored. Returns {configured:false} if none.
  async orgGovernance(orgId: string) {
    const c = await this.connectors.findOne({ where: { orgId, type: "compliance_anthropic" } });
    if (!c) return { configured: false as const };
    let cfg: any = {};
    try { cfg = JSON.parse(decryptSecret(c.configEncrypted)); } catch { throw new BadRequestException("connector config unreadable"); }
    const orgs = await listOrgs(cfg.apiKey, cfg.baseUrl);
    if (!orgs.length) return { configured: true as const, orgs: [], settings: [], roles: [], groups: [], errors: { orgs: "no organizations returned (check key scope)" } };
    const target = orgs[0];
    const gov = await fetchOrgGovernance(cfg.apiKey, cfg.baseUrl, target.uuid);
    return { configured: true as const, org: target, orgs, ...gov };
  }
}

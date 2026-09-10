import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Op, QueryTypes } from "sequelize";
import { User, Org, Team, Package } from "../models";
import { hashPassword, generateAgentToken, hashToken, generateId, encryptSecret, decryptSecret } from "../common/crypto";
import { CAPABILITIES, resolveTenantCaps, resolveUserCaps } from "../packages/package-resolve";
import { effectivePackage } from "../packages/package-lookup";
export { CAPABILITIES }; // re-exported so existing importers keep working; canonical home is package-resolve

const slugify = (s: string) => String(s || "").toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "team";
const isUniqueErr = (e: any) => e?.name === "SequelizeUniqueConstraintError" || e?.original?.code === "23505";

// Coerce to a positive finite number or null (used for optional USD budget limits).
function numOrNull(v: any): number | null {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}
function intOrZero(v: any): number { const n = Math.trunc(Number(v)); return Number.isFinite(n) && n > 0 ? n : 0; }
// Model-alias map (friendly name → real model id): trimmed string→string, capped at 50 entries.
function sanitizeAliases(a: any): Record<string, string> {
  if (!a || typeof a !== "object") return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(a)) {
    const from = String(k).trim();
    const to = String((v as any) || "").trim();
    if (from && to && Object.keys(out).length < 50) out[from] = to;
  }
  return out;
}

// Capability toggles (org + per-user). Absent/true = enabled; only an explicit `false` disables.
// (CAPABILITIES now lives in ../packages/package-resolve; imported + re-exported above.)
export function effectiveCaps(stored: any): Record<string, boolean> {
  return Object.fromEntries(CAPABILITIES.map((c) => [c, stored?.[c] !== false]));
}

// Sensible out-of-the-box auto-allow list: common READ-ONLY / no-side-effect commands that are
// safe to run without a prompt. Anything that writes, installs, deletes, pushes, or hits the
// network (npm install, git push, rm, curl, …) is intentionally excluded — those still prompt /
// hit the CAGIS gate. Applied until an org customizes its own permission policy.
const DEFAULT_PERMISSIONS = {
  allow: [
    // File & directory inspection
    "Bash(ls:*)", "Bash(pwd)", "Bash(cat:*)", "Bash(head:*)", "Bash(tail:*)", "Bash(wc:*)",
    "Bash(grep:*)", "Bash(rg:*)", "Bash(find:*)", "Bash(tree:*)", "Bash(which:*)", "Bash(file:*)", "Bash(stat:*)",
    "Bash(realpath:*)", "Bash(readlink:*)", "Bash(basename:*)", "Bash(dirname:*)",
    // Text / data inspection (read-only; jq prints to stdout)
    "Bash(diff:*)", "Bash(jq:*)", "Bash(cut:*)", "Bash(uniq:*)",
    // Shell / system info
    "Bash(echo:*)", "Bash(date)", "Bash(whoami)", "Bash(id)", "Bash(groups)", "Bash(hostname)", "Bash(uptime)",
    "Bash(du:*)", "Bash(df:*)", "Bash(uname:*)", "Bash(ps:*)",
    // Git — read-only
    "Bash(git status:*)", "Bash(git diff:*)", "Bash(git log:*)", "Bash(git show:*)", "Bash(git branch:*)", "Bash(git remote:*)",
    "Bash(git blame:*)", "Bash(git rev-parse:*)", "Bash(git ls-files:*)", "Bash(git stash list:*)",
    // Package / toolchain inspection + version checks
    "Bash(npm audit:*)", "Bash(npm ls:*)", "Bash(npm view:*)", "Bash(npm outdated:*)",
    "Bash(yarn --version)", "Bash(pnpm --version)", "Bash(npm --version)", "Bash(node --version)",
    "Bash(pip list:*)", "Bash(pip freeze)", "Bash(python --version)", "Bash(python3 --version)",
    "Bash(go version)", "Bash(cargo --version)", "Bash(rustc --version)", "Bash(java -version)",
    // Containers / Kubernetes — read-only
    "Bash(docker ps:*)", "Bash(docker images:*)", "Bash(docker logs:*)", "Bash(docker inspect:*)", "Bash(docker --version)",
    "Bash(kubectl get:*)", "Bash(kubectl describe:*)", "Bash(kubectl logs:*)",
  ],
  deny: [] as string[],
  ask: [] as string[],
};

// Normalize + validate an optional email. Empty → null; malformed → 400.
function normEmail(email?: string | null): string | null {
  const e = (email || "").trim();
  if (!e) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new BadRequestException("Invalid email address");
  return e;
}

@Injectable()
export class UsersService {
  constructor(
    @InjectModel(User) private readonly users: typeof User,
    @InjectModel(Org) private readonly orgs: typeof Org,
    @InjectModel(Team) private readonly teams: typeof Team,
    @InjectModel(Package) private readonly packages: typeof Package,
  ) {}

  // ---- Teams (cost centers) — org-scoped groups used for per-team analytics + manager access ----
  async listTeams(orgId: string) {
    const [teams, members] = await Promise.all([
      this.teams.findAll({ where: { orgId }, order: [["name", "ASC"]] }),
      this.users.findAll({ where: { orgId, teamId: { [Op.ne]: null } }, attributes: ["id", "email", "username", "teamId"] }),
    ]);
    const byTeam = new Map<string, number>();
    for (const m of members) byTeam.set(String(m.teamId), (byTeam.get(String(m.teamId)) || 0) + 1);
    const leadIds = teams.map((t) => t.leadUserId).filter(Boolean) as string[];
    const leads = leadIds.length ? await this.users.findAll({ where: { id: { [Op.in]: leadIds } }, attributes: ["id", "email", "username"] }) : [];
    const leadById = new Map(leads.map((l) => [String(l.id), l.email || l.username || null]));
    return teams.map((t) => ({ id: t.id, name: t.name, slug: t.slug, leadUserId: t.leadUserId || null, leadEmail: t.leadUserId ? leadById.get(String(t.leadUserId)) || null : null, memberCount: byTeam.get(String(t.id)) || 0 }));
  }

  async createTeam(orgId: string, name: string, leadUserId?: string | null) {
    const nm = String(name || "").trim();
    if (!nm) throw new BadRequestException("team name required");
    if (leadUserId) await this.assertUserInOrg(orgId, leadUserId);
    let t: Team;
    try { t = await this.teams.create({ id: generateId(), orgId, name: nm.slice(0, 120), slug: slugify(nm), leadUserId: leadUserId || null, createdAt: new Date() } as any); }
    catch (e) { if (isUniqueErr(e)) throw new ConflictException("A team with a similar name already exists."); throw e; }
    return { id: t.id, name: t.name, slug: t.slug, leadUserId: t.leadUserId || null, memberCount: 0 };
  }

  async updateTeam(orgId: string, id: string, data: { name?: string; leadUserId?: string | null }) {
    const t = await this.teams.findOne({ where: { id, orgId } });
    if (!t) throw new NotFoundException("team not found");
    const patch: any = {};
    if (data.name != null) { patch.name = String(data.name).trim().slice(0, 120); patch.slug = slugify(patch.name); }
    if (data.leadUserId !== undefined) { if (data.leadUserId) await this.assertUserInOrg(orgId, data.leadUserId); patch.leadUserId = data.leadUserId || null; }
    try { await this.teams.update(patch, { where: { id, orgId } }); }
    catch (e) { if (isUniqueErr(e)) throw new ConflictException("A team with a similar name already exists."); throw e; }
    return { id, ...patch };
  }

  async deleteTeam(orgId: string, id: string) {
    const t = await this.teams.findOne({ where: { id, orgId } });
    if (!t) throw new NotFoundException("team not found");
    await this.users.update({ teamId: null } as any, { where: { orgId, teamId: id } }); // unassign members
    await this.teams.destroy({ where: { id, orgId } });
    return { ok: true };
  }

  async assignUserTeam(orgId: string, userId: string, teamId: string | null) {
    await this.assertUserInOrg(orgId, userId);
    if (teamId) { const t = await this.teams.findOne({ where: { id: teamId, orgId } }); if (!t) throw new NotFoundException("team not found"); }
    await this.users.update({ teamId: teamId || null } as any, { where: { id: userId, orgId } });
    return { ok: true };
  }

  private async assertUserInOrg(orgId: string, userId: string) {
    const u = await this.users.findOne({ where: { id: userId, orgId } });
    if (!u) throw new NotFoundException("user not found in org");
  }

  // Teams this user leads (manager scope). Returns [] for non-leads.
  async teamsLedBy(orgId: string, userId: string): Promise<string[]> {
    const rows = await this.teams.findAll({ where: { orgId, leadUserId: userId }, attributes: ["id"] });
    return rows.map((r) => String(r.id));
  }

  // Emails of the members of the given teams (for scoping analytics to a manager's team).
  async teamMemberEmails(orgId: string, teamIds: string[]): Promise<string[]> {
    if (!teamIds.length) return [];
    const rows = await this.users.findAll({ where: { orgId, teamId: { [Op.in]: teamIds } }, attributes: ["email"] });
    return rows.map((r) => r.email).filter(Boolean) as string[];
  }

  // Org-level toggles (apply to everyone in the org).
  async getOrgCapabilities(orgId: string): Promise<Record<string, boolean>> {
    const org = await this.orgs.findByPk(orgId);
    return effectiveCaps(org?.capabilities);
  }
  async setOrgCapability(orgId: string, capability: string, enabled: boolean) {
    if (!CAPABILITIES.includes(capability)) throw new BadRequestException("unknown capability");
    const org = await this.orgs.findByPk(orgId);
    const caps = { ...((org?.capabilities as any) || {}) };
    // Store the EXPLICIT choice (not delete-on-enable) so a tenant override can force a capability ON over a
    // package tier that disabled it — as well as OFF. Absent still means "inherit the package baseline".
    caps[capability] = enabled;
    await this.orgs.update({ capabilities: caps }, { where: { id: orgId } });
    return effectiveCaps(caps);
  }

  // Tenant plan tier — gates Enterprise-only connectors/dashboards. Absent → "team".
  async getPlan(orgId: string): Promise<string> {
    const org = await this.orgs.findByPk(orgId);
    return org?.plan === "enterprise" ? "enterprise" : "team";
  }
  async setPlan(orgId: string, plan: string) {
    const next = plan === "enterprise" ? "enterprise" : "team";
    await this.orgs.update({ plan: next }, { where: { id: orgId } });
    return next;
  }

  // Org-managed Claude Code permission rules ({ allow, deny, ask } of rule strings like
  // "Bash(npm audit:*)"), synced to every employee's ~/.claude/settings.json by the SessionStart
  // hook — so the org controls what auto-allows / hard-denies, not each laptop.
  async getPermissions(orgId: string): Promise<{ allow: string[]; deny: string[]; ask: string[]; isDefault?: boolean; killSwitch?: boolean }> {
    const org = await this.orgs.findByPk(orgId);
    // Never customized → ship the sensible defaults (active out of the box). Once an admin saves
    // (even an empty list), permissionPolicy is non-null and their explicit choice wins.
    const arr = (x: any) => (Array.isArray(x) ? x.filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim()) : []);
    const base = !org?.permissionPolicy
      ? { allow: [...DEFAULT_PERMISSIONS.allow], deny: [...DEFAULT_PERMISSIONS.deny], ask: [...DEFAULT_PERMISSIONS.ask], isDefault: true }
      : { allow: arr((org.permissionPolicy as any).allow), deny: arr((org.permissionPolicy as any).deny), ask: arr((org.permissionPolicy as any).ask) };
    // Emergency stop: on top of the gate denying everything server-side, hard-deny the high-impact
    // tools at the Claude Code layer so a NEW session is locked even before it reaches the gate.
    if ((org?.killSwitch as any)?.armed) {
      const KILL_DENY = ["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit", "WebFetch", "WebSearch", "Task"];
      return { allow: [], deny: [...new Set([...base.deny, ...KILL_DENY])], ask: base.ask, killSwitch: true };
    }
    return base;
  }
  async setPermissions(orgId: string, p: { allow?: any; deny?: any; ask?: any }) {
    const arr = (x: any) => (Array.isArray(x) ? [...new Set(x.filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim()))] : []);
    const next = { allow: arr(p?.allow), deny: arr(p?.deny), ask: arr(p?.ask) };
    await this.orgs.update({ permissionPolicy: next }, { where: { id: orgId } });
    return next;
  }

  // ─── LLM routing + spend budgets — org → team → user hierarchy (most-specific level wins WHOLESALE) ──
  // Each of orgs/teams/users may carry a `routingPolicy` (provider keys AES-encrypted in `keyEnc`) and a
  // `budgetPolicy`. null at a level = inherit the level above. The gateway resolves the effective policy
  // off the agent token's user → team → org. Three views per policy: admin/self-MASKED (no raw keys),
  // gateway-DECRYPTED (real keys — agent-token + service-secret only), and the setter.

  // Pure: masked routing view (hasKey, never the raw/enc key).
  private maskRouting(p: any) {
    p = p || {};
    const providers: Record<string, any> = {};
    for (const [n, pr] of Object.entries((p.providers as any) || {})) providers[n] = { type: (pr as any).type || "anthropic", baseUrl: (pr as any).baseUrl || "", hasKey: !!(pr as any).keyEnc };
    return { enabled: !!p.enabled, primary: p.primary || "", fallback: Array.isArray(p.fallback) ? p.fallback : [], providers, aliases: sanitizeAliases(p.aliases), rateLimitPerMin: intOrZero(p.rateLimitPerMin) };
  }
  // Pure: gateway view (decrypt keys). {enabled:false} when the resolved policy is off/absent.
  private gwRouting(p: any) {
    p = p || {};
    if (!p.enabled) return { enabled: false };
    const providers: Record<string, any> = {};
    for (const [n, pr] of Object.entries((p.providers as any) || {})) {
      let key = "";
      try { if ((pr as any).keyEnc) key = decryptSecret((pr as any).keyEnc); } catch { /* leave empty */ }
      providers[n] = { type: (pr as any).type || "anthropic", baseUrl: (pr as any).baseUrl || "", key };
    }
    return { enabled: true, primary: p.primary || "", fallback: Array.isArray(p.fallback) ? p.fallback : [], providers, aliases: sanitizeAliases(p.aliases), rateLimitPerMin: intOrZero(p.rateLimitPerMin) };
  }
  // Pure: compute the next stored routing object from a request body, preserving existing encrypted keys
  // when a masked (••••) key is re-submitted. `base` (org) always stores an object; a non-base (team/user)
  // level collapses an explicit `inherit`, or an empty override (no providers, not enabled), to null so it
  // re-inherits instead of accidentally disabling routing for that scope.
  private nextRouting(curStored: any, body: any, base: boolean): any {
    if (!base && body?.inherit) return null;
    const cur = ((curStored as any) || {}).providers || {};
    const providers: Record<string, any> = {};
    for (const [n, pr] of Object.entries((body?.providers as any) || {})) {
      const name = String(n).trim();
      if (!name) continue;
      const type = ["anthropic", "openai", "bedrock", "vertex"].includes((pr as any)?.type) ? (pr as any).type : "anthropic";
      const baseUrl = String((pr as any)?.baseUrl || "").trim();
      if (baseUrl && !/^https:\/\//i.test(baseUrl)) throw new BadRequestException(`provider '${name}' baseUrl must be https:// (got '${baseUrl}')`);
      let keyEnc = cur[name]?.keyEnc; // keep existing unless a fresh (non-masked) key is supplied
      const k = (pr as any)?.key;
      if (typeof k === "string" && k.trim() && !/^[•*]+$/.test(k.trim())) keyEnc = encryptSecret(k.trim());
      providers[name] = { type, baseUrl, ...(keyEnc ? { keyEnc } : {}) };
    }
    const next = {
      enabled: !!body?.enabled,
      primary: String(body?.primary || "").trim(),
      fallback: Array.isArray(body?.fallback) ? body.fallback.filter((x: any) => typeof x === "string" && x.trim()).map((x: string) => x.trim()) : [],
      providers,
      aliases: sanitizeAliases(body?.aliases),
      rateLimitPerMin: intOrZero(body?.rateLimitPerMin),
    };
    if (!base && !next.enabled && !next.primary && Object.keys(next.providers).length === 0) return null; // empty override → inherit
    return next;
  }
  // Pure: normalized budget view (no secrets in a budget policy).
  private normBudget(p: any) {
    p = p || {};
    return {
      enabled: !!p.enabled,
      monthlyUsdLimit: numOrNull(p.monthlyUsdLimit),
      perUserMonthlyUsdLimit: numOrNull(p.perUserMonthlyUsdLimit),
      onExceed: p.onExceed === "warn" ? "warn" : "block",
    };
  }
  // Pure: next stored budget; team/user collapse inherit/empty to null (see nextRouting).
  private nextBudget(body: any, base: boolean): any {
    if (!base && body?.inherit) return null;
    const next = this.normBudget(body);
    if (!base && !next.enabled && next.monthlyUsdLimit == null && next.perUserMonthlyUsdLimit == null) return null; // empty override → inherit
    return next;
  }

  // Load the level rows (org always; team/user only when an id is given, org-scoped so cross-org can't leak).
  private async orgRow(orgId: string) { return this.orgs.findByPk(orgId); }
  private async teamRow(orgId: string, teamId: string) {
    const t = await this.teams.findOne({ where: { id: teamId, orgId } });
    if (!t) throw new NotFoundException("team not found");
    return t;
  }
  private async userRow(orgId: string, userId: string) {
    const u = await this.users.findOne({ where: { id: userId, orgId } });
    if (!u || u.role === "super_admin") throw new NotFoundException("user not found");
    return u;
  }

  // Resolve the effective stored policy (routingPolicy | budgetPolicy) for a caller: the most-specific
  // level (user → team → org) whose column is non-null wins wholesale. Returns the level it came from.
  private async resolvePolicy(field: "routingPolicy" | "budgetPolicy", orgId: string, userId: string | null, teamId: string | null): Promise<{ stored: any; level: "org" | "team" | "user" }> {
    if (userId) {
      const u = await this.users.findOne({ where: { id: userId, orgId }, attributes: ["id", field] as any });
      if (u && (u as any)[field] != null) return { stored: (u as any)[field], level: "user" };
    }
    if (teamId) {
      const t = await this.teams.findOne({ where: { id: teamId, orgId }, attributes: ["id", field] as any });
      if (t && (t as any)[field] != null) return { stored: (t as any)[field], level: "team" };
    }
    const org = await this.orgs.findByPk(orgId);
    return { stored: (org as any)?.[field] ?? null, level: "org" };
  }

  // ── Org level (admin) ──
  async getRoutingPolicy(orgId: string) { return this.maskRouting((await this.orgRow(orgId))?.routingPolicy); }
  async setRoutingPolicy(orgId: string, body: any) {
    const org = await this.orgRow(orgId);
    await this.orgs.update({ routingPolicy: this.nextRouting(org?.routingPolicy, body, true) }, { where: { id: orgId } });
    return this.getRoutingPolicy(orgId);
  }
  async getBudgetPolicy(orgId: string) { return this.normBudget((await this.orgRow(orgId))?.budgetPolicy); }
  async setBudgetPolicy(orgId: string, body: any) {
    await this.orgs.update({ budgetPolicy: this.nextBudget(body, true) }, { where: { id: orgId } });
    return this.getBudgetPolicy(orgId);
  }

  // ── Team level (admin) — `inherits:true` means the team currently falls back to the org. ──
  async getTeamRoutingPolicy(orgId: string, teamId: string) {
    const t = await this.teamRow(orgId, teamId);
    return { ...this.maskRouting(t.routingPolicy), inherits: t.routingPolicy == null };
  }
  async setTeamRoutingPolicy(orgId: string, teamId: string, body: any) {
    const t = await this.teamRow(orgId, teamId);
    await this.teams.update({ routingPolicy: this.nextRouting(t.routingPolicy, body, false) }, { where: { id: teamId, orgId } });
    return this.getTeamRoutingPolicy(orgId, teamId);
  }
  async getTeamBudgetPolicy(orgId: string, teamId: string) {
    const t = await this.teamRow(orgId, teamId);
    return { ...this.normBudget(t.budgetPolicy), inherits: t.budgetPolicy == null };
  }

  // Read-only team identity + budget/routing POSTURE for a caller already authorized upstream (an org
  // admin, or the team's lead — the caller's controller does the authz). Never returns raw keys: routing
  // is summarized to `hasOwnKey` (masked) so a lead sees whether their team has its own provider key
  // without the key custody. Powers the "My team" overview.
  async getTeamOverview(orgId: string, teamId: string) {
    const t = await this.teamRow(orgId, teamId);
    const routing = this.maskRouting(t.routingPolicy);
    // The org-level state too, so the UI can tell whether the LLM gateway / cost governance is actually ON
    // for this tenant. A team that INHERITS (team row null) is only really routed/budgeted if the ORG has
    // it enabled — without this the "LLM routing" + spend tiles show even when the gateway is disabled.
    const org = await this.orgs.findByPk(orgId);
    return {
      id: t.id,
      name: t.name,
      budget: { ...this.normBudget(t.budgetPolicy), inherits: t.budgetPolicy == null },
      routing: {
        enabled: routing.enabled,
        primary: routing.primary,
        providers: Object.keys(routing.providers),
        hasOwnKey: Object.values(routing.providers).some((p: any) => p.hasKey),
        inherits: t.routingPolicy == null,
      },
      orgRoutingEnabled: !!this.maskRouting((org as any)?.routingPolicy).enabled,
      orgBudgetEnabled: !!this.normBudget((org as any)?.budgetPolicy).enabled,
    };
  }
  async setTeamBudgetPolicy(orgId: string, teamId: string, body: any) {
    await this.teamRow(orgId, teamId);
    await this.teams.update({ budgetPolicy: this.nextBudget(body, false) }, { where: { id: teamId, orgId } });
    return this.getTeamBudgetPolicy(orgId, teamId);
  }

  // ── User level — admin (any user in the org) OR self-service BYOK (`/me/*`). Same masked view. ──
  async getUserRoutingPolicy(orgId: string, userId: string) {
    const u = await this.userRow(orgId, userId);
    return { ...this.maskRouting(u.routingPolicy), inherits: u.routingPolicy == null };
  }
  async setUserRoutingPolicy(orgId: string, userId: string, body: any) {
    const u = await this.userRow(orgId, userId);
    await this.users.update({ routingPolicy: this.nextRouting(u.routingPolicy, body, false) }, { where: { id: userId, orgId } });
    return this.getUserRoutingPolicy(orgId, userId);
  }
  async getUserBudgetPolicy(orgId: string, userId: string) {
    const u = await this.userRow(orgId, userId);
    return { ...this.normBudget(u.budgetPolicy), inherits: u.budgetPolicy == null };
  }
  async setUserBudgetPolicy(orgId: string, userId: string, body: any) {
    await this.userRow(orgId, userId);
    await this.users.update({ budgetPolicy: this.nextBudget(body, false) }, { where: { id: userId, orgId } });
    return this.getUserBudgetPolicy(orgId, userId);
  }

  // ── Gateway-facing resolution (agent-token + service-secret only) ──
  // Decrypt the EFFECTIVE routing policy for this user (user → team → org, most-specific non-null wins).
  async getRoutingForGateway(orgId: string, userId: string | null = null, teamId: string | null = null) {
    const { stored } = await this.resolvePolicy("routingPolicy", orgId, userId, teamId);
    return this.gwRouting(stored);
  }
  // The team + user budget OVERRIDES that apply to this user (null when that level didn't set one).
  // Budgets STACK rather than replace: the gateway also always applies the org budget, so a team/user
  // cap can only ADD restriction (a tighter sub-cap) — it can never loosen the org's ceiling on org
  // spend. The org budget is fetched separately via getBudgetPolicy.
  async overrideBudgets(orgId: string, userId: string | null = null, teamId: string | null = null): Promise<{ team: ReturnType<UsersService["normBudget"]> | null; user: ReturnType<UsersService["normBudget"]> | null }> {
    let team: any = null, user: any = null;
    if (userId) {
      const u = await this.users.findOne({ where: { id: userId, orgId }, attributes: ["id", "budgetPolicy"] as any });
      if (u && (u as any).budgetPolicy != null) user = this.normBudget((u as any).budgetPolicy);
    }
    if (teamId) {
      const t = await this.teams.findOne({ where: { id: teamId, orgId }, attributes: ["id", "budgetPolicy"] as any });
      if (t && (t as any).budgetPolicy != null) team = this.normBudget((t as any).budgetPolicy);
    }
    return { team, user };
  }

  // What the agent actually gets: a capability is on only if BOTH org and user allow it.
  async effectiveCapabilities(user: User): Promise<Record<string, boolean>> {
    const org = await this.orgs.findByPk(user.orgId);
    // Package baseline (tier) → tenant override wins → per-user override can only restrict. This makes a
    // super-admin-disabled feature enforced server-side, not just hidden.
    const pkg = await effectivePackage(this.packages, org);
    const tenantCaps = resolveTenantCaps(pkg.capabilities, org?.capabilities);
    return resolveUserCaps(tenantCaps, user.capabilities);
  }

  private publicView(u: User) {
    return {
      id: u.id,
      username: u.username,
      email: u.email || null,
      role: u.role,
      teamId: u.teamId || null,
      hasToken: !!u.apiTokenHash,
      capabilities: effectiveCaps(u.capabilities),
      createdAt: u.createdAt,
    };
  }

  async getCapabilities(id: string): Promise<Record<string, boolean>> {
    const u = await this.users.findByPk(id);
    return effectiveCaps(u?.capabilities);
  }

  async setCapability(id: string, capability: string, enabled: boolean) {
    if (!CAPABILITIES.includes(capability)) throw new BadRequestException("unknown capability");
    const u = await this.users.findByPk(id);
    const caps = { ...((u?.capabilities as any) || {}) };
    if (enabled) delete caps[capability]; // enabled = default → drop the override
    else caps[capability] = false;
    await this.users.update({ capabilities: caps }, { where: { id } });
    return effectiveCaps(caps);
  }

  async listByOrg(orgId: string) {
    const rows = await this.users.findAll({ where: { orgId }, order: [["created_at", "ASC"]] });
    const lastSeen = await this.lastSeenByOrg(orgId);
    return rows.filter((u) => u.role !== "super_admin").map((u) => ({ ...this.publicView(u), lastSeenAt: lastSeen[u.id] || null }));
  }

  // Per-user "last interaction with an LLM/agent" for the People list — so an admin can tell at a glance who
  // is active. The freshest of three first-party signals, all keyed by user_id: governed agent sessions
  // (gate decisions + session beacons), LLM usage events, and skill/plugin usage. Returns userId → ISO ts.
  async lastSeenByOrg(orgId: string): Promise<Record<string, string>> {
    // Raw SQL across three activity tables → needs the Sequelize instance. Fail OPEN (no last-seen data,
    // never throw) when it's absent — this is a best-effort enrichment on the People list, and unit mocks
    // supply a model without `.sequelize`; a throw here would take down the whole listByOrg response.
    const seq = this.users.sequelize;
    if (!seq) return {};
    const q = (sql: string) => seq.query(sql, { replacements: { org: orgId }, type: QueryTypes.SELECT }) as Promise<any[]>;
    const [sessions, llm, assets] = await Promise.all([
      q("SELECT user_id AS uid, max(last_seen_at) m FROM agent_sessions WHERE org_id=:org AND user_id IS NOT NULL GROUP BY user_id"),
      q("SELECT user_id AS uid, max(ts) m FROM usage_events WHERE org_id=:org AND user_id IS NOT NULL GROUP BY user_id"),
      q("SELECT user_id AS uid, max(ts) m FROM asset_usage_events WHERE org_id=:org AND user_id IS NOT NULL GROUP BY user_id"),
    ]);
    const maxMs: Record<string, number> = {};
    for (const rows of [sessions, llm, assets]) for (const r of rows as any[]) {
      if (!r.uid || !r.m) continue;
      const t = new Date(r.m).getTime();
      if (!Number.isFinite(t)) continue;
      if (!maxMs[r.uid] || t > maxMs[r.uid]) maxMs[r.uid] = t;
    }
    return Object.fromEntries(Object.entries(maxMs).map(([k, v]) => [k, new Date(v).toISOString()]));
  }

  findById(id: string) {
    return this.users.findByPk(id);
  }

  findByTokenHash(hash: string) {
    return this.users.findOne({ where: { apiTokenHash: hash } });
  }

  async create(orgId: string, data: { username: string; password: string; email?: string; role: string }) {
    const existing = await this.users.findOne({ where: { username: data.username.trim() } });
    if (existing) throw new ConflictException("Username already taken");
    const u = await this.users.create({
      id: generateId(),
      username: data.username.trim(),
      email: normEmail(data.email),
      passwordHash: hashPassword(data.password),
      role: data.role,
      orgId,
      createdAt: new Date(),
    } as any);
    return this.publicView(u);
  }

  async updateRole(id: string, role: string) {
    await this.users.update({ role }, { where: { id } });
    return this.publicView((await this.users.findByPk(id)) as User);
  }

  async setEmail(id: string, email: string | null) {
    await this.users.update({ email: normEmail(email) }, { where: { id } });
    return this.publicView((await this.users.findByPk(id)) as User);
  }

  async remove(id: string) {
    await this.users.destroy({ where: { id } });
  }

  async rotateToken(id: string) {
    const token = generateAgentToken();
    // Store the hash (for auth lookups) AND an AES-encrypted copy (so the value can be revealed
    // later in the UI). The encrypted copy is the convenience/security trade-off the tenant opted
    // into; auth still verifies against the hash.
    await this.users.update({ apiTokenHash: hashToken(token), apiTokenEnc: encryptSecret(token) }, { where: { id } });
    return token; // raw token — also shown once at rotation
  }

  // Decrypt and return the raw agent token for reveal-in-UI. Null when no encrypted copy exists
  // (token predates this feature → must rotate to get a revealable one).
  async revealToken(id: string): Promise<string | null> {
    const u = await this.users.findByPk(id);
    if (!u?.apiTokenEnc) return null;
    try { return decryptSecret(u.apiTokenEnc); } catch { return null; }
  }

  async setPassword(id: string, newPassword: string) {
    await this.users.update({ passwordHash: hashPassword(newPassword) }, { where: { id } });
  }
}

import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Op } from "sequelize";
import { User, Org, Team } from "../models";
import { hashPassword, generateAgentToken, hashToken, generateId, encryptSecret, decryptSecret } from "../common/crypto";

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
export const CAPABILITIES = ["gate", "dlp", "audit", "ask", "inventory", "forensics", "hosted_visibility"];
export function effectiveCaps(stored: any): Record<string, boolean> {
  return Object.fromEntries(CAPABILITIES.map((c) => [c, stored?.[c] !== false]));
}

// Sensible out-of-the-box auto-allow list: common READ-ONLY / no-side-effect commands that are
// safe to run without a prompt. Anything that writes, installs, deletes, pushes, or hits the
// network (npm install, git push, rm, curl, …) is intentionally excluded — those still prompt /
// hit the Reins gate. Applied until an org customizes its own permission policy.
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
    if (enabled) delete caps[capability]; else caps[capability] = false;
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
  async getPermissions(orgId: string): Promise<{ allow: string[]; deny: string[]; ask: string[]; isDefault?: boolean }> {
    const org = await this.orgs.findByPk(orgId);
    // Never customized → ship the sensible defaults (active out of the box). Once an admin saves
    // (even an empty list), permissionPolicy is non-null and their explicit choice wins.
    if (!org?.permissionPolicy) return { ...DEFAULT_PERMISSIONS, allow: [...DEFAULT_PERMISSIONS.allow], isDefault: true };
    const p = org.permissionPolicy as any;
    const arr = (x: any) => (Array.isArray(x) ? x.filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim()) : []);
    return { allow: arr(p.allow), deny: arr(p.deny), ask: arr(p.ask) };
  }
  async setPermissions(orgId: string, p: { allow?: any; deny?: any; ask?: any }) {
    const arr = (x: any) => (Array.isArray(x) ? [...new Set(x.filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim()))] : []);
    const next = { allow: arr(p?.allow), deny: arr(p?.deny), ask: arr(p?.ask) };
    await this.orgs.update({ permissionPolicy: next }, { where: { id: orgId } });
    return next;
  }

  // LLM gateway routing policy. Provider keys are AES-encrypted at rest (keyEnc). Three views:
  // admin-masked (no keys), gateway-decrypted (real keys, agent-token only), and the setter.
  async getRoutingPolicy(orgId: string) {
    const org = await this.orgs.findByPk(orgId);
    const p = (org?.routingPolicy as any) || {};
    const providers: Record<string, any> = {};
    for (const [n, pr] of Object.entries((p.providers as any) || {})) providers[n] = { type: (pr as any).type || "anthropic", baseUrl: (pr as any).baseUrl || "", hasKey: !!(pr as any).keyEnc };
    return { enabled: !!p.enabled, primary: p.primary || "", fallback: Array.isArray(p.fallback) ? p.fallback : [], providers, aliases: sanitizeAliases(p.aliases), rateLimitPerMin: intOrZero(p.rateLimitPerMin) };
  }

  async setRoutingPolicy(orgId: string, body: any) {
    const org = await this.orgs.findByPk(orgId);
    const cur = ((org?.routingPolicy as any) || {}).providers || {};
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
    await this.orgs.update({ routingPolicy: next }, { where: { id: orgId } });
    return this.getRoutingPolicy(orgId);
  }

  // LLM spend budgets (per-org + per-user monthly USD caps). Enforced by the gateway off usage_events.
  async getBudgetPolicy(orgId: string) {
    const org = await this.orgs.findByPk(orgId);
    const p = (org?.budgetPolicy as any) || {};
    return {
      enabled: !!p.enabled,
      monthlyUsdLimit: numOrNull(p.monthlyUsdLimit),
      perUserMonthlyUsdLimit: numOrNull(p.perUserMonthlyUsdLimit),
      onExceed: p.onExceed === "warn" ? "warn" : "block",
    };
  }

  async setBudgetPolicy(orgId: string, body: any) {
    const next = {
      enabled: !!body?.enabled,
      monthlyUsdLimit: numOrNull(body?.monthlyUsdLimit),
      perUserMonthlyUsdLimit: numOrNull(body?.perUserMonthlyUsdLimit),
      onExceed: body?.onExceed === "warn" ? "warn" : "block",
    };
    await this.orgs.update({ budgetPolicy: next }, { where: { id: orgId } });
    return this.getBudgetPolicy(orgId);
  }

  // Gateway-facing: decrypt provider keys so the LLM gateway can call upstream. Agent-token only.
  async getRoutingForGateway(orgId: string) {
    const org = await this.orgs.findByPk(orgId);
    const p = (org?.routingPolicy as any) || {};
    if (!p.enabled) return { enabled: false };
    const providers: Record<string, any> = {};
    for (const [n, pr] of Object.entries((p.providers as any) || {})) {
      let key = "";
      try { if ((pr as any).keyEnc) key = decryptSecret((pr as any).keyEnc); } catch { /* leave empty */ }
      providers[n] = { type: (pr as any).type || "anthropic", baseUrl: (pr as any).baseUrl || "", key };
    }
    return { enabled: true, primary: p.primary || "", fallback: Array.isArray(p.fallback) ? p.fallback : [], providers, aliases: sanitizeAliases(p.aliases), rateLimitPerMin: intOrZero(p.rateLimitPerMin) };
  }

  // What the agent actually gets: a capability is on only if BOTH org and user allow it.
  async effectiveCapabilities(user: User): Promise<Record<string, boolean>> {
    const org = await this.orgs.findByPk(user.orgId);
    const orgCaps = effectiveCaps(org?.capabilities);
    const userCaps = effectiveCaps(user.capabilities);
    return Object.fromEntries(CAPABILITIES.map((c) => [c, orgCaps[c] && userCaps[c]]));
  }

  private publicView(u: User) {
    return {
      id: u.id,
      username: u.username,
      email: u.email || null,
      role: u.role,
      slackUserId: u.slackUserId || null,
      telegramChatId: u.telegramChatId || null,
      phone: u.phone || null,
      hasTeams: !!u.teamsRef,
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
    return rows.filter((u) => u.role !== "super_admin").map((u) => this.publicView(u));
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

  async setSlack(id: string, slackUserId: string | null) {
    await this.users.update({ slackUserId }, { where: { id } });
  }

  async setTelegram(id: string, telegramChatId: string | null) {
    await this.users.update({ telegramChatId }, { where: { id } });
  }

  async setPhone(id: string, phone: string | null) {
    await this.users.update({ phone }, { where: { id } });
  }

  async setTeamsLinkCode(id: string, code: string | null) {
    await this.users.update({ teamsLinkCode: code }, { where: { id } });
  }

  async setTeamsRef(id: string, ref: any) {
    await this.users.update({ teamsRef: ref, teamsLinkCode: null }, { where: { id } });
  }

  findByTeamsLinkCode(code: string) {
    return this.users.findOne({ where: { teamsLinkCode: code } });
  }

  async setPassword(id: string, newPassword: string) {
    await this.users.update({ passwordHash: hashPassword(newPassword) }, { where: { id } });
  }
}

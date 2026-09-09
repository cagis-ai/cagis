import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { HttpException, HttpStatus } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { UsersService } from "./users.service";
import { AuditService } from "../audit/audit.service";
import { isOrgAdmin, resolveOrg } from "../common/scope";
import { verifyPassword } from "../common/crypto";
import { RateLimiter } from "../common/rate-limit";

@Controller()
@UseGuards(JwtGuard)
export class UsersController {
  constructor(private readonly users: UsersService, private readonly audit: AuditService) {}

  private actor(req: any) { return { id: req.user?.sub, username: req.user?.username }; }
  // Token-reveal throttles (per-instance): cap how fast an admin can pull raw agent tokens, and how
  // often any one target is revealed — bounds mass exfiltration if an admin session is compromised.
  private static revealByActor = new RateLimiter(20, 3600_000); // 20 / hour / actor
  private static revealByTarget = new RateLimiter(5, 3600_000); // 5 / hour / target
  private throttleReveal(actorId: string, targetId: string) {
    if (!UsersController.revealByActor.allow(actorId) || !UsersController.revealByTarget.allow(targetId))
      throw new HttpException("Too many token reveals — slow down and try again later.", HttpStatus.TOO_MANY_REQUESTS);
  }

  // ---- Team management (org admins) ----
  @Get("users")
  async list(@Req() req: any, @Query("org") org?: string) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    return this.users.listByOrg(orgId);
  }

  @Post("users")
  async create(@Req() req: any, @Body() b: any) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, b?.org);
    if (!orgId) throw new BadRequestException("org required");
    if (!b?.username || !b?.password) throw new BadRequestException("username and password required");
    const role = b.role === "tenant_admin" ? "tenant_admin" : "member";
    return this.users.create(orgId, { username: b.username, password: b.password, email: b.email, role });
  }

  @Patch("users/:id")
  async update(@Req() req: any, @Param("id") id: string, @Body() b: any) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const target = await this.users.findById(id);
    if (!target || target.role === "super_admin") throw new NotFoundException();
    if (req.user.role !== "super_admin" && target.orgId !== req.user.orgId) throw new ForbiddenException();
    let view: any = null;
    if (typeof b?.email !== "undefined") view = await this.users.setEmail(id, b.email);
    if (typeof b?.role !== "undefined") view = await this.users.updateRole(id, b.role === "tenant_admin" ? "tenant_admin" : "member");
    if (!view) throw new BadRequestException("nothing to update");
    return view;
  }

  // ---- Teams (cost centers) — org-scoped groups for per-team analytics + manager-scoped access ----
  @Get("teams")
  async listTeams(@Req() req: any, @Query("org") org?: string) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    return this.users.listTeams(orgId);
  }

  @Post("teams")
  async createTeam(@Req() req: any, @Body() b: any) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, b?.org);
    if (!orgId) throw new BadRequestException("org required");
    const t = await this.users.createTeam(orgId, b?.name, b?.leadUserId || null);
    await this.audit.record(orgId, this.actor(req), "team.create", t.id, { name: t.name });
    return t;
  }

  @Patch("teams/:id")
  async updateTeam(@Req() req: any, @Param("id") id: string, @Body() b: any) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, b?.org);
    if (!orgId) throw new BadRequestException("org required");
    const res = await this.users.updateTeam(orgId, id, { name: b?.name, leadUserId: b?.leadUserId });
    await this.audit.record(orgId, this.actor(req), "team.update", id, { fields: Object.keys(res).filter((k) => k !== "id") });
    return res;
  }

  @Delete("teams/:id")
  async deleteTeam(@Req() req: any, @Param("id") id: string, @Query("org") org?: string) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    const res = await this.users.deleteTeam(orgId, id);
    await this.audit.record(orgId, this.actor(req), "team.delete", id);
    return res;
  }

  @Post("users/:id/team")
  async assignTeam(@Req() req: any, @Param("id") id: string, @Body() b: any) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, b?.org);
    if (!orgId) throw new BadRequestException("org required");
    const res = await this.users.assignUserTeam(orgId, id, b?.teamId || null);
    await this.audit.record(orgId, this.actor(req), "user.team", id, { teamId: b?.teamId || null });
    return res;
  }

  // Org-wide capability toggles. Disabling here turns the capability off for EVERYONE in the org
  // (and the per-user toggle for it is hidden). gate / dlp / audit / ask / inventory.
  @Get("org/capabilities")
  async getOrgCaps(@Req() req: any, @Query("org") org?: string) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    return { capabilities: await this.users.getOrgCapabilities(orgId), plan: await this.users.getPlan(orgId) };
  }

  // Tenant plan tier (org-admin): "team" | "enterprise". Enterprise unlocks the Analytics +
  // Compliance connectors and their dashboards (Adoption / Activity / Org governance).
  @Put("org/plan")
  async setPlan(@Req() req: any, @Body() b: any) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, b?.org);
    if (!orgId) throw new BadRequestException("org required");
    const plan = await this.users.setPlan(orgId, String(b?.plan || "team"));
    await this.audit.record(orgId, this.actor(req), "org.plan", null, { plan });
    return { ok: true, plan };
  }

  // Org-managed Claude Code permission rules (auto-allow / deny / ask), synced to employees.
  @Get("org/permissions")
  async getPerms(@Req() req: any, @Query("org") org?: string) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    return this.users.getPermissions(orgId);
  }

  @Put("org/permissions")
  async setPerms(@Req() req: any, @Body() b: any) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, b?.org);
    if (!orgId) throw new BadRequestException("org required");
    const res = await this.users.setPermissions(orgId, b || {});
    await this.audit.record(orgId, this.actor(req), "org.permissions", null, { allow: res?.allow?.length, deny: res?.deny?.length, ask: res?.ask?.length });
    return { ok: true, ...res };
  }

  // LLM gateway routing policy (admin; provider keys masked on read, encrypted on write).
  @Get("org/routing")
  async getRouting(@Req() req: any, @Query("org") org?: string) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    return this.users.getRoutingPolicy(orgId);
  }

  @Put("org/routing")
  async setRouting(@Req() req: any, @Body() b: any) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, b?.org);
    if (!orgId) throw new BadRequestException("org required");
    const res = await this.users.setRoutingPolicy(orgId, b || {});
    // Audit metadata only — provider names + which have keys, NEVER the keys themselves.
    await this.audit.record(orgId, this.actor(req), "org.routing", null, { enabled: res?.enabled, primary: res?.primary, providers: Object.keys(res?.providers || {}) });
    return { ok: true, ...res };
  }

  // LLM spend budgets (admin). Enforced by the gateway off usage_events.
  @Get("org/budget")
  async getBudget(@Req() req: any, @Query("org") org?: string) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    return this.users.getBudgetPolicy(orgId);
  }

  @Put("org/budget")
  async setBudget(@Req() req: any, @Body() b: any) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, b?.org);
    if (!orgId) throw new BadRequestException("org required");
    const res = await this.users.setBudgetPolicy(orgId, b || {});
    await this.audit.record(orgId, this.actor(req), "org.budget", null, res);
    return { ok: true, ...res };
  }

  // ── Per-team + per-user LLM routing/budget overrides (hierarchy: user > team > org, most-specific
  // wins). Same masked-on-read / encrypted-on-write contract as the org endpoints. A PUT body of
  // `{ inherit: true }` (or an empty override) clears the level so it falls back to the level above. ──
  private routingAudit = (r: any) => ({ enabled: r?.enabled, primary: r?.primary, providers: Object.keys(r?.providers || {}), inherits: r?.inherits });

  @Get("teams/:id/routing")
  async getTeamRouting(@Req() req: any, @Param("id") id: string, @Query("org") org?: string) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    return this.users.getTeamRoutingPolicy(orgId, id);
  }
  @Put("teams/:id/routing")
  async setTeamRouting(@Req() req: any, @Param("id") id: string, @Body() b: any) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, b?.org);
    if (!orgId) throw new BadRequestException("org required");
    const res = await this.users.setTeamRoutingPolicy(orgId, id, b || {});
    await this.audit.record(orgId, this.actor(req), "team.routing", id, this.routingAudit(res));
    return { ok: true, ...res };
  }
  @Get("teams/:id/budget")
  async getTeamBudget(@Req() req: any, @Param("id") id: string, @Query("org") org?: string) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    return this.users.getTeamBudgetPolicy(orgId, id);
  }
  @Put("teams/:id/budget")
  async setTeamBudget(@Req() req: any, @Param("id") id: string, @Body() b: any) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, b?.org);
    if (!orgId) throw new BadRequestException("org required");
    const res = await this.users.setTeamBudgetPolicy(orgId, id, b || {});
    await this.audit.record(orgId, this.actor(req), "team.budget", id, res);
    return { ok: true, ...res };
  }

  // Admin sets/reads any org member's own routing/budget (BYOK on their behalf).
  @Get("users/:id/routing")
  async getUserRouting(@Req() req: any, @Param("id") id: string, @Query("org") org?: string) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    return this.users.getUserRoutingPolicy(orgId, id);
  }
  @Put("users/:id/routing")
  async setUserRouting(@Req() req: any, @Param("id") id: string, @Body() b: any) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, b?.org);
    if (!orgId) throw new BadRequestException("org required");
    const res = await this.users.setUserRoutingPolicy(orgId, id, b || {});
    await this.audit.record(orgId, this.actor(req), "user.routing", id, this.routingAudit(res));
    return { ok: true, ...res };
  }
  @Get("users/:id/budget")
  async getUserBudget(@Req() req: any, @Param("id") id: string, @Query("org") org?: string) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    return this.users.getUserBudgetPolicy(orgId, id);
  }
  @Put("users/:id/budget")
  async setUserBudget(@Req() req: any, @Param("id") id: string, @Body() b: any) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, b?.org);
    if (!orgId) throw new BadRequestException("org required");
    const res = await this.users.setUserBudgetPolicy(orgId, id, b || {});
    await this.audit.record(orgId, this.actor(req), "user.budget", id, res);
    return { ok: true, ...res };
  }

  // Self-service BYOK: a developer configures their OWN provider key + personal budget (My Agent).
  // Scoped to req.user — a member can only ever touch their own row, never another user's or the org's.
  @Get("me/routing")
  getMyRouting(@Req() req: any) { return this.users.getUserRoutingPolicy(req.user.orgId, req.user.sub); }
  @Put("me/routing")
  async setMyRouting(@Req() req: any, @Body() b: any) {
    const res = await this.users.setUserRoutingPolicy(req.user.orgId, req.user.sub, b || {});
    await this.audit.record(req.user.orgId, this.actor(req), "me.routing", req.user.sub, this.routingAudit(res));
    return { ok: true, ...res };
  }
  @Get("me/budget")
  getMyBudget(@Req() req: any) { return this.users.getUserBudgetPolicy(req.user.orgId, req.user.sub); }
  @Put("me/budget")
  async setMyBudget(@Req() req: any, @Body() b: any) {
    const res = await this.users.setUserBudgetPolicy(req.user.orgId, req.user.sub, b || {});
    await this.audit.record(req.user.orgId, this.actor(req), "me.budget", req.user.sub, res);
    return { ok: true, ...res };
  }

  @Put("org/capabilities")
  async setOrgCaps(@Req() req: any, @Body() b: any) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, b?.org);
    if (!orgId) throw new BadRequestException("org required");
    if (!b?.capability) throw new BadRequestException("capability required");
    const capabilities = await this.users.setOrgCapability(orgId, String(b.capability), b?.enabled !== false);
    await this.audit.record(orgId, this.actor(req), "org.capability", String(b.capability), { enabled: b?.enabled !== false });
    return { ok: true, capabilities };
  }

  // Enable/disable a capability for one user (gate / dlp / audit / ask / inventory). Disabling
  // makes the agent work as normal for that capability. Same admin scoping as update/remove.
  @Put("users/:id/capabilities")
  async setCapability(@Req() req: any, @Param("id") id: string, @Body() b: any) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const target = await this.users.findById(id);
    if (!target || target.role === "super_admin") throw new NotFoundException();
    if (req.user.role !== "super_admin" && target.orgId !== req.user.orgId) throw new ForbiddenException();
    if (!b?.capability) throw new BadRequestException("capability required");
    const capabilities = await this.users.setCapability(id, String(b.capability), b?.enabled !== false);
    await this.audit.record(target.orgId, this.actor(req), "user.capability", id, { capability: String(b.capability), enabled: b?.enabled !== false });
    return { ok: true, capabilities };
  }

  // Admin resets a member's password (e.g. they were locked out). Same scoping as update/remove.
  @Post("users/:id/password")
  async resetPassword(@Req() req: any, @Param("id") id: string, @Body() b: any) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const target = await this.users.findById(id);
    if (!target || target.role === "super_admin") throw new NotFoundException();
    if (req.user.role !== "super_admin" && target.orgId !== req.user.orgId) throw new ForbiddenException();
    const newPassword = String(b?.newPassword || "");
    if (newPassword.length < 8) throw new BadRequestException("Password must be at least 8 characters");
    await this.users.setPassword(id, newPassword);
    await this.audit.record(target.orgId, this.actor(req), "user.password.reset", id);
    return { ok: true };
  }

  @Delete("users/:id")
  async remove(@Req() req: any, @Param("id") id: string) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    if (id === req.user.sub) throw new BadRequestException("You can't delete yourself");
    const target = await this.users.findById(id);
    if (!target || target.role === "super_admin") throw new NotFoundException();
    if (req.user.role !== "super_admin" && target.orgId !== req.user.orgId) throw new ForbiddenException();
    await this.users.remove(id);
    await this.audit.record(target.orgId, this.actor(req), "user.remove", id, { username: target.username });
    return { ok: true };
  }

  // ---- Self-service (any authenticated user) ----
  @Post("me/token")
  async rotate(@Req() req: any) {
    const token = await this.users.rotateToken(req.user.sub);
    return { token };
  }

  // Reveal the current raw agent token (decrypted). Self-service. Audit-logged. Returns
  // { token: null } when there's no revealable copy (token predates this feature → rotate once).
  @Get("me/token")
  async revealMyToken(@Req() req: any) {
    this.throttleReveal(req.user.sub, req.user.sub);
    const token = await this.users.revealToken(req.user.sub);
    this.auditReveal(req.user, req.user.orgId, req.user.sub, !!token);
    return { token };
  }

  // Admin reveals a member's token (same org scoping as other admin ops). Audit-logged.
  @Get("users/:id/token")
  async revealUserToken(@Req() req: any, @Param("id") id: string) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const target = await this.users.findById(id);
    if (!target || target.role === "super_admin") throw new NotFoundException();
    if (req.user.role !== "super_admin" && target.orgId !== req.user.orgId) throw new ForbiddenException();
    this.throttleReveal(req.user.sub, id);
    const token = await this.users.revealToken(id);
    this.auditReveal(req.user, target.orgId, id, !!token);
    return { token };
  }

  // Who revealed whose agent token, and when — server logs (journald) + persisted audit trail.
  private auditReveal(actor: any, orgId: string, targetId: string, found: boolean) {
    console.warn(`[token-reveal] actor=${actor?.sub} (${actor?.username || "?"}) target=${targetId} found=${found} at=${new Date().toISOString()}`);
    void this.audit.record(orgId, { id: actor?.sub, username: actor?.username }, "user.token.reveal", targetId, { found });
  }

  @Post("me/password")
  async password(@Req() req: any, @Body() b: any) {
    if (!b?.currentPassword || !b?.newPassword) throw new BadRequestException("currentPassword and newPassword required");
    const u = await this.users.findById(req.user.sub);
    if (!u || !verifyPassword(b.currentPassword, u.passwordHash)) throw new BadRequestException("Current password is incorrect");
    if (String(b.newPassword).length < 8) throw new BadRequestException("New password must be at least 8 characters");
    await this.users.setPassword(req.user.sub, b.newPassword);
    return { ok: true };
  }
}

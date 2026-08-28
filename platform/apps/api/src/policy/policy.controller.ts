import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Param, Patch, Post, Put, Query, Req, UseGuards } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { PolicyService } from "./policy.service";
import { AuditService } from "../audit/audit.service";
import { isOrgAdmin, resolveOrg } from "../common/scope";

@Controller("policy")
@UseGuards(JwtGuard)
export class PolicyController {
  constructor(private readonly policy: PolicyService, private readonly audit: AuditService) {}

  private orgId(req: any, requested?: string): string {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const id = resolveOrg(req.user, requested);
    if (!id) throw new BadRequestException("org required");
    return id;
  }
  private actor(req: any) { return { id: req.user?.sub, username: req.user?.username }; }

  @Get()
  get(@Req() req: any, @Query("org") org?: string) {
    return this.policy.get(this.orgId(req, org));
  }

  // Deterministic replay (#2): fetch the exact effective-policy snapshot a decision resolved against,
  // by the policy_hash recorded on that decision — so "why was this allowed on date X" is answerable
  // from the log even after the live policy has since been edited.
  @Get("snapshot/:hash")
  async snapshot(@Req() req: any, @Param("hash") hash: string, @Query("org") org?: string) {
    const orgId = this.orgId(req, org);
    const snap = await this.policy.getSnapshot(orgId, String(hash || ""));
    if (!snap) throw new BadRequestException("no policy snapshot for that hash");
    return snap;
  }

  @Post("rules")
  async add(@Req() req: any, @Body() b: any) {
    const orgId = this.orgId(req, b?.org);
    const id = await this.policy.addRule(orgId, b || {});
    await this.audit.record(orgId, this.actor(req), "policy.rule.add", id, { toolPattern: b?.toolPattern, effect: b?.effect, riskEffects: b?.riskEffects });
    return { id };
  }

  @Patch("rules/:id")
  async patch(@Req() req: any, @Param("id") id: string, @Body() b: any) {
    const orgId = this.orgId(req, b?.org);
    await this.policy.updateRule(orgId, id, b || {});
    await this.audit.record(orgId, this.actor(req), "policy.rule.update", id, { fields: Object.keys(b || {}).filter((k) => k !== "org") });
    return { ok: true };
  }

  @Delete("rules/:id")
  async del(@Req() req: any, @Param("id") id: string, @Query("org") org?: string) {
    const orgId = this.orgId(req, org);
    await this.policy.deleteRule(orgId, id);
    await this.audit.record(orgId, this.actor(req), "policy.rule.delete", id);
    return { ok: true };
  }

  @Put("default")
  async setDefault(@Req() req: any, @Body() b: any) {
    const orgId = this.orgId(req, b?.org);
    const effect = ["allow", "deny", "ask"].includes(b?.defaultEffect) ? b.defaultEffect : "ask";
    await this.policy.setDefault(orgId, effect);
    await this.audit.record(orgId, this.actor(req), "policy.default", null, { defaultEffect: effect });
    return { ok: true, defaultEffect: effect };
  }

  // Auto-decision per risk level (low/medium/high). effect not in allow/deny/ask clears it.
  @Put("risk")
  async setRisk(@Req() req: any, @Body() b: any) {
    const orgId = this.orgId(req, b?.org);
    const risk = ["low", "medium", "high"].includes(b?.risk) ? b.risk : null;
    if (!risk) throw new BadRequestException("risk must be low, medium, or high");
    const effect = ["allow", "deny", "ask"].includes(b?.effect) ? b.effect : null;
    await this.policy.setRiskEffect(orgId, risk, effect);
    await this.audit.record(orgId, this.actor(req), "policy.risk", risk, { effect: effect || "default" });
    return { ok: true, risk, effect: effect || "default" };
  }

  // Behavioral-threat enforcement: { mode?: "enforce"|"observe", minSeverity?: "low|medium|high|
  // critical" }. "observe" detects + audits threats but never raises the decision (safe rollout).
  @Put("threat-mode")
  async setThreatMode(@Req() req: any, @Body() b: any) {
    const orgId = this.orgId(req, b?.org);
    const policy = await this.policy.setThreatPolicy(orgId, b);
    await this.audit.record(orgId, this.actor(req), "policy.threat-mode", policy.mode || "enforce", policy);
    return { ok: true, threatPolicy: policy };
  }

  // --- Emergency stop (kill switch): arm → gate denies ALL agent actions org-wide + permission lock ---
  @Get("kill-switch")
  killSwitch(@Req() req: any, @Query("org") org?: string) {
    return this.policy.getKillSwitch(this.orgId(req, org));
  }

  @Post("kill-switch")
  async setKillSwitch(@Req() req: any, @Body() b: any) {
    const orgId = this.orgId(req, b?.org);
    const armed = !!b?.armed;
    const ks = await this.policy.setKillSwitch(orgId, armed, b?.reason, req.user?.username || req.user?.sub || null);
    await this.audit.record(orgId, this.actor(req), armed ? "policy.killswitch.arm" : "policy.killswitch.disarm", null, { reason: ks.reason });
    return { ok: true, killSwitch: ks };
  }

  // --- Custom (admin-authored) behavioral threat rules ---
  @Get("custom-threats")
  async listCustomThreats(@Req() req: any, @Query("org") org?: string) {
    return { rules: await this.policy.customThreats(this.orgId(req, org)) };
  }

  @Post("custom-threat")
  async addCustomThreat(@Req() req: any, @Body() b: any) {
    const orgId = this.orgId(req, b?.org);
    const rule = await this.policy.addCustomThreat(orgId, b || {});
    await this.audit.record(orgId, this.actor(req), "policy.threat-rule.add", rule.id, { name: rule.name, severity: rule.severity, category: rule.category });
    return { ok: true, rule };
  }

  @Delete("custom-threat/:id")
  async removeCustomThreat(@Req() req: any, @Param("id") id: string, @Query("org") org?: string) {
    const orgId = this.orgId(req, org);
    await this.policy.removeCustomThreat(orgId, id);
    await this.audit.record(orgId, this.actor(req), "policy.threat-rule.remove", id, {});
    return { ok: true };
  }
}

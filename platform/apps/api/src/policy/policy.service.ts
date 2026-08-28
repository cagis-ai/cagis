import { BadRequestException, Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Org, PolicyRule, PolicySnapshot } from "../models";
import { generateId } from "../common/crypto";
import { createHash } from "node:crypto";
import { scanThreats, worstThreatRisk, topThreat, enforcedThreats, compileCustomThreats, scanCustomThreats, compileSafe, safeTest } from "../dlp/threats";

// Recursively key-sort an object so a snapshot's hash is stable regardless of JSONB key order.
export function canonical(v: any): any {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") return Object.keys(v).sort().reduce((o: any, k) => ((o[k] = canonical(v[k])), o), {});
  return v;
}

@Injectable()
export class PolicyService {
  constructor(
    @InjectModel(Org) private readonly orgs: typeof Org,
    @InjectModel(PolicyRule) private readonly rules: typeof PolicyRule,
    @InjectModel(PolicySnapshot) private readonly snapshots: typeof PolicySnapshot,
  ) {}

  // The effective policy that governed a decision — everything evaluate() reads. Content-addressed by a
  // sha256 of its canonical form, so a decision row can pin the EXACT policy in force at that instant and
  // be deterministically re-derived later, even after the live policy is edited (#2).
  private snapshotOf(org: any, rules: PolicyRule[]) {
    const snapshot = canonical({
      defaultEffect: org?.defaultEffect || "ask",
      riskPolicy: (org?.riskPolicy as any) || {},
      threatPolicy: (org?.threatPolicy as any) || {},
      customThreats: (org?.customThreats as any) || [],
      killSwitch: org?.killSwitch?.armed ? { armed: true } : { armed: false },
      rules: rules.map((r) => ({
        id: r.id, position: r.position, toolPattern: r.toolPattern, subjectPattern: r.subjectPattern,
        maxRisk: r.maxRisk, effect: r.effect, riskEffects: r.riskEffects || null, enabled: r.enabled,
      })),
    });
    const hash = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
    return { hash, snapshot };
  }

  // Persist a snapshot content-addressed (idempotent — same policy state → same hash → one row).
  async saveSnapshot(orgId: string, hash: string, snapshot: any) {
    if (!hash) return;
    await this.snapshots.findOrCreate({ where: { orgId, hash }, defaults: { orgId, hash, snapshot, createdAt: new Date() } as any }).catch(() => {});
  }

  async getSnapshot(orgId: string, hash: string) {
    const s = await this.snapshots.findOne({ where: { orgId, hash } });
    return s ? { orgId: s.orgId, hash: s.hash, snapshot: s.snapshot, createdAt: s.createdAt } : null;
  }

  // --- custom (admin-authored) behavioral threat rules, per org ---
  async customThreats(orgId: string) {
    const org = await this.orgs.findByPk(orgId);
    return Array.isArray(org?.customThreats) ? (org!.customThreats as any[]) : [];
  }

  async addCustomThreat(orgId: string, d: { name?: string; category?: string; severity?: string; pattern?: string; flags?: string }) {
    const name = String(d?.name || "").trim();
    const pattern = String(d?.pattern || "");
    if (!name || !pattern) throw new BadRequestException("name and pattern required");
    if (pattern.length > 200) throw new BadRequestException("pattern too long (max 200 characters)");
    if (!compileSafe(pattern, d?.flags || "i")) throw new BadRequestException("pattern must be a valid RE2-compatible regex (no lookahead/lookbehind/backreferences)");
    const severity = ["critical", "high", "medium", "low"].includes(String(d?.severity)) ? String(d!.severity) : "medium";
    const category = (String(d?.category || "custom").toLowerCase().replace(/[^a-z0-9_]+/g, "").slice(0, 24)) || "custom";
    const org = await this.orgs.findByPk(orgId);
    const list = Array.isArray(org?.customThreats) ? [...(org!.customThreats as any[])] : [];
    if (list.length >= 50) throw new BadRequestException("too many custom threat rules (max 50) — every rule runs on each gated action");
    const base = "ct_" + (name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32) || "rule");
    let id = base, n = 1;
    while (list.some((x) => x.id === id)) id = base + "_" + ++n;
    const rule = { id, name, category, severity, pattern, flags: d?.flags || undefined };
    list.push(rule);
    await this.orgs.update({ customThreats: list }, { where: { id: orgId } });
    return rule;
  }

  async removeCustomThreat(orgId: string, id: string) {
    const org = await this.orgs.findByPk(orgId);
    const list = (Array.isArray(org?.customThreats) ? (org!.customThreats as any[]) : []).filter((x) => x.id !== id);
    await this.orgs.update({ customThreats: list }, { where: { id: orgId } });
  }

  // Validate a user-supplied regex at WRITE time (not per-request evaluate): reject invalid or
  // oversized patterns so a bad/catastrophic-backtracking pattern can't be stored and hammered.
  private assertPattern(p: any, field: string) {
    if (p == null || p === "" || p === "*") return;
    const s = String(p);
    if (s.length > 200) throw new BadRequestException(`${field} too long (max 200 characters)`);
    if (!compileSafe(s)) throw new BadRequestException(`${field} must be a valid RE2-compatible regex (no lookahead/lookbehind/backreferences)`);
  }

  async get(orgId: string) {
    const org = await this.orgs.findByPk(orgId);
    const rules = await this.rules.findAll({ where: { orgId }, order: [["position", "ASC"]] });
    return {
      defaultEffect: org?.defaultEffect || "ask",
      riskPolicy: (org?.riskPolicy as any) || {},
      threatPolicy: (org?.threatPolicy as any) || {},
      rules: rules.map((r) => ({
        id: r.id,
        position: r.position,
        description: r.description,
        toolPattern: r.toolPattern,
        subjectPattern: r.subjectPattern,
        maxRisk: r.maxRisk,
        effect: r.effect,
        riskEffects: r.riskEffects || null,
        enabled: r.enabled,
      })),
    };
  }

  // Keep only low/medium/high → allow|ask|deny; empty → null.
  private cleanRiskEffects(re: any) {
    if (!re || typeof re !== "object") return null;
    const out: any = {};
    for (const lvl of ["low", "medium", "high"]) if (["allow", "deny", "ask"].includes(re[lvl])) out[lvl] = re[lvl];
    return Object.keys(out).length ? out : null;
  }

  async addRule(orgId: string, d: any) {
    this.assertPattern(d.toolPattern, "toolPattern");
    this.assertPattern(d.subjectPattern, "subjectPattern");
    const max = (await this.rules.max("position", { where: { orgId } })) as number | null;
    const re = this.cleanRiskEffects(d.riskEffects);
    const r = await this.rules.create({
      id: generateId(),
      orgId,
      position: (typeof max === "number" ? max : 0) + 1,
      description: d.description || null,
      toolPattern: d.toolPattern || "*",
      subjectPattern: d.subjectPattern || null,
      maxRisk: re ? null : d.maxRisk || null, // per-risk effects supersede maxRisk
      effect: d.effect || (re && (re.medium || re.low || re.high)) || "ask",
      riskEffects: re,
      enabled: d.enabled !== false,
      createdAt: new Date(),
    } as any);
    return r.id;
  }

  async updateRule(orgId: string, id: string, d: any) {
    if ("toolPattern" in d) this.assertPattern(d.toolPattern, "toolPattern");
    if ("subjectPattern" in d) this.assertPattern(d.subjectPattern, "subjectPattern");
    const fields: any = {};
    for (const k of ["description", "toolPattern", "subjectPattern", "maxRisk", "effect", "enabled"]) {
      if (k in d) fields[k] = d[k];
    }
    if ("riskEffects" in d) {
      const re = this.cleanRiskEffects(d.riskEffects);
      fields.riskEffects = re;
      if (re) fields.maxRisk = null; // per-risk effects supersede maxRisk
    }
    if (Object.keys(fields).length) await this.rules.update(fields, { where: { id, orgId } });
  }

  async deleteRule(orgId: string, id: string) {
    await this.rules.destroy({ where: { id, orgId } });
  }

  async setDefault(orgId: string, effect: string) {
    await this.orgs.update({ defaultEffect: effect }, { where: { id: orgId } });
  }

  private riskRank(r?: string | null): number {
    return r === "high" ? 3 : r === "medium" ? 2 : r === "low" ? 1 : 0;
  }

  // The higher of two risk levels — lets a matched threat raise (never lower) the request's risk.
  private higherRisk(a?: string | null, b?: string | null): string | null {
    const rank = Math.max(this.riskRank(a), this.riskRank(b));
    return rank === 3 ? "high" : rank === 2 ? "medium" : rank === 1 ? "low" : null;
  }

  // First enabled rule (by position) that matches wins; otherwise the org default.
  // A rule's maxRisk means "applies only when the request's risk is at or below it".
  async evaluate(orgId: string, input: { toolName?: string; subject?: string; risk?: string }) {
    const org = await this.orgs.findByPk(orgId);
    const rules = await this.rules.findAll({ where: { orgId }, order: [["position", "ASC"]] });
    // #2 — snapshot the exact effective policy this decision resolves against, so it can be replayed.
    const { hash: policyHash, snapshot: policySnapshot } = this.snapshotOf(org, rules);
    // Emergency stop: when armed, EVERY agent action is denied org-wide, ahead of any rule. Immediate
    // (the hook re-evaluates per call), authoritative, and named in the audit reason.
    const ks = org?.killSwitch as any;
    if (ks?.armed) {
      return {
        decision: "deny",
        matchedRule: { id: "kill_switch", description: ks.reason ? `Emergency stop: ${ks.reason}` : "Emergency stop active — all agent actions are blocked" },
        threats: [] as any[], threat: null as any, effectiveRisk: input.risk || null,
        policyHash, policySnapshot,
      };
    }
    const tool = input.toolName || "";
    const subject = input.subject || "";
    // Behavioral threat catalog. A matched threat RAISES the effective risk (never lowers it), so a
    // dangerous action (reverse shell, rm -rf /, cloud-metadata SSRF, …) is handled by the tenant's
    // existing risk→effect policy even when no rule names it. Matched threats ride in the result so
    // the gateway can name them in the audit reason.
    const threats = scanThreats(tool, subject);
    // Admin-authored custom threat rules (per-org) scan alongside the built-in catalog — same
    // observe/enforce + tighten-only handling, since each hit carries {id, category, severity}.
    const compiledCustom = compileCustomThreats((org?.customThreats as any) || []);
    if (compiledCustom.length) threats.push(...scanCustomThreats(subject, compiledCustom));
    // Observe vs enforce: only ENFORCED threats raise the effective risk; observed-only threats are
    // still surfaced + audited but don't change the decision (per-tenant safe rollout).
    const enforced = enforcedThreats(threats, (org?.threatPolicy as any) || undefined);
    const effectiveRisk = this.higherRisk(input.risk, worstThreatRisk(enforced));
    const threat = topThreat(threats);

    const mk = (decision: string, matchedRule: any) => ({ decision, matchedRule, threats, threat, effectiveRisk, policyHash, policySnapshot });

    // Resolve the decision at a given risk level: first matching rule (by position) wins, else the
    // org's risk-based auto-decision, else the default.
    const decideAt = (riskLevel?: string): { decision: string; matchedRule: any } => {
      const rank = this.riskRank(riskLevel);
      for (const r of rules) {
        if (!r.enabled) continue;
        // Linear-time RE2 matching (compileSafe) so an admin-supplied rule pattern can't ReDoS the gate.
        if (r.toolPattern && r.toolPattern !== "*") {
          if (!safeTest(compileSafe(r.toolPattern), tool)) continue;
        }
        if (r.subjectPattern) {
          if (!safeTest(compileSafe(r.subjectPattern), subject)) continue;
        }
        // Per-risk effect (riskEffects) decides by risk; else legacy maxRisk + single effect.
        const re = r.riskEffects as any;
        if (re && typeof re === "object") {
          const eff = re[riskLevel || ""];
          if (["allow", "deny", "ask"].includes(eff)) return { decision: eff, matchedRule: { id: r.id, description: r.description } };
          continue; // no effect for this risk on this rule → next rule
        }
        if (r.maxRisk && rank > this.riskRank(r.maxRisk)) continue;
        return { decision: r.effect, matchedRule: { id: r.id, description: r.description } };
      }
      const rp = (org?.riskPolicy as any) || {};
      const riskEffect = rp[riskLevel || ""];
      if (["allow", "deny", "ask"].includes(riskEffect)) {
        return { decision: riskEffect, matchedRule: { id: null, description: `${riskLevel} risk → ${riskEffect}` } };
      }
      return { decision: org?.defaultEffect || "ask", matchedRule: null };
    };

    // A matched threat may only TIGHTEN the outcome, never loosen it: decide at the request's own
    // risk (the tenant's configured baseline) AND at the threat-elevated risk, and keep the more
    // restrictive — so an elevated risk can never skip a scoped deny rule.
    const base = decideAt(input.risk);
    const chosen = threats.length ? this.moreRestrictive(base, decideAt(effectiveRisk)) : base;
    return mk(chosen.decision, chosen.matchedRule);
  }

  // deny > ask > allow — returns whichever decision is more restrictive.
  private moreRestrictive(a: { decision: string; matchedRule: any }, b: { decision: string; matchedRule: any }) {
    const rank = (d: string) => (d === "deny" ? 3 : d === "ask" ? 2 : 1);
    return rank(b.decision) > rank(a.decision) ? b : a;
  }

  // Set (or clear, when effect is null/"") the auto-decision for a risk level.
  async setRiskEffect(orgId: string, risk: string, effect: string | null) {
    const org = await this.orgs.findByPk(orgId);
    const rp = { ...((org?.riskPolicy as any) || {}) };
    if (effect) rp[risk] = effect;
    else delete rp[risk];
    await this.orgs.update({ riskPolicy: rp }, { where: { id: orgId } });
  }

  // Behavioral-threat enforcement. { mode?: "enforce"|"observe", minSeverity?: "low|medium|high|
  // critical" }. Empty/default enforces all; "observe" detects + audits but never raises the
  // decision (safe rollout); minSeverity enforces only threats at/above that severity.
  async setThreatPolicy(orgId: string, policy: any) {
    const p: any = {};
    if (policy?.mode === "observe" || policy?.mode === "enforce") p.mode = policy.mode;
    if (["low", "medium", "high", "critical"].includes(policy?.minSeverity)) p.minSeverity = policy.minSeverity;
    await this.orgs.update({ threatPolicy: p }, { where: { id: orgId } });
    return p;
  }

  // --- Emergency stop (kill switch) ---
  async getKillSwitch(orgId: string) {
    const org = await this.orgs.findByPk(orgId);
    const ks = (org?.killSwitch as any) || {};
    return { armed: !!ks.armed, reason: ks.reason || null, by: ks.by || null, at: ks.at || null };
  }

  async setKillSwitch(orgId: string, armed: boolean, reason?: string, by?: string | null) {
    const ks = armed
      ? { armed: true, reason: String(reason || "").trim().slice(0, 300) || null, by: by || null, at: new Date().toISOString() }
      : { armed: false };
    await this.orgs.update({ killSwitch: ks }, { where: { id: orgId } });
    return this.getKillSwitch(orgId);
  }
}

import { BadRequestException, Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Org, PolicyRule } from "../models";
import { generateId } from "../common/crypto";
import { scanThreats, worstThreatRisk, topThreat } from "../dlp/threats";

@Injectable()
export class PolicyService {
  constructor(
    @InjectModel(Org) private readonly orgs: typeof Org,
    @InjectModel(PolicyRule) private readonly rules: typeof PolicyRule,
  ) {}

  // Validate a user-supplied regex at WRITE time (not per-request evaluate): reject invalid or
  // oversized patterns so a bad/catastrophic-backtracking pattern can't be stored and hammered.
  private assertPattern(p: any, field: string) {
    if (p == null || p === "" || p === "*") return;
    const s = String(p);
    if (s.length > 200) throw new BadRequestException(`${field} too long (max 200 characters)`);
    try { new RegExp(s); } catch { throw new BadRequestException(`${field} is not a valid regular expression`); }
  }

  async get(orgId: string) {
    const org = await this.orgs.findByPk(orgId);
    const rules = await this.rules.findAll({ where: { orgId }, order: [["position", "ASC"]] });
    return {
      defaultEffect: org?.defaultEffect || "ask",
      onTimeout: org?.onTimeout || "deny",
      approvalMode: org?.approvalMode === "guardrails" ? "guardrails" : "ladder",
      riskPolicy: (org?.riskPolicy as any) || {},
      escalationChain: (org?.escalationChain as any) || [],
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

  async setTimeout(orgId: string, onTimeout: string) {
    await this.orgs.update({ onTimeout }, { where: { id: orgId } });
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
    const tool = input.toolName || "";
    const subject = input.subject || "";
    // Behavioral threat catalog. A matched threat RAISES the effective risk (never lowers it), so a
    // dangerous action (reverse shell, rm -rf /, cloud-metadata SSRF, …) is handled by the tenant's
    // existing risk→effect policy even when no rule names it. Matched threats ride in the result so
    // the gateway can name them in the audit reason.
    const threats = scanThreats(tool, subject);
    const effectiveRisk = this.higherRisk(input.risk, worstThreatRisk(threats));
    const threat = topThreat(threats);
    const reqRank = this.riskRank(effectiveRisk);

    // Enforcement mode. "guardrails" answers an `ask` via the AI tool's OWN prompt (no Reins
    // dialog/channels) — askMode rides in the response so the hook branches, and the dialog is
    // forced off (that's the native prompt's job). Default "ladder" derives the desktop-dialog tier
    // from the escalation chain: no chain → dialog on (25s, legacy); a "dialog" step → on with its
    // window; a chain without "dialog" → off (escalate straight to the remote channels).
    const guardrails = org?.approvalMode === "guardrails";
    const askMode = guardrails ? "native" : "ladder";
    const chain = Array.isArray(org?.escalationChain) ? (org!.escalationChain as any[]) : [];
    const dlg = chain.find((s: any) => s?.channel === "dialog");
    const dialog = guardrails
      ? { enabled: false, windowSec: 0 }
      : chain.length === 0 ? { enabled: true, windowSec: 25 } : dlg ? { enabled: true, windowSec: Number(dlg.windowSec) || 25 } : { enabled: false, windowSec: 0 };
    const mk = (decision: string, matchedRule: any) => ({ decision, matchedRule, dialog, askMode, threats, threat, effectiveRisk });

    for (const r of rules) {
      if (!r.enabled) continue;
      if (r.toolPattern && r.toolPattern !== "*") {
        try {
          if (!new RegExp(r.toolPattern).test(tool)) continue;
        } catch {
          continue; // skip malformed patterns rather than crash the gate
        }
      }
      if (r.subjectPattern) {
        try {
          if (!new RegExp(r.subjectPattern).test(subject)) continue;
        } catch {
          continue;
        }
      }
      // Patterns matched. Per-risk effect (if set on this rule) decides by the request's risk
      // level; a risk left unset falls through to the next rule. Legacy rules (no riskEffects)
      // use maxRisk + the single effect.
      const re = r.riskEffects as any;
      if (re && typeof re === "object") {
        const eff = re[effectiveRisk || ""];
        if (["allow", "deny", "ask"].includes(eff)) return mk(eff, { id: r.id, description: r.description });
        continue; // no effect for this risk on this rule → try the next rule
      }
      if (r.maxRisk && reqRank > this.riskRank(r.maxRisk)) continue;
      return mk(r.effect, { id: r.id, description: r.description });
    }
    // Risk-based auto-decision — applies when no explicit rule matched.
    const rp = (org?.riskPolicy as any) || {};
    const riskEffect = rp[effectiveRisk || ""];
    if (["allow", "deny", "ask"].includes(riskEffect)) {
      return mk(riskEffect, { id: null, description: `${effectiveRisk} risk → ${riskEffect}` });
    }
    return mk(org?.defaultEffect || "ask", null);
  }

  // Enforcement mode: "ladder" (Reins dialog/escalation on ask) | "guardrails" (ask → tool's own prompt).
  async setApprovalMode(orgId: string, mode: string) {
    const m = mode === "guardrails" ? "guardrails" : "ladder";
    await this.orgs.update({ approvalMode: m }, { where: { id: orgId } });
    return { approvalMode: m };
  }

  // Ordered escalation ladder: [{channel, windowSec}]. Validates channels + clamps windows.
  async setEscalationChain(orgId: string, chain: any[]) {
    const ALLOWED = ["dialog", "slack", "telegram", "whatsapp", "sms", "voice", "teams"];
    const clean = Array.isArray(chain)
      ? chain
          .filter((s) => s && ALLOWED.includes(s.channel))
          .map((s) => ({ channel: s.channel, windowSec: Math.min(Math.max(Number(s.windowSec) || 60, 5), 600) }))
      : [];
    await this.orgs.update({ escalationChain: clean }, { where: { id: orgId } });
    return clean;
  }

  // Set (or clear, when effect is null/"") the auto-decision for a risk level.
  async setRiskEffect(orgId: string, risk: string, effect: string | null) {
    const org = await this.orgs.findByPk(orgId);
    const rp = { ...((org?.riskPolicy as any) || {}) };
    if (effect) rp[risk] = effect;
    else delete rp[risk];
    await this.orgs.update({ riskPolicy: rp }, { where: { id: orgId } });
  }
}

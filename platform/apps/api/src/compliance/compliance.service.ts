import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Op } from "sequelize";
import { AuditLog, Approval, Detection, Device, User, PolicyRule, UsageEvent, SecurityFinding } from "../models";
import { COVERAGE, FRAMEWORKS, FrameworkId } from "./coverage-map";

// Compliance COVERAGE mapping: the curated CAGIS-control → framework-clause crosswalk, annotated with
// each org's LIVE evidence counts and rolled up into a per-framework coverage summary. Read-only.
@Injectable()
export class ComplianceService {
  constructor(
    @InjectModel(AuditLog) private readonly auditLogs: typeof AuditLog,
    @InjectModel(Approval) private readonly approvals: typeof Approval,
    @InjectModel(Detection) private readonly detections: typeof Detection,
    @InjectModel(Device) private readonly devices: typeof Device,
    @InjectModel(User) private readonly users: typeof User,
    @InjectModel(PolicyRule) private readonly rules: typeof PolicyRule,
    @InjectModel(UsageEvent) private readonly usage: typeof UsageEvent,
    @InjectModel(SecurityFinding) private readonly findings: typeof SecurityFinding,
  ) {}

  private async counts(orgId: string): Promise<Record<string, number>> {
    const where = { where: { orgId } };
    const [decisions, policyRules, detections, auditLogs, devices, users, usageEvents, injectionFindings, mcpFindings, chainedDecisions] = await Promise.all([
      this.approvals.count(where),
      this.rules.count(where),
      this.detections.count(where),
      this.auditLogs.count(where),
      this.devices.count(where),
      this.users.count(where),
      this.usage.count(where),
      this.findings.count({ where: { orgId, kind: "injection" } }),
      this.findings.count({ where: { orgId, kind: "mcp" } }),
      this.approvals.count({ where: { orgId, seq: { [Op.ne]: null } } }), // hash-chained decisions
    ]);
    return { decisions, policyRules, detections, auditLogs, devices, users, usageEvents, injectionFindings, mcpFindings, chainedDecisions };
  }

  async coverage(orgId: string) {
    const counts = await this.counts(orgId);

    // Each control, annotated with its live evidence count for this org.
    const controls = COVERAGE.map((c) => {
      const evidenceCount = counts[c.evidenceKey] ?? 0;
      const clauseCount = (Object.values(c.frameworks) as string[][]).reduce((n, a) => n + a.length, 0);
      return {
        id: c.id,
        control: c.control,
        description: c.description,
        evidence: c.evidence,
        evidenceCount,
        active: evidenceCount > 0,
        link: c.link,
        frameworks: c.frameworks,
        clauseCount,
      };
    });

    // Per-framework roll-up: which clauses CAGIS maps to, and how many are backed by live evidence.
    const frameworks = FRAMEWORKS.map((f) => {
      const clauses = new Set<string>();
      const evidenced = new Set<string>(); // dedupe: a clause shared by 2+ active controls counts once
      const contributing: string[] = [];
      for (const c of controls) {
        const cl = c.frameworks[f.id as FrameworkId] || [];
        if (!cl.length) continue;
        cl.forEach((x) => clauses.add(x));
        contributing.push(c.id);
        if (c.active) cl.forEach((x) => evidenced.add(x));
      }
      return {
        id: f.id,
        name: f.name,
        full: f.full,
        mappedClauses: clauses.size,
        clausesWithEvidence: evidenced.size, // always <= mappedClauses
        controls: contributing,
      };
    });

    return { generatedAt: new Date().toISOString(), frameworks, controls };
  }
}

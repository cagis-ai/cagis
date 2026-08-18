// Curated mapping of CAGIS controls → the framework controls they provide EVIDENCE for. This is a
// crosswalk (the kind a GRC tool ships), not a compliance guarantee — CAGIS supplies controls/evidence
// that support these clauses; certification is the customer's. Control IDs are the published clause
// numbers (SOC 2 Trust Services Criteria 2017, ISO/IEC 27001:2022 Annex A, GDPR articles, HIPAA
// Security Rule 45 CFR §164). `evidence` names the live artifact CAGIS produces + where to see it.

export const FRAMEWORKS = [
  { id: "soc2", name: "SOC 2", full: "SOC 2 (Trust Services Criteria)" },
  { id: "iso27001", name: "ISO 27001", full: "ISO/IEC 27001:2022 Annex A" },
  { id: "gdpr", name: "GDPR", full: "EU GDPR" },
  { id: "hipaa", name: "HIPAA", full: "HIPAA Security Rule (45 CFR §164)" },
] as const;

export type FrameworkId = (typeof FRAMEWORKS)[number]["id"];

export type CoverageControl = {
  id: string;
  control: string;
  description: string;
  evidence: string;       // what CAGIS records that supports these clauses
  evidenceKey: string;    // which live count to attach (see compliance.service)
  link: string;           // dashboard route where the evidence lives
  frameworks: Record<FrameworkId, string[]>;
};

export const COVERAGE: CoverageControl[] = [
  {
    id: "threat-detection",
    control: "Behavioral threat detection & blocking",
    description: "On-device 60-rule catalog + multi-step chains + shell-AST de-obfuscation detects and blocks malicious agent actions before they run.",
    evidence: "Threat detections and denied/asked actions on the audit trail",
    evidenceKey: "decisions",
    link: "/dashboard/audit",
    frameworks: {
      soc2: ["CC6.8", "CC7.1", "CC7.2"],
      iso27001: ["A.8.7", "A.8.16"],
      gdpr: ["Art. 32(1)(b)"],
      hipaa: ["§164.308(a)(1)(ii)(D)", "§164.308(a)(6)"],
    },
  },
  {
    id: "access-policy",
    control: "Approval policy & access enforcement",
    description: "Allow / ask / deny gate on every agent tool call, fails closed. Per-org policy governs what agents may do.",
    evidence: "Configured policy rules and per-decision audit records",
    evidenceKey: "policyRules",
    link: "/dashboard/policy",
    frameworks: {
      soc2: ["CC6.1", "CC6.3"],
      iso27001: ["A.5.15", "A.8.2", "A.8.3"],
      gdpr: ["Art. 25", "Art. 32(1)(b)"],
      hipaa: ["§164.312(a)(1)"],
    },
  },
  {
    id: "dlp",
    control: "PII & secret DLP with tokenization",
    description: "Secrets and PII are detected and swapped for reversible vault tokens before reaching the model, logs, or the wire — only metadata leaves the machine.",
    evidence: "DLP detections (metadata-only) per endpoint and user",
    evidenceKey: "detections",
    link: "/dashboard/dlp",
    frameworks: {
      soc2: ["CC6.7", "C1.1"],
      iso27001: ["A.8.10", "A.8.11", "A.8.12"],
      gdpr: ["Art. 5(1)(f)", "Art. 32"],
      hipaa: ["§164.312(a)(2)(iv)", "§164.312(e)(1)"],
    },
  },
  {
    id: "audit-trail",
    control: "Immutable audit trail",
    description: "Every decision and configuration change is logged and attributed to a person, session, and machine.",
    evidence: "Decision + configuration-change audit log entries",
    evidenceKey: "auditLogs",
    link: "/dashboard/audit-log",
    frameworks: {
      soc2: ["CC4.1", "CC7.2", "CC7.3"],
      iso27001: ["A.8.15", "A.8.16", "A.5.28"],
      gdpr: ["Art. 5(2)", "Art. 30"],
      hipaa: ["§164.312(b)"],
    },
  },
  {
    id: "inventory",
    control: "AI asset inventory",
    description: "A fleet-wide inventory of the AI agents, MCP servers, plugins, and tools present on every endpoint.",
    evidence: "Inventoried devices and AI assets",
    evidenceKey: "devices",
    link: "/dashboard/inventory",
    frameworks: {
      soc2: ["CC3.2", "CC6.1", "CC7.1"],
      iso27001: ["A.5.9", "A.8.1"],
      gdpr: ["Art. 30", "Art. 35"],
      hipaa: ["§164.310(d)(1)"],
    },
  },
  {
    id: "identity",
    control: "Identity & access governance",
    description: "Per-person identity across the fleet with roles and multi-tenant scoping, so every action ties to a real, authorized user.",
    evidence: "Users, roles, and per-user attribution",
    evidenceKey: "users",
    link: "/dashboard/team",
    frameworks: {
      soc2: ["CC6.1", "CC6.2", "CC6.3"],
      iso27001: ["A.5.16", "A.5.18"],
      gdpr: ["Art. 32"],
      hipaa: ["§164.308(a)(4)", "§164.312(a)(2)(i)"],
    },
  },
  {
    id: "change-mgmt",
    control: "Change & configuration governance",
    description: "Policy, custom rules, and settings changes are controlled and recorded, giving a reviewable change history.",
    evidence: "Configuration-change audit entries",
    evidenceKey: "auditLogs",
    link: "/dashboard/audit-log",
    frameworks: {
      soc2: ["CC8.1"],
      iso27001: ["A.8.9", "A.8.32"],
      gdpr: ["Art. 25"],
      hipaa: ["§164.308(a)(8)"],
    },
  },
  {
    id: "cost-monitoring",
    control: "Usage & cost monitoring",
    description: "Per-agent and per-team token/cost metering and budgets provide operational oversight of AI usage.",
    evidence: "Metered usage events",
    evidenceKey: "usageEvents",
    link: "/dashboard/usage",
    frameworks: {
      soc2: ["A1.1"],
      iso27001: ["A.8.6"],
      gdpr: [],
      hipaa: [],
    },
  },
];

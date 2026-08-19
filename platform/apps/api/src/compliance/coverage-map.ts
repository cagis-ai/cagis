// Curated mapping of CAGIS controls → the framework controls they provide EVIDENCE for. This is a
// crosswalk (the kind a GRC tool ships), not a compliance guarantee — CAGIS supplies controls/evidence
// that support these clauses; certification is the customer's. Control IDs are the published clause
// numbers: SOC 2 Trust Services Criteria 2017; ISO/IEC 27001:2022 Annex A; GDPR articles; HIPAA
// Security Rule 45 CFR §164; OWASP Agentic Security Initiative "Threats & Mitigations" (T1–T15); NIST
// AI RMF 1.0 (GOVERN/MAP/MEASURE/MANAGE subcategories); EU AI Act articles.

export const FRAMEWORKS = [
  { id: "soc2", name: "SOC 2", full: "SOC 2 (Trust Services Criteria)" },
  { id: "iso27001", name: "ISO 27001", full: "ISO/IEC 27001:2022 Annex A" },
  { id: "gdpr", name: "GDPR", full: "EU GDPR" },
  { id: "hipaa", name: "HIPAA", full: "HIPAA Security Rule (45 CFR §164)" },
  { id: "owasp_agentic", name: "OWASP Agentic", full: "OWASP Agentic AI — Threats & Mitigations (ASI T1–T15)" },
  { id: "nist_ai_rmf", name: "NIST AI RMF", full: "NIST AI Risk Management Framework 1.0" },
  { id: "eu_ai_act", name: "EU AI Act", full: "EU AI Act (Regulation 2024/1689)" },
] as const;

export type FrameworkId = (typeof FRAMEWORKS)[number]["id"];

export type CoverageControl = {
  id: string;
  control: string;
  description: string;
  evidence: string;       // what CAGIS records that supports these clauses
  evidenceKey: string;    // which live count to attach (see compliance.service)
  link: string;           // dashboard route where the evidence lives
  frameworks: Partial<Record<FrameworkId, string[]>>; // clause ids per framework (absent → not mapped)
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
      owasp_agentic: ["T2 Tool Misuse", "T3 Privilege Compromise", "T11 Unexpected Code Execution"],
      nist_ai_rmf: ["MEASURE 2.6", "MANAGE 4.1"],
      eu_ai_act: ["Art. 15", "Art. 9"],
    },
  },
  {
    id: "injection-defense",
    control: "Prompt-injection & jailbreak defense",
    description: "Detects jailbreak attempts in user prompts and indirect prompt-injection smuggled into untrusted tool output (the agent's command channel), flagging or blocking before the model acts on it.",
    evidence: "Prompt-injection detections on the Threats page (metadata only)",
    evidenceKey: "injectionFindings",
    link: "/dashboard/threats",
    frameworks: {
      soc2: ["CC6.8", "CC7.1"],
      iso27001: ["A.8.7", "A.8.26"],
      owasp_agentic: ["T1 Memory Poisoning", "T6 Intent Breaking & Goal Manipulation", "T12 Agent Communication Poisoning"],
      nist_ai_rmf: ["MEASURE 2.7", "MANAGE 2.3"],
      eu_ai_act: ["Art. 15"],
    },
  },
  {
    id: "mcp-supply-chain",
    control: "MCP server supply-chain governance",
    description: "Every MCP server is checked for typosquatting, definition drift (rug-pulls), poisoned launch config, and hidden instructions — supply-chain integrity for the agent's tools.",
    evidence: "MCP threat findings on the Threats page",
    evidenceKey: "mcpFindings",
    link: "/dashboard/threats",
    frameworks: {
      soc2: ["CC6.1", "CC9.2"],
      iso27001: ["A.5.19", "A.5.21", "A.8.30"],
      owasp_agentic: ["T2 Tool Misuse", "T12 Agent Communication Poisoning", "T13 Rogue Agents"],
      nist_ai_rmf: ["MAP 4.1", "GOVERN 6.1"],
      eu_ai_act: ["Art. 15", "Art. 25"],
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
      owasp_agentic: ["T2 Tool Misuse", "T3 Privilege Compromise"],
      nist_ai_rmf: ["GOVERN 1.1", "MANAGE 2.3"],
      eu_ai_act: ["Art. 14", "Art. 9"],
    },
  },
  {
    id: "emergency-stop",
    control: "Emergency stop (kill switch)",
    description: "A break-glass control an admin can arm to instantly deny every agent action org-wide and lock new sessions — the human 'stop button' for a suspected compromise or runaway agent.",
    evidence: "Gate decisions the kill switch denies through, and arm/disarm audit entries",
    evidenceKey: "decisions",
    link: "/dashboard/policy",
    frameworks: {
      soc2: ["CC7.3", "CC7.4"],
      iso27001: ["A.5.24", "A.5.26"],
      owasp_agentic: ["T4 Resource Overload", "T10 Overwhelming Human-in-the-Loop", "T13 Rogue Agents"],
      nist_ai_rmf: ["MANAGE 2.4"],
      eu_ai_act: ["Art. 14"],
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
      nist_ai_rmf: ["MEASURE 2.10", "MAP 5.1"],
      eu_ai_act: ["Art. 10"],
    },
  },
  {
    id: "audit-trail",
    control: "Configuration-change audit trail",
    description: "Every configuration change (policy, rules, settings) is logged and attributed to a person, session, and machine. (Agent decisions are covered by the threat-detection and tamper-evident-audit controls.)",
    evidence: "Configuration-change audit log entries",
    evidenceKey: "auditLogs",
    link: "/dashboard/audit-log",
    frameworks: {
      soc2: ["CC4.1", "CC7.2", "CC7.3"],
      iso27001: ["A.8.15", "A.8.16", "A.5.28"],
      gdpr: ["Art. 5(2)", "Art. 30"],
      hipaa: ["§164.312(b)"],
      owasp_agentic: ["T8 Repudiation & Untraceability"],
      nist_ai_rmf: ["GOVERN 1.4", "MEASURE 1.1"],
      eu_ai_act: ["Art. 12"],
    },
  },
  {
    id: "tamper-evident-audit",
    control: "Tamper-evident audit chain",
    description: "The governance-decision log is a per-org SHA-256 hash chain — a verify pass detects any altered, deleted, or reordered record, so the audit trail is provably intact.",
    evidence: "Hash-chained governance decisions (verifiable)",
    evidenceKey: "chainedDecisions",
    link: "/dashboard/audit",
    frameworks: {
      soc2: ["CC4.1", "CC7.3"],
      iso27001: ["A.8.15", "A.5.28"],
      hipaa: ["§164.312(c)(1)", "§164.312(b)"],
      owasp_agentic: ["T8 Repudiation & Untraceability"],
      nist_ai_rmf: ["GOVERN 1.4", "MEASURE 1.1"],
      eu_ai_act: ["Art. 12"],
    },
  },
  {
    id: "inventory",
    control: "AI asset inventory",
    description: "A fleet-wide inventory of the AI agents, MCP servers, plugins, and tools present on every endpoint, with content-integrity hashing to catch silent redefinition.",
    evidence: "Inventoried devices and AI assets",
    evidenceKey: "devices",
    link: "/dashboard/inventory",
    frameworks: {
      soc2: ["CC3.2", "CC6.1", "CC7.1"],
      iso27001: ["A.5.9", "A.8.1"],
      gdpr: ["Art. 30", "Art. 35"],
      hipaa: ["§164.310(d)(1)"],
      owasp_agentic: ["T13 Rogue Agents", "T2 Tool Misuse"],
      nist_ai_rmf: ["GOVERN 1.6", "MAP 1.1"],
      eu_ai_act: ["Art. 9", "Art. 72"],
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
      owasp_agentic: ["T8 Repudiation & Untraceability", "T9 Identity Spoofing"],
      nist_ai_rmf: ["GOVERN 2.1", "GOVERN 3.2"],
      eu_ai_act: ["Art. 26"],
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
      nist_ai_rmf: ["GOVERN 1.5", "MANAGE 4.1"],
      eu_ai_act: ["Art. 9", "Art. 72"],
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
      owasp_agentic: ["T4 Resource Overload"],
      nist_ai_rmf: ["MANAGE 2.2"],
    },
  },
];

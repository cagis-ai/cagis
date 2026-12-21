// Sequelize models mapped onto the EXISTING Postgres tables (underscored columns),
// so the new stack reads the same data — no migration needed for cutover.
import { Table, Column, Model, DataType, PrimaryKey } from "sequelize-typescript";

@Table({ tableName: "orgs", timestamps: false, underscored: true })
export class Org extends Model {
  @PrimaryKey @Column(DataType.UUID) id: string;
  @Column(DataType.TEXT) name: string;
  @Column(DataType.TEXT) slug: string;
  @Column(DataType.TEXT) defaultEffect: string;
  @Column(DataType.JSONB) riskPolicy: any; // { low?: effect, medium?: effect, high?: effect }
  @Column(DataType.JSONB) dlpPolicy: any; // per-detector action override { [detectorId]: "allow"|"log"|"mask"|"redact"|"tokenize"|"block" }
  @Column(DataType.JSONB) threatPolicy: any; // behavioral-threat enforcement { mode?: "enforce"|"observe", minSeverity?: "low"|"medium"|"high"|"critical" } — default enforces all
  @Column(DataType.JSONB) capabilities: any; // org-level feature toggles { gate|dlp|audit|ask|inventory: false } — absent = enabled (org AND user must allow)
  @Column(DataType.JSONB) customDetectors: any; // admin-defined DLP detectors [{ id, name, category, pattern, flags? }]
  @Column(DataType.JSONB) dlpAllowlist: any; // email DLP allowlist { domains: string[], addresses: string[] } — internal emails NOT flagged as PII
  @Column(DataType.JSONB) customThreats: any; // admin-defined behavioral threat rules [{ id, name, category, severity, pattern, flags? }]
  @Column(DataType.JSONB) forensicsPolicy: any; // forensic content-review tier { mode: flagged|all, form: redacted|raw, retentionDays }
  @Column(DataType.JSONB) qualityPolicy: any; // Jev/TypeSafe quality-judge { enabled, endpoint, apiKeyEnc (AES), sampleRate, retentionDays } — OFF by default; scores REDACTED transcripts
  @Column(DataType.JSONB) githubPolicy: any; // GitHub/CodeRabbit PR-review scoring { enabled, baseUrl, tokenEnc (AES), repos:string[], lookbackDays } — OFF by default; stores counts/metadata only, never comment bodies
  @Column(DataType.TEXT) plan: string; // "team" | "enterprise" (absent → team) — gates Enterprise-only connectors/dashboards
  @Column(DataType.JSONB) permissionPolicy: any; // Claude Code permission rules synced to employees: { allow|deny|ask: string[] }
  @Column(DataType.JSONB) routingPolicy: any; // LLM gateway model routing: { enabled, primary, fallback:string[], providers:{ name:{type,baseUrl,keyEnc} } } — provider keys AES-encrypted
  @Column(DataType.JSONB) budgetPolicy: any; // LLM spend budgets: { enabled, monthlyUsdLimit, perUserMonthlyUsdLimit, onExceed:"block"|"warn" } — enforced by the gateway off usage_events
  @Column(DataType.JSONB) ssoConfig: any; // OIDC SSO: { enabled, issuer, clientId, clientSecretEnc (AES), allowedDomains:string[], buttonLabel } — clientSecret encrypted at rest
  @Column(DataType.JSONB) samlConfig: any; // SAML 2.0 SP: { enabled, idpEntityId, idpSsoUrl, idpCert (public signing cert), allowedDomains:string[], buttonLabel, nameIdFormat, wantAuthnResponseSigned }
  @Column(DataType.JSONB) killSwitch: any; // emergency stop: { armed, reason, by, at } — when armed, the gate denies ALL actions org-wide + permissions lock
  @Column(DataType.JSONB) menuConfig: any; // per-tenant dashboard menu visibility { [menuKey]: false } — super-admin-managed; absent/true = visible. Never gates a super_admin.
  @Column(DataType.UUID) packageId: string; // assigned tenant package (a named tier); null → the default package. Sets the baseline for capabilities + menuConfig, which the per-tenant fields above OVERRIDE.
  @Column(DataType.DATE) createdAt: Date;
}

// A tenant PACKAGE — a named tier (super-admin managed) that sets a baseline for BOTH functionality
// (capabilities) and UI (menuConfig). One package may be flagged isDefault → it applies to every tenant
// that has no explicit packageId. Per-tenant orgs.capabilities / orgs.menuConfig override this baseline.
@Table({ tableName: "packages", timestamps: false, underscored: true })
export class Package extends Model {
  @PrimaryKey @Column(DataType.UUID) id: string;
  @Column(DataType.TEXT) name: string;
  @Column(DataType.JSONB) capabilities: any; // { [cap]: false } disables in this tier; absent = on
  @Column(DataType.JSONB) menuConfig: any;    // { [menuKey]: false } hides in this tier; absent = visible
  @Column(DataType.BOOLEAN) isDefault: boolean; // the tier applied to tenants with no explicit package
  @Column(DataType.DATE) createdAt: Date;
}

@Table({ tableName: "users", timestamps: false, underscored: true })
export class User extends Model {
  @PrimaryKey @Column(DataType.UUID) id: string;
  @Column(DataType.TEXT) username: string;
  @Column(DataType.TEXT) email: string;
  @Column(DataType.TEXT) passwordHash: string;
  @Column(DataType.TEXT) role: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.TEXT) apiTokenHash: string;
  @Column(DataType.TEXT) apiTokenEnc: string; // AES-256-GCM of the raw agent token, so admins/self can reveal it later (opt-in convenience; weaker than hash-only)
  @Column(DataType.JSONB) capabilities: any; // per-user feature toggles { gate|dlp|audit|ask|inventory: false } — absent = enabled
  @Column(DataType.UUID) teamId: string; // team / cost-center for per-team analytics (nullable)
  @Column(DataType.JSONB) routingPolicy: any; // per-user LLM routing override (same shape as Org.routingPolicy) — null = inherit team/org; most-specific wins
  @Column(DataType.JSONB) budgetPolicy: any; // per-user LLM spend budget override (same shape as Org.budgetPolicy) — null = inherit team/org
  @Column(DataType.TEXT) ssoSub: string; // IdP subject this account is bound to (set on first SSO login); prevents email-reassignment takeover
  @Column(DataType.DATE) createdAt: Date;
}

@Table({ tableName: "policy_rules", timestamps: false, underscored: true })
export class PolicyRule extends Model {
  @PrimaryKey @Column(DataType.UUID) id: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.INTEGER) position: number;
  @Column(DataType.TEXT) description: string;
  @Column(DataType.TEXT) toolPattern: string;
  @Column(DataType.TEXT) subjectPattern: string;
  @Column(DataType.TEXT) maxRisk: string;
  @Column(DataType.TEXT) effect: string; // legacy single effect (fallback when riskEffects absent)
  @Column(DataType.JSONB) riskEffects: any; // per-risk effect for this rule { low?|medium?|high?: "allow"|"ask"|"deny" } — absent risk = fall through
  @Column(DataType.BOOLEAN) enabled: boolean;
  @Column(DataType.DATE) createdAt: Date;
}

@Table({ tableName: "approvals", timestamps: false, underscored: true })
export class Approval extends Model {
  @PrimaryKey @Column(DataType.TEXT) id: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.UUID) userId: string;
  @Column(DataType.TEXT) source: string;
  @Column(DataType.TEXT) toolName: string;
  @Column(DataType.TEXT) summary: string;
  @Column(DataType.TEXT) subject: string;
  @Column(DataType.TEXT) risk: string;
  @Column(DataType.TEXT) cwd: string;
  @Column(DataType.TEXT) sessionId: string;
  @Column(DataType.TEXT) status: string;
  @Column(DataType.TEXT) decidedBy: string;
  @Column(DataType.TEXT) reason: string;
  // Tamper-evident hash chain (per-org): seq is a per-org monotonic counter; rowHash =
  // sha256(orgId|seq|prevHash|immutable-fields); prevHash links to the previous row's rowHash.
  // A verify pass detects any mutated/deleted/reordered row. Null on legacy (pre-chain) rows.
  @Column(DataType.BIGINT) seq: number;
  @Column(DataType.TEXT) prevHash: string;
  @Column(DataType.TEXT) rowHash: string;
  @Column(DataType.TEXT) hashAlg: string; // "hmac-sha256" (keyed, current) | null → legacy "sha256"
  // Deterministic replay (#2): the rule that fired + a content hash of the effective policy snapshot in
  // force at decision time (full snapshot stored in policy_snapshots). content_ver=2 binds both into
  // rowHash; null (legacy rows) uses the v1 content formula.
  @Column(DataType.TEXT) matchedRuleId: string;
  @Column(DataType.TEXT) policyHash: string;
  @Column(DataType.INTEGER) contentVer: number;
  @Column(DataType.DATE) createdAt: Date;
  @Column(DataType.DATE) resolvedAt: Date;
}

// ===== Governance control-plane (merged from AIControlPanel) — all org-scoped =====

@Table({ tableName: "devices", timestamps: false, underscored: true })
export class Device extends Model {
  @PrimaryKey @Column(DataType.TEXT) id: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.TEXT) hostname: string;
  @Column(DataType.TEXT) os: string;
  @Column(DataType.TEXT) osVersion: string;
  @Column(DataType.UUID) userId: string;
  @Column(DataType.TEXT) userEmail: string;
  @Column(DataType.DATE) lastSeenAt: Date;
  @Column(DataType.DATE) createdAt: Date;
}

@Table({ tableName: "assets", timestamps: false, underscored: true })
export class Asset extends Model {
  @PrimaryKey @Column(DataType.TEXT) id: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.TEXT) deviceId: string;
  @Column(DataType.UUID) userId: string; // reporting user (one HOME = one user) — scopes staleness removal on shared hosts
  @Column(DataType.TEXT) type: string; // skill|agent|mcp_server|hook|ai_app|ide_extension|automation
  @Column(DataType.TEXT) name: string;
  @Column(DataType.TEXT) ownerEmail: string;
  @Column(DataType.TEXT) source: string;
  @Column(DataType.TEXT) riskLevel: string; // low|medium|high
  @Column(DataType.DATE) firstSeenAt: Date;
  @Column(DataType.DATE) lastSeenAt: Date;
  @Column(DataType.JSONB) meta: any;
  @Column(DataType.DATE) createdAt: Date;
  @Column(DataType.DATE) removedAt: Date; // set when a full snapshot no longer lists it (removed/disabled); cleared on re-sighting
}

@Table({ tableName: "usage_events", timestamps: false, underscored: true })
export class UsageEvent extends Model {
  @PrimaryKey @Column(DataType.TEXT) id: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.DATE) ts: Date;
  @Column(DataType.TEXT) provider: string;
  @Column(DataType.TEXT) source: string; // otel|admin_api|gateway
  @Column(DataType.TEXT) userEmail: string;
  @Column(DataType.TEXT) model: string;
  @Column(DataType.INTEGER) inputTokens: number;
  @Column(DataType.INTEGER) outputTokens: number;
  @Column(DataType.INTEGER) cacheReadTokens: number;
  @Column(DataType.INTEGER) cacheWriteTokens: number;
  @Column(DataType.DECIMAL(12, 6)) costUsd: number;
  @Column(DataType.DECIMAL(12, 6)) savedUsd: number; // saved by cost-optimization routing (baseline − actual)
  @Column(DataType.TEXT) channel: string;
  @Column(DataType.TEXT) dedupeKey: string; // gateway idempotency key — dedupes spooled re-sends (partial unique index on org_id,dedupe_key)
  @Column(DataType.UUID) userId: string; // stable join key to users (user_email kept for analytics-table joins)
  @Column(DataType.UUID) teamId: string; // denormalized team/cost-center for per-team rollups
  @Column(DataType.JSONB) meta: any; // { providerName, latencyMs, costMatched, outcome: ok|partial|error, status, attempts, error }
}

@Table({ tableName: "teams", timestamps: false, underscored: true })
export class Team extends Model {
  @PrimaryKey @Column(DataType.UUID) id: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.TEXT) name: string;
  @Column(DataType.TEXT) slug: string;
  @Column(DataType.UUID) leadUserId: string; // team lead → gets team-scoped (manager) analytics access
  @Column(DataType.JSONB) routingPolicy: any; // per-team LLM routing override (same shape as Org.routingPolicy) — null = inherit org; a user override still wins over this
  @Column(DataType.JSONB) budgetPolicy: any; // per-team LLM spend budget override (same shape as Org.budgetPolicy) — null = inherit org
  @Column(DataType.DATE) createdAt: Date;
}

@Table({ tableName: "seats", timestamps: false, underscored: true })
export class Seat extends Model {
  @PrimaryKey @Column(DataType.TEXT) id: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.TEXT) provider: string;
  @Column(DataType.TEXT) userEmail: string;
  @Column(DataType.TEXT) plan: string;
  @Column(DataType.TEXT) status: string;
  @Column(DataType.DATE) lastActiveAt: Date;
  @Column(DataType.DECIMAL(10, 2)) monthlyCostUsd: number;
  @Column(DataType.DATE) createdAt: Date;
}

@Table({ tableName: "connectors", timestamps: false, underscored: true })
export class Connector extends Model {
  @PrimaryKey @Column(DataType.TEXT) id: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.TEXT) type: string;
  @Column(DataType.TEXT) name: string;
  @Column(DataType.TEXT) configEncrypted: string;
  @Column(DataType.TEXT) status: string;
  @Column(DataType.DATE) lastSyncAt: Date;
  @Column(DataType.TEXT) lastError: string;
  @Column(DataType.DATE) createdAt: Date;
}

@Table({ tableName: "dlp_policies", timestamps: false, underscored: true })
export class DlpPolicy extends Model {
  @PrimaryKey @Column(DataType.TEXT) id: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.TEXT) name: string;
  @Column(DataType.TEXT) description: string;
  @Column(DataType.BOOLEAN) enabled: boolean;
  @Column(DataType.INTEGER) priority: number;
  @Column(DataType.JSONB) channels: any;
  @Column(DataType.JSONB) rules: any; // [{detector, action}]
  @Column(DataType.DATE) createdAt: Date;
}

@Table({ tableName: "detections", timestamps: false, underscored: true })
export class Detection extends Model {
  @PrimaryKey @Column(DataType.TEXT) id: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.DATE) ts: Date;
  @Column(DataType.TEXT) source: string;
  @Column(DataType.TEXT) channel: string;
  @Column(DataType.TEXT) detector: string;
  @Column(DataType.TEXT) action: string; // logged|masked|blocked
  @Column(DataType.INTEGER) count: number;
  @Column(DataType.TEXT) userEmail: string;
  // #3 — a short, already-redacted snippet (secrets→CGS_ tokens, PII→masked) of the content that triggered
  // this detection, so an operator can confirm on row-click that a real value was caught. NEVER raw: it is
  // captured only via redactedSample() and only on paths where the server legitimately holds the text
  // (evaluate() subject, OTLP bodies). The metadata-only hook path leaves it null.
  @Column(DataType.TEXT) sample: string;
  @Column(DataType.JSONB) meta: any;
  // The reporting agent (common/agent-source AGENT_IDS) — attribution only. `source`/`channel` above are the
  // SURFACE (prompt / output / tool name / otel:*), not the agent. Null where no agent reported it (OTLP,
  // transcript, legacy rows).
  @Column(DataType.TEXT) agent: string;
}

// Forensic content-review tier: retained (redacted, encrypted) LLM bodies that contained a
// detection. Only stored when the org+user `forensics` capability is on; bodies expire per policy.
@Table({ tableName: "audit_bodies", timestamps: false, underscored: true })
export class AuditBody extends Model {
  @PrimaryKey @Column(DataType.TEXT) id: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.TEXT) userEmail: string;
  @Column(DataType.DATE) ts: Date;
  @Column(DataType.TEXT) surface: string; // otel:request|otel:response | transcript:request|transcript:response
  @Column(DataType.TEXT) form: string; // redacted | raw
  @Column(DataType.TEXT) bodyEncrypted: string; // AES-256-GCM ciphertext of the (redacted) body
  @Column(DataType.JSONB) detections: any; // [{detector,category,count}] summary
  @Column(DataType.TEXT) sessionId: string;
  @Column(DataType.TEXT) extId: string; // dedup key for the transcript path (sessionId:messageUuid); null for OTEL
  @Column(DataType.DATE) createdAt: Date;
  @Column(DataType.DATE) expiresAt: Date; // retention horizon — filtered on read, purged later
}

// Hosted-surface activity (claude.ai / Chat) ingested from a provider's Compliance API. Admin +
// resource events only — NEVER prompt/response content. Only fetched for employees with the
// `hosted_visibility` capability enabled (server-side actor_ids[] allow-list).
@Table({ tableName: "compliance_events", timestamps: false, underscored: true })
export class ComplianceEvent extends Model {
  @PrimaryKey @Column(DataType.TEXT) id: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.TEXT) externalId: string; // provider event id — unique (orgId, externalId) for idempotent upsert
  @Column(DataType.TEXT) provider: string; // anthropic (extensible: openai, cursor, …)
  @Column(DataType.DATE) ts: Date;
  @Column(DataType.TEXT) actorEmail: string;
  @Column(DataType.TEXT) actorUserId: string;
  @Column(DataType.TEXT) action: string; // activity type, e.g. admin_api_key_created
  @Column(DataType.TEXT) resourceType: string; // coarse bucket: api_key|member|workspace|file|skill|other
  @Column(DataType.JSONB) raw: any;
  @Column(DataType.DATE) createdAt: Date;
}

// Claude Code Analytics: daily per-user productivity metrics from the Admin API. One row per
// (org, provider, day, actor). Extensible to other coding-assistant providers (Cursor/Copilot).
@Table({ tableName: "cc_analytics_days", timestamps: false, underscored: true })
export class CcAnalyticsDay extends Model {
  @PrimaryKey @Column(DataType.TEXT) id: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.TEXT) provider: string; // anthropic (extensible)
  @Column(DataType.DATE) date: Date;
  @Column(DataType.TEXT) actorEmail: string;
  @Column(DataType.TEXT) customerType: string;
  @Column(DataType.TEXT) terminalType: string;
  @Column(DataType.INTEGER) numSessions: number;
  @Column(DataType.INTEGER) linesAdded: number;
  @Column(DataType.INTEGER) linesRemoved: number;
  @Column(DataType.INTEGER) commits: number;
  @Column(DataType.INTEGER) pullRequests: number;
  @Column(DataType.INTEGER) toolAccepted: number;
  @Column(DataType.INTEGER) toolRejected: number;
  @Column(DataType.INTEGER) inputTokens: number;
  @Column(DataType.INTEGER) outputTokens: number;
  @Column(DataType.INTEGER) cacheReadTokens: number;
  @Column(DataType.INTEGER) cacheCreationTokens: number;
  @Column(DataType.DECIMAL(12, 6)) costUsd: number;
  @Column(DataType.JSONB) toolActions: any; // per-tool {accepted,rejected}
  @Column(DataType.JSONB) models: any; // model_breakdown
  @Column(DataType.DATE) createdAt: Date;
}

// Enterprise Analytics: org-wide daily engagement/adoption (Claude Enterprise Analytics API
// /summaries). Aggregate counts only — no per-user data, so no per-employee gating. One row/day.
@Table({ tableName: "engagement_days", timestamps: false, underscored: true })
export class EngagementDay extends Model {
  @PrimaryKey @Column(DataType.TEXT) id: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.TEXT) provider: string; // anthropic
  @Column(DataType.DATE) date: Date;
  @Column(DataType.INTEGER) assignedSeats: number;
  @Column(DataType.INTEGER) dau: number;
  @Column(DataType.INTEGER) wau: number;
  @Column(DataType.INTEGER) mau: number;
  @Column(DataType.DECIMAL(6, 2)) dailyAdoptionRate: number;
  @Column(DataType.DECIMAL(6, 2)) weeklyAdoptionRate: number;
  @Column(DataType.DECIMAL(6, 2)) monthlyAdoptionRate: number;
  @Column(DataType.INTEGER) coworkDau: number;
  @Column(DataType.INTEGER) coworkWau: number;
  @Column(DataType.INTEGER) coworkMau: number;
  @Column(DataType.INTEGER) pendingInvites: number;
  @Column(DataType.DATE) createdAt: Date;
}

// Enterprise Analytics per-user daily activity (/analytics/users). Per-person → stored ONLY for
// employees with `hosted_visibility` enabled (ingest-side filter; that API has no actor filter).
@Table({ tableName: "user_activity_days", timestamps: false, underscored: true })
export class UserActivityDay extends Model {
  @PrimaryKey @Column(DataType.TEXT) id: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.TEXT) provider: string;
  @Column(DataType.DATE) date: Date;
  @Column(DataType.TEXT) actorEmail: string;
  @Column(DataType.TEXT) actorUserId: string;
  @Column(DataType.INTEGER) chatMessages: number;
  @Column(DataType.INTEGER) chatConversations: number;
  @Column(DataType.INTEGER) chatProjects: number;
  @Column(DataType.INTEGER) skillsUsed: number;
  @Column(DataType.INTEGER) connectorsUsed: number;
  @Column(DataType.INTEGER) ccSessions: number;
  @Column(DataType.INTEGER) ccCommits: number;
  @Column(DataType.INTEGER) ccPullRequests: number;
  @Column(DataType.INTEGER) ccLinesAdded: number;
  @Column(DataType.INTEGER) ccLinesRemoved: number;
  @Column(DataType.INTEGER) coworkActions: number;
  @Column(DataType.INTEGER) webSearches: number;
  @Column(DataType.DECIMAL(12, 6)) costUsd: number; // from /user_cost_report (per user/day)
  @Column(DataType.JSONB) meta: any;
  @Column(DataType.DATE) createdAt: Date;
}

// Admin-action audit trail — config changes (policy, routing, budget, capabilities, plan,
// permissions, token reveals, DLP policy, enforcement mode). Distinct from the approval history
// (Approval) and the DLP forensic bodies (AuditBody). `detail` is redacted metadata — never secrets.
@Table({ tableName: "audit_logs", timestamps: false, underscored: true })
export class AuditLog extends Model {
  @PrimaryKey @Column(DataType.TEXT) id: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.UUID) actorId: string;
  @Column(DataType.TEXT) actorUsername: string;
  @Column(DataType.TEXT) action: string; // e.g. "policy.default", "org.routing", "org.budget", "user.token.reveal"
  @Column(DataType.TEXT) resource: string; // optional target (rule id, target user id, provider name…)
  @Column(DataType.JSONB) detail: any; // redacted change summary — NEVER secret values
  @Column(DataType.DATE) ts: Date;
  // Tamper-evident hash chain over the admin/config-change trail (#1) — same scheme as `approvals`
  // (per-org monotonic seq, prev_hash → row_hash HMAC linkage), so a privileged actor can't quietly
  // alter/delete a config-change record to cover their tracks. Anchored in audit_chain_heads. Null on
  // rows that failed to chain (recorded unchained rather than lost — a dropped-write alert fires).
  @Column(DataType.BIGINT) seq: number;
  @Column(DataType.TEXT) prevHash: string;
  @Column(DataType.TEXT) rowHash: string;
  @Column(DataType.TEXT) hashAlg: string;
}

// MCP gateway OAuth authorization codes (short-lived, one-time). Persisted so the OAuth flow
// survives a gateway restart and works across replicas. agent_token_enc = AES(agent token).
@Table({ tableName: "mcp_oauth_codes", timestamps: false, underscored: true })
export class McpOauthCode extends Model {
  @PrimaryKey @Column(DataType.TEXT) code: string;
  @Column(DataType.TEXT) agentTokenEnc: string;
  @Column(DataType.TEXT) challenge: string;
  @Column(DataType.TEXT) redirectUri: string;
  @Column(DataType.DATE) expiresAt: Date;
  @Column(DataType.DATE) createdAt: Date;
}

// Inbound contact-form messages from the public site. Stored here (no CRM) so the maintainers can read
// them from the DB / an internal view; the endpoint is public + unauthenticated + validated. (The table
// keeps its original `demo_requests` name — migrations are additive-only, so it is not renamed.)
@Table({ tableName: "demo_requests", timestamps: false, underscored: true })
export class DemoRequest extends Model {
  @PrimaryKey @Column(DataType.UUID) id: string;
  @Column(DataType.TEXT) name: string;
  @Column(DataType.TEXT) email: string;
  @Column(DataType.TEXT) company: string;
  @Column(DataType.TEXT) agents: string;   // rough band, e.g. "26–100"
  @Column(DataType.TEXT) message: string;
  @Column(DataType.TEXT) source: string;   // where it came from, e.g. "marketing-contact"
  @Column(DataType.DATE) createdAt: Date;
}

// Outbound event webhooks (Integrations). A tenant admin registers an HTTPS endpoint to receive
// governance events — blocked/flagged requests, PII detections. Payloads are HMAC-signed with
// secret_enc; delivery is SSRF-guarded and fire-and-forget (never blocks the gate hot path).
@Table({ tableName: "webhooks", timestamps: false, underscored: true })
export class Webhook extends Model {
  @PrimaryKey @Column(DataType.TEXT) id: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.TEXT) kind: string;           // generic | splunk_hec | datadog | syslog (turnkey SIEM connectors)
  @Column(DataType.JSONB) config: any;           // per-kind NON-secret settings (splunk sourcetype/index; datadog service/tags; syslog host/port/tls/appName)
  @Column(DataType.TEXT) url: string;            // HTTP collector URL (generic/splunk/datadog); display "tls://host:port" for syslog
  @Column(DataType.TEXT) secretEnc: string;      // AES-256-GCM of the HMAC signing secret (generic) OR the SIEM token/key (splunk HEC token, datadog API key)
  @Column(DataType.TEXT) authKeyEnc: string;     // AES-256-GCM of the customer's OUTBOUND auth key for a generic webhook (sent on config.authHeader/authScheme) — separate from the HMAC signing secret
  @Column(DataType.JSONB) events: any;           // subscribed types, e.g. ["request.blocked","pii.detected"]
  @Column(DataType.BOOLEAN) enabled: boolean;
  @Column(DataType.TEXT) description: string;
  @Column(DataType.TEXT) lastStatus: string;     // last delivery outcome (e.g. "200", "timeout", "blocked: …")
  @Column(DataType.DATE) lastDeliveryAt: Date;
  @Column(DataType.INTEGER) failureCount: number; // consecutive failures (reset on success)
  @Column(DataType.DATE) createdAt: Date;
}

// Prompt-injection / jailbreak detections (from the prompt & output hooks) and MCP threat findings
// (typosquat / definition-drift / suspicious-config, computed on inventory ingest). Metadata ONLY —
// `subject` holds a non-sensitive label (server/tool name), never the matched prompt/output content.
@Table({ tableName: "security_findings", timestamps: false, underscored: true })
export class SecurityFinding extends Model {
  @PrimaryKey @Column(DataType.TEXT) id: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.DATE) ts: Date;
  @Column(DataType.TEXT) kind: string; // "injection" | "mcp"
  @Column(DataType.TEXT) surface: string; // "prompt" | "output:<tool>" | "mcp:<server>"
  @Column(DataType.TEXT) ruleId: string; // e.g. "injection.instruction_override" | "mcp.typosquat"
  @Column(DataType.TEXT) category: string; // "injection" | "mcp"
  @Column(DataType.TEXT) severity: string; // low|medium|high|critical
  @Column(DataType.INTEGER) count: number;
  @Column(DataType.TEXT) userEmail: string;
  @Column(DataType.TEXT) subject: string; // non-sensitive label only (never raw matched content)
  @Column(DataType.JSONB) meta: any;
  @Column(DataType.TEXT) agent: string; // reporting agent (AGENT_IDS), attribution only; null for server-derived findings (MCP / integrity)
}

// Per-org head anchor for the approvals hash chain: the highest issued seq + its rowHash, updated
// monotonically inside logAuto's advisory-locked txn. verifyChain compares the chain's tail to this
// so DELETING the newest rows (tail truncation) is detectable — otherwise a valid prefix looks intact.
@Table({ tableName: "chain_heads", timestamps: false, underscored: true })
export class ChainHead extends Model {
  @PrimaryKey @Column(DataType.UUID) orgId: string;
  @Column(DataType.BIGINT) headSeq: number;
  @Column(DataType.TEXT) headHash: string;
  @Column(DataType.DATE) updatedAt: Date;
}

// Head anchor for the admin/config-change audit chain (#1) — separate table from the approvals chain's
// chain_heads so the two chains never contend, each with its own monotonic per-org head.
@Table({ tableName: "audit_chain_heads", timestamps: false, underscored: true })
export class AuditChainHead extends Model {
  @PrimaryKey @Column(DataType.UUID) orgId: string;
  @Column(DataType.BIGINT) headSeq: number;
  @Column(DataType.TEXT) headHash: string;
  @Column(DataType.DATE) updatedAt: Date;
}

// Content-addressed snapshot of the effective policy at decision time (#2). Keyed by (org_id, hash);
// a decision row's policy_hash points here, so the exact rules/risk/threat/kill-switch state that
// produced a verdict can be re-materialized and the decision deterministically replayed — even after
// the live policy has since been edited.
@Table({ tableName: "policy_snapshots", timestamps: false, underscored: true })
export class PolicySnapshot extends Model {
  @PrimaryKey @Column(DataType.UUID) orgId: string;
  @PrimaryKey @Column(DataType.TEXT) hash: string;
  @Column(DataType.JSONB) snapshot: any;
  @Column(DataType.DATE) createdAt: Date;
}

// Gate-coverage attestation (#3 — detect a stripped/bypassed hook). Each agent session the endpoint hook
// ENROLLS (a SessionStart beacon) is one row; gate decisions bump decisionCount + lastDecisionAt. A
// session that enrolled (or whose user is clearly active via the LLM gateway) yet produced no gate
// decisions is a coverage GAP — a silent bypass turned into a visible, auditable anomaly.
@Table({ tableName: "agent_sessions", timestamps: false, underscored: true })
export class AgentSession extends Model {
  @PrimaryKey @Column(DataType.TEXT) id: string; // `${orgId}:${userId}:${sessionId}`
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.UUID) userId: string;
  @Column(DataType.TEXT) sessionId: string;
  @Column(DataType.TEXT) source: string;      // claude-code | codex | …
  @Column(DataType.TEXT) cwd: string;
  @Column(DataType.TEXT) hookVersion: string; // the enrolled hook/plugin build (attestation of what's running)
  @Column(DataType.DATE) startedAt: Date;
  @Column(DataType.DATE) lastSeenAt: Date;
  @Column(DataType.DATE) lastDecisionAt: Date;
  @Column(DataType.BIGINT) decisionCount: number;
  @Column(DataType.DATE) endedAt: Date;
}

// First-party skill/plugin/subagent usage event (captured by the CAGIS PostToolUse hook, any plan).
@Table({ tableName: "asset_usage_events", timestamps: false, underscored: true })
export class AssetUsageEvent extends Model {
  @PrimaryKey @Column(DataType.TEXT) id: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.UUID) userId: string;
  @Column(DataType.TEXT) userEmail: string;
  @Column(DataType.TEXT) kind: string;      // skill | mcp | subagent
  @Column(DataType.TEXT) name: string;      // skill name | mcp server | subagent type
  @Column(DataType.TEXT) toolName: string;  // raw tool name for provenance
  @Column(DataType.TEXT) source: string;    // claude-code | codex
  @Column(DataType.TEXT) sessionId: string;
  @Column(DataType.TEXT) cwd: string;
  @Column(DataType.DATE) ts: Date;
}

// Tool-outcome telemetry — one row per FAILED governed tool call (PostToolUse hook). Metadata only: the
// tool name + a coarse outcome, never the error text. Feeds the Coach "repeated errors on X" nudge.
@Table({ tableName: "tool_outcomes", timestamps: false, underscored: true })
export class ToolOutcome extends Model {
  @PrimaryKey @Column(DataType.TEXT) id: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.UUID) userId: string;
  @Column(DataType.TEXT) toolName: string;  // raw tool name (Bash, WebFetch, mcp__github__…)
  @Column(DataType.TEXT) outcome: string;   // "error" (only failures are recorded, for now)
  @Column(DataType.TEXT) source: string;    // claude-code | codex
  @Column(DataType.TEXT) sessionId: string;
  @Column(DataType.TEXT) cwd: string;
  @Column(DataType.DATE) ts: Date;
}

// Quality-evaluation scores — DERIVED judgements about a subject (a session, an asset, a coding-agent
// output, a PR, or a PR comment), keyed back to the raw capture rows. Append-only time series so a
// subject's score is trendable; scores are produced by a pluggable evaluator (rule / LLM-judge / human).
// rationale is REDACTED before storage (reuse the DLP redaction) — never raw content.
@Table({ tableName: "quality_scores", timestamps: false, underscored: true })
export class QualityScore extends Model {
  @PrimaryKey @Column(DataType.TEXT) id: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.TEXT) subjectType: string; // session | asset | tool | agent_output | pr | pr_comment | org
  @Column(DataType.TEXT) subjectId: string;   // the subject key (session_id, `${kind}:${name}`, pr id, …)
  @Column(DataType.TEXT) sessionId: string;   // join key when the subject belongs to a session (nullable)
  @Column(DataType.TEXT) scoreType: string;   // score (0-100) | yes_no (0/1) | choice
  @Column(DataType.DECIMAL(6, 2)) value: number;   // numeric score / probability
  @Column(DataType.TEXT) valueText: string;   // chosen label for scoreType=choice (nullable)
  @Column(DataType.DECIMAL(5, 4)) confidence: number; // 0..1 calibrated confidence (nullable)
  @Column(DataType.TEXT) rubricId: string;    // which rubric produced it
  @Column(DataType.INTEGER) rubricVersion: number;
  @Column(DataType.TEXT) rationale: string;   // REDACTED short justification (nullable)
  @Column(DataType.TEXT) evaluator: string;   // e.g. "rule:reliability@v1" | "jev:1.13" | "human:<email>"
  @Column(DataType.JSONB) evidence: any;       // non-sensitive derivation inputs { sessions, errorSessions, … }
  @Column(DataType.DATE) ts: Date;
  @Column(DataType.DATE) expiresAt: Date;      // retention horizon (nullable)
}

export const ALL_MODELS = [Org, User, PolicyRule, Approval, Device, Asset, UsageEvent, Team, Seat, Connector, DlpPolicy, Detection, AuditBody, ComplianceEvent, CcAnalyticsDay, EngagementDay, UserActivityDay, AuditLog, McpOauthCode, DemoRequest, Webhook, SecurityFinding, ChainHead, AuditChainHead, PolicySnapshot, AgentSession, AssetUsageEvent, ToolOutcome, QualityScore, Package];

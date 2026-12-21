-- CAGIS schema migrations — idempotent (safe to re-run). Run BEFORE deploying new code,
-- since the API uses synchronize:false and the models expect these columns to exist.
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrate.sql

-- Base tables. Historically created by Sequelize on the first dev DB; defined here (idempotent)
-- so migrate.sql can provision a FRESH database from scratch — with synchronize:false the app will
-- NOT create them. orgs' jsonb/policy columns are added by the ALTERs below (kept there so this
-- block stays the stable core); the others carry their full column set.
CREATE TABLE IF NOT EXISTS orgs (
  id             uuid PRIMARY KEY,
  name           text,
  slug           text,
  default_effect text,
  on_timeout     text,
  created_at     timestamptz DEFAULT now()
);
CREATE TABLE IF NOT EXISTS users (
  id               uuid PRIMARY KEY,
  username         text,
  email            text,
  password_hash    text,
  role             text,
  org_id           uuid,
  slack_user_id    text,
  telegram_chat_id text,
  phone            text,
  teams_ref        jsonb,
  teams_link_code  text,
  api_token_hash   text,
  api_token_enc    text,
  capabilities     jsonb,
  created_at       timestamptz DEFAULT now()
);
CREATE TABLE IF NOT EXISTS policy_rules (
  id              uuid PRIMARY KEY,
  org_id          uuid,
  "position"      integer,
  description     text,
  tool_pattern    text,
  subject_pattern text,
  max_risk        text,
  effect          text,
  risk_effects    jsonb,
  enabled         boolean,
  created_at      timestamptz DEFAULT now()
);
CREATE TABLE IF NOT EXISTS channels (
  id         uuid PRIMARY KEY,
  org_id     uuid,
  type       text,
  config     jsonb,
  enabled    boolean,
  created_at timestamptz DEFAULT now()
);
CREATE TABLE IF NOT EXISTS approvals (
  id          text PRIMARY KEY,
  org_id      uuid,
  user_id     uuid,
  source      text,
  tool_name   text,
  summary     text,
  subject     text,
  risk        text,
  cwd         text,
  session_id  text,
  status      text,
  decided_by  text,
  reason      text,
  created_at  timestamptz,
  resolved_at timestamptz
);
CREATE INDEX IF NOT EXISTS users_org ON users(org_id);
CREATE INDEX IF NOT EXISTS policy_rules_org ON policy_rules(org_id, "position");
CREATE INDEX IF NOT EXISTS approvals_org_created ON approvals(org_id, created_at);

-- Policy + escalation ladder (on the org row)
ALTER TABLE orgs  ADD COLUMN IF NOT EXISTS risk_policy       jsonb;
ALTER TABLE orgs  ADD COLUMN IF NOT EXISTS escalation_chain  jsonb;

-- Per-user channel handles
ALTER TABLE users ADD COLUMN IF NOT EXISTS telegram_chat_id  text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone             text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS teams_ref         jsonb;
ALTER TABLE users ADD COLUMN IF NOT EXISTS teams_link_code   text;

-- ===== Governance control-plane (merged from AIControlPanel) — all org-scoped =====

-- Inventory: machines + the AI assets (agents/skills/MCP/hooks/automations) on them.
CREATE TABLE IF NOT EXISTS devices (
  id text PRIMARY KEY,
  org_id uuid NOT NULL,
  hostname text NOT NULL,
  os text, os_version text,
  user_id uuid, user_email text,
  last_seen_at timestamptz,
  created_at timestamptz DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS devices_org_host ON devices(org_id, hostname);

CREATE TABLE IF NOT EXISTS assets (
  id text PRIMARY KEY,
  org_id uuid NOT NULL,
  device_id text,
  type text NOT NULL,
  name text NOT NULL,
  owner_email text,
  source text,
  risk_level text,
  first_seen_at timestamptz,
  last_seen_at timestamptz,
  meta jsonb,
  created_at timestamptz DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS assets_uniq ON assets(org_id, device_id, type, name);

-- Usage / cost (OTLP telemetry + provider pollers).
CREATE TABLE IF NOT EXISTS usage_events (
  id text PRIMARY KEY,
  org_id uuid NOT NULL,
  ts timestamptz NOT NULL DEFAULT now(),
  provider text, source text, user_email text, model text,
  input_tokens integer DEFAULT 0, output_tokens integer DEFAULT 0,
  cache_read_tokens integer DEFAULT 0, cache_write_tokens integer DEFAULT 0,
  cost_usd numeric(12,6) DEFAULT 0,
  channel text, meta jsonb
);
CREATE INDEX IF NOT EXISTS usage_events_org_ts ON usage_events(org_id, ts);
-- Gateway idempotency: dedupe spooled re-sends of the same proxied call. Partial (only gateway rows
-- set dedupe_key; OTLP/admin rows stay NULL and are unconstrained).
ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS dedupe_key text;
CREATE UNIQUE INDEX IF NOT EXISTS usage_events_org_dedupe ON usage_events(org_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
-- P1 analytics: durable per-user identity + team dimension for per-user/per-team cost rollups.
-- user_email stays (analytics tables key on it), but user_id is the stable join key to users.
ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS user_id uuid;
ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS team_id uuid;
-- Cost saved on this call by cost-optimization routing (baseline model cost − actual), computed by the gateway.
ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS saved_usd numeric(12,6);
CREATE INDEX IF NOT EXISTS usage_events_org_user_ts ON usage_events(org_id, user_id, ts);
-- Team / cost-center dimension (a common analytics ask; the users table had only org + email).
CREATE TABLE IF NOT EXISTS teams (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  name text NOT NULL,
  slug text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS teams_org_slug ON teams(org_id, slug) WHERE slug IS NOT NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS team_id uuid;
-- P3b/P4: a team may have a lead who gets team-scoped (manager) analytics access.
ALTER TABLE teams ADD COLUMN IF NOT EXISTS lead_user_id uuid;

CREATE TABLE IF NOT EXISTS seats (
  id text PRIMARY KEY, org_id uuid NOT NULL,
  provider text, user_email text, plan text, status text,
  last_active_at timestamptz, monthly_cost_usd numeric(10,2),
  created_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS connectors (
  id text PRIMARY KEY, org_id uuid NOT NULL,
  type text, name text, config_encrypted text,
  status text DEFAULT 'active', last_sync_at timestamptz, last_error text,
  created_at timestamptz DEFAULT now()
);

-- DLP: policies (detector → action) + detection log (metadata only).
CREATE TABLE IF NOT EXISTS dlp_policies (
  id text PRIMARY KEY, org_id uuid NOT NULL,
  name text, description text, enabled boolean DEFAULT true,
  priority integer DEFAULT 100, channels jsonb, rules jsonb,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS detections (
  id text PRIMARY KEY, org_id uuid NOT NULL,
  ts timestamptz NOT NULL DEFAULT now(),
  source text, channel text, detector text, action text,
  count integer DEFAULT 1, user_email text, meta jsonb
);
CREATE INDEX IF NOT EXISTS detections_org_ts ON detections(org_id, ts);
-- #3 — a short, already-redacted snippet of the content that triggered the detection (secrets tokenized,
-- PII masked) so an operator can confirm on row-click the system caught a real value. NEVER raw; null on
-- the metadata-only hook path (the matched value never reaches the server there).
ALTER TABLE detections ADD COLUMN IF NOT EXISTS sample text;
-- The reporting agent (claude-code | codex | cursor | … | other — the API's AGENT_IDS), attribution only.
-- Separate from `source`/`channel`, which on this table mean the SURFACE (prompt / output / tool name).
-- Null where no agent reported the detection (OTLP / transcript surfaces, legacy rows).
ALTER TABLE detections ADD COLUMN IF NOT EXISTS agent text;

-- Tenant PACKAGES — named tiers (super-admin managed) that set a baseline for BOTH functionality
-- (capabilities) and UI (menu_config). One row may be is_default=true → it applies to any tenant with no
-- explicit package. Per-tenant orgs.capabilities / orgs.menu_config override this baseline.
CREATE TABLE IF NOT EXISTS packages (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  capabilities jsonb,
  menu_config jsonb,
  is_default boolean DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- At most one default package (a partial unique index — only is_default=true rows are constrained).
CREATE UNIQUE INDEX IF NOT EXISTS packages_one_default ON packages(is_default) WHERE is_default;
-- The tenant's assigned package (null → the default package applies).
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS package_id uuid;

-- Per-detector DLP action overrides (UI-configurable).
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS dlp_policy jsonb;
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS threat_policy jsonb;

-- Per-user capability toggles (UI-configurable; absent = enabled).
ALTER TABLE users ADD COLUMN IF NOT EXISTS capabilities jsonb;

-- AES-encrypted copy of the agent token so its value can be revealed in the UI (opt-in; the
-- hash in api_token_hash remains the source of truth for auth). Null until the next rotate.
ALTER TABLE users ADD COLUMN IF NOT EXISTS api_token_enc text;

-- LLM gateway routing policy (opt-in model routing/fallback). { enabled, primary, fallback[],
-- providers{ name:{type,baseUrl,keyEnc} } } — provider keys AES-encrypted at rest.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS routing_policy jsonb;

-- LLM spend budgets (enforced by the gateway off usage_events). { enabled, monthlyUsdLimit,
-- perUserMonthlyUsdLimit, onExceed:"block"|"warn" }. Calendar-month window.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS budget_policy jsonb;

-- Enforcement mode: "ladder" (default; ask → CAGIS dialog/escalation) or "guardrails" (ask → the
-- AI tool's own native prompt; no dialog/channels). Policy deny/allow enforced the same either way.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS approval_mode text;

-- Org-level capability toggles (effective = org AND user; absent = enabled).
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS capabilities jsonb;

-- Admin-defined custom DLP detectors (per org).
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS custom_detectors jsonb;
-- Email DLP allowlist (per org): { domains: [], addresses: [] } — internal/own emails not flagged as PII.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS dlp_allowlist jsonb;
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS custom_threats jsonb;
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS sso_config jsonb;
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS saml_config jsonb; -- SAML 2.0 SP: IdP entityID/SSO URL/signing cert + allowed domains
-- Binds an SSO/SAML account to the IdP subject (OIDC sub, or "saml:<NameID>") seen at first login
-- (email-reassignment takeover guard). Shared column across both SSO methods.
ALTER TABLE users ADD COLUMN IF NOT EXISTS sso_sub text;

-- Outbound event webhooks (Integrations): per-org HTTPS endpoints for blocked/flagged requests + PII detections.
CREATE TABLE IF NOT EXISTS webhooks (
  id               text PRIMARY KEY,
  org_id           uuid NOT NULL,
  url              text NOT NULL,
  secret_enc       text,
  events           jsonb,
  enabled          boolean DEFAULT true,
  description      text,
  last_status      text,
  last_delivery_at timestamptz,
  failure_count    integer DEFAULT 0,
  created_at       timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS webhooks_org ON webhooks(org_id);

-- Per-rule, per-risk effect (low/medium/high → allow|ask|deny).
ALTER TABLE policy_rules ADD COLUMN IF NOT EXISTS risk_effects jsonb;

-- Tenant plan tier ("team" | "enterprise"; absent → team) — gates Enterprise-only connectors.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS plan text;

-- Org-managed Claude Code permission rules synced to employees: { allow|deny|ask: string[] }.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS permission_policy jsonb;

-- Forensic content-review tier: org policy + retained (redacted, encrypted) flagged LLM bodies.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS forensics_policy jsonb;
-- Jev/TypeSafe quality-judge (Phase 1b): org enable + endpoint + AES-encrypted key + sampling + retention.
-- OFF by default; scores REDACTED transcripts only. Contracted directly with TypeSafe under a DPA.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS quality_policy jsonb;
-- GitHub/CodeRabbit PR-review scoring (Phase 2): org enable + base URL + AES-encrypted token + repos +
-- lookback. OFF by default. Poll-based (the tenant's own token, read-only); persists counts/metadata to
-- quality_scores, NEVER PR or comment body text.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS github_policy jsonb;
CREATE TABLE IF NOT EXISTS audit_bodies (
  id             text PRIMARY KEY,
  org_id         uuid NOT NULL,
  user_email     text,
  ts             timestamptz NOT NULL DEFAULT now(),
  surface        text,
  form           text,
  body_encrypted text,
  detections     jsonb,
  session_id     text,
  created_at     timestamptz DEFAULT now(),
  expires_at     timestamptz
);
CREATE INDEX IF NOT EXISTS audit_bodies_org_ts ON audit_bodies(org_id, ts);
CREATE INDEX IF NOT EXISTS audit_bodies_expires ON audit_bodies(expires_at);
-- Transcript-forensic path (desktop-app capture): ext_id = sessionId:messageUuid, so a Stop hook re-sending
-- the same turn dedups (partial unique — OTEL rows leave ext_id NULL and are unaffected).
ALTER TABLE audit_bodies ADD COLUMN IF NOT EXISTS ext_id text;
CREATE UNIQUE INDEX IF NOT EXISTS audit_bodies_org_ext ON audit_bodies(org_id, ext_id) WHERE ext_id IS NOT NULL;
-- Group a whole conversation by session (Forensic Review "Sessions" view): list sessions + read one thread.
CREATE INDEX IF NOT EXISTS audit_bodies_org_session ON audit_bodies(org_id, session_id) WHERE session_id IS NOT NULL;

-- Admin-action audit trail: config changes (policy/routing/budget/capabilities/plan/permissions/
-- token reveals/DLP/enforcement mode). detail = redacted metadata, never secret values.
CREATE TABLE IF NOT EXISTS audit_logs (
  id             text PRIMARY KEY,
  org_id         uuid NOT NULL,
  actor_id       uuid,
  actor_username text,
  action         text NOT NULL,
  resource       text,
  detail         jsonb,
  ts             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_logs_org_ts ON audit_logs(org_id, ts);

-- MCP gateway OAuth authorization codes (short-lived, one-time). Persisted so the OAuth flow
-- survives a gateway restart + works multi-replica. agent_token_enc = AES(agent token) at rest.
CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
  code            text PRIMARY KEY,
  agent_token_enc text NOT NULL,
  challenge       text,
  redirect_uri    text,
  expires_at      timestamptz NOT NULL,
  created_at      timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mcp_oauth_codes_expires ON mcp_oauth_codes(expires_at);

-- Hosted-surface activity (claude.ai/Chat) ingested from a provider's Compliance API (metadata only).
CREATE TABLE IF NOT EXISTS compliance_events (
  id            text PRIMARY KEY,
  org_id        uuid NOT NULL,
  external_id   text,
  provider      text,
  ts            timestamptz,
  actor_email   text,
  actor_user_id text,
  action        text,
  resource_type text,
  raw           jsonb,
  created_at    timestamptz DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS compliance_events_ext ON compliance_events(org_id, external_id);
CREATE INDEX IF NOT EXISTS compliance_events_org_ts ON compliance_events(org_id, ts);

-- Claude Code Analytics: daily per-user productivity metrics (Admin API usage_report/claude_code).
CREATE TABLE IF NOT EXISTS cc_analytics_days (
  id                    text PRIMARY KEY,
  org_id                uuid NOT NULL,
  provider              text,
  date                  timestamptz,
  actor_email           text,
  customer_type         text,
  terminal_type         text,
  num_sessions          integer DEFAULT 0,
  lines_added           integer DEFAULT 0,
  lines_removed         integer DEFAULT 0,
  commits               integer DEFAULT 0,
  pull_requests         integer DEFAULT 0,
  tool_accepted         integer DEFAULT 0,
  tool_rejected         integer DEFAULT 0,
  input_tokens          integer DEFAULT 0,
  output_tokens         integer DEFAULT 0,
  cache_read_tokens     integer DEFAULT 0,
  cache_creation_tokens integer DEFAULT 0,
  cost_usd              numeric(12,6) DEFAULT 0,
  tool_actions          jsonb,
  models                jsonb,
  created_at            timestamptz DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS cc_analytics_uniq ON cc_analytics_days(org_id, provider, date, actor_email);
CREATE INDEX IF NOT EXISTS cc_analytics_org_date ON cc_analytics_days(org_id, date);

-- Enterprise Analytics: org-wide daily engagement/adoption (Claude Enterprise Analytics /summaries).
CREATE TABLE IF NOT EXISTS engagement_days (
  id                     text PRIMARY KEY,
  org_id                 uuid NOT NULL,
  provider               text,
  date                   timestamptz,
  assigned_seats         integer DEFAULT 0,
  dau                    integer DEFAULT 0,
  wau                    integer DEFAULT 0,
  mau                    integer DEFAULT 0,
  daily_adoption_rate    numeric(6,2) DEFAULT 0,
  weekly_adoption_rate   numeric(6,2) DEFAULT 0,
  monthly_adoption_rate  numeric(6,2) DEFAULT 0,
  cowork_dau             integer DEFAULT 0,
  cowork_wau             integer DEFAULT 0,
  cowork_mau             integer DEFAULT 0,
  pending_invites        integer DEFAULT 0,
  created_at             timestamptz DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS engagement_days_uniq ON engagement_days(org_id, provider, date);
CREATE INDEX IF NOT EXISTS engagement_days_org_date ON engagement_days(org_id, date);

-- Enterprise Analytics per-user daily activity (/analytics/users). Enabled employees only.
CREATE TABLE IF NOT EXISTS user_activity_days (
  id                  text PRIMARY KEY,
  org_id              uuid NOT NULL,
  provider            text,
  date                timestamptz,
  actor_email         text,
  actor_user_id       text,
  chat_messages       integer DEFAULT 0,
  chat_conversations  integer DEFAULT 0,
  chat_projects       integer DEFAULT 0,
  skills_used         integer DEFAULT 0,
  connectors_used     integer DEFAULT 0,
  cc_sessions         integer DEFAULT 0,
  cc_commits          integer DEFAULT 0,
  cc_pull_requests    integer DEFAULT 0,
  cc_lines_added      integer DEFAULT 0,
  cc_lines_removed    integer DEFAULT 0,
  cowork_actions      integer DEFAULT 0,
  web_searches        integer DEFAULT 0,
  cost_usd            numeric(12,6) DEFAULT 0,
  meta                jsonb,
  created_at          timestamptz DEFAULT now()
);
ALTER TABLE user_activity_days ADD COLUMN IF NOT EXISTS cost_usd numeric(12,6) DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS user_activity_uniq ON user_activity_days(org_id, provider, date, actor_email);
CREATE INDEX IF NOT EXISTS user_activity_org_date ON user_activity_days(org_id, date);

-- ===== Scope refocus (Security · Governance · Cost) — drop the removed remote-approval /=====
-- notification-channel infrastructure. Idempotent (IF EXISTS), safe to re-run. Runs AFTER the
-- CREATE/ALTER blocks above so it also cleans a from-scratch DB provisioned by this file.
-- Slack/Teams/Twilio/Telegram delivery, the desktop-dialog escalation ladder, and ask_human were
-- removed from the endpoint plugin and the server API; these columns/tables are now unused.
-- NOTE: the `approvals` table is KEPT — it's the governance-decision audit log.
DROP TABLE IF EXISTS channels;
ALTER TABLE users DROP COLUMN IF EXISTS slack_user_id, DROP COLUMN IF EXISTS telegram_chat_id, DROP COLUMN IF EXISTS teams_ref, DROP COLUMN IF EXISTS teams_link_code, DROP COLUMN IF EXISTS phone;
ALTER TABLE orgs DROP COLUMN IF EXISTS approval_mode, DROP COLUMN IF EXISTS escalation_chain, DROP COLUMN IF EXISTS on_timeout;

-- Public contact-form messages from the site (no CRM — maintainers read these from the DB). The table keeps
-- its original name: migrations here are additive-only.
CREATE TABLE IF NOT EXISTS demo_requests (
  id         UUID PRIMARY KEY,
  name       TEXT,
  email      TEXT,
  company    TEXT,
  agents     TEXT,
  message    TEXT,
  source     TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- Prompt-injection / jailbreak detections (prompt + output hooks) and MCP threat findings
-- (typosquat / definition-drift / suspicious-config). Metadata only — `subject` is a non-sensitive
-- label (server/tool name), never the matched prompt/output content.
CREATE TABLE IF NOT EXISTS security_findings (
  id         TEXT PRIMARY KEY,
  org_id     UUID NOT NULL,
  ts         TIMESTAMPTZ DEFAULT now(),
  kind       TEXT NOT NULL,          -- injection | mcp
  surface    TEXT,                   -- prompt | output:<tool> | mcp:<server>
  rule_id    TEXT,                   -- injection.instruction_override | mcp.typosquat | …
  category   TEXT,                   -- injection | mcp
  severity   TEXT,                   -- low | medium | high | critical
  count      INTEGER DEFAULT 1,
  user_email TEXT,
  subject    TEXT,                   -- non-sensitive label only
  meta       JSONB
);
CREATE INDEX IF NOT EXISTS security_findings_org_ts ON security_findings(org_id, ts DESC);
CREATE INDEX IF NOT EXISTS security_findings_org_kind ON security_findings(org_id, kind);
-- The reporting agent (the API's AGENT_IDS), attribution only; `surface` stays the surface. Null for
-- findings the server derives itself (MCP threats / content integrity from inventory ingest).
ALTER TABLE security_findings ADD COLUMN IF NOT EXISTS agent text;

-- Emergency stop (kill switch): { armed, reason, by, at }. When armed, the gate denies ALL actions
-- for the org and the permission sync locks new sessions.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS kill_switch jsonb;

-- Per-tenant dashboard menu visibility, set by a SUPER ADMIN: { [menuKey]: false } for hidden items
-- (absent/true = visible). Rendered by the web layout for every user in the tenant; never gates a
-- super_admin (so they can't lock themselves out of Tenants).
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS menu_config jsonb;

-- Tamper-evident hash chain over the governance-decision log (approvals). Per-org monotonic seq +
-- prev_hash/row_hash linkage so a mutated/deleted/reordered row is detectable by a verify pass.
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS seq bigint;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS prev_hash text;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS row_hash text;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS hash_alg text; -- "hmac-sha256" (keyed) | null → legacy sha256
CREATE INDEX IF NOT EXISTS approvals_org_seq ON approvals(org_id, seq);

-- Per-org head anchor for the approvals hash chain (highest issued seq + its rowHash), so a verify
-- pass can detect TAIL TRUNCATION (deleting the newest rows leaves a valid-looking prefix otherwise).
CREATE TABLE IF NOT EXISTS chain_heads (
  org_id     uuid PRIMARY KEY,
  head_seq   bigint NOT NULL,
  head_hash  text NOT NULL,
  updated_at timestamptz DEFAULT now()
);

-- Turnkey SIEM connectors on the webhook infra: kind + per-kind non-secret config. Existing rows are
-- 'generic' (the default HMAC-signed JSON webhook). secret_enc holds the HMAC secret (generic) OR the
-- SIEM token/key (Splunk HEC token, Datadog API key).
ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'generic';
ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS config jsonb;
-- Customer OUTBOUND auth key for a generic webhook (sent on config.authHeader/authScheme so CAGIS can
-- authenticate to their endpoint), AES-encrypted and kept SEPARATE from the HMAC signing secret.
ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS auth_key_enc text;

-- ── Evidence-plane hardening (#1 admin-audit chain · #2 deterministic replay) ────────────────────
-- #1: extend the tamper-evident hash chain to the ADMIN/config-change trail (audit_logs). The
-- highest-value records — kill-switch arm/disarm, capability toggles, policy edits, token reveals —
-- were previously plain, freely UPDATE/DELETE-able rows. Same scheme as `approvals`.
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS seq bigint;
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS prev_hash text;
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS row_hash text;
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS hash_alg text; -- "hmac-sha256" (keyed) | null → unchained fallback
CREATE INDEX IF NOT EXISTS audit_logs_org_seq ON audit_logs(org_id, seq);
CREATE TABLE IF NOT EXISTS audit_chain_heads (
  org_id     uuid PRIMARY KEY,
  head_seq   bigint NOT NULL,
  head_hash  text NOT NULL,
  updated_at timestamptz DEFAULT now()
);

-- #2: bind each governance decision to the rule that fired + a content hash of the effective policy
-- snapshot in force at decision time, and store snapshots content-addressed so a past decision can be
-- deterministically re-derived after the live policy has changed. content_ver=2 pulls matched_rule_id
-- + policy_hash into the row hash (legacy rows stay content_ver null / v1 formula).
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS matched_rule_id text;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS policy_hash text;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS content_ver integer;
CREATE TABLE IF NOT EXISTS policy_snapshots (
  org_id     uuid NOT NULL,
  hash       text NOT NULL,
  snapshot   jsonb NOT NULL,
  created_at timestamptz DEFAULT now(),
  PRIMARY KEY (org_id, hash)
);

-- ── Gate-coverage attestation (#3 — detect a stripped/bypassed hook) ─────────────────────────────
-- Each agent session the endpoint hook enrolls (SessionStart beacon); gate decisions bump the counter.
-- An enrolled (or clearly-active) session with zero gate decisions is a coverage GAP.
CREATE TABLE IF NOT EXISTS agent_sessions (
  id               text PRIMARY KEY,          -- orgId:userId:sessionId
  org_id           uuid NOT NULL,
  user_id          uuid,
  session_id       text NOT NULL,
  source           text,
  cwd              text,
  hook_version     text,
  started_at       timestamptz,
  last_seen_at     timestamptz,
  last_decision_at timestamptz,
  decision_count   bigint NOT NULL DEFAULT 0,
  ended_at         timestamptz
);
CREATE INDEX IF NOT EXISTS agent_sessions_org_seen ON agent_sessions(org_id, last_seen_at);

-- #15 — correlate each governance decision to its session (already sent by the hook; was dropped).
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS session_id text;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS cwd text;

-- First-party per-user × per-skill/plugin/subagent USAGE events. Captured by the CAGIS PostToolUse hook
-- (cagis-usage.mjs) on ANY plan — no dependency on the claude.ai Enterprise Analytics connector, and it
-- covers Claude Code (and Codex) directly. Names are metadata only (never tool args/content). One row
-- per invocation; the dashboard rolls them up per user and org and joins them to the `assets` inventory
-- (installed-but-unused / used-but-not-inventoried).
CREATE TABLE IF NOT EXISTS asset_usage_events (
  id          text PRIMARY KEY,
  org_id      uuid NOT NULL,
  user_id     uuid,
  user_email  text,
  kind        text,                     -- skill | mcp | subagent
  name        text,                     -- skill name | mcp server | subagent type (metadata only)
  tool_name   text,                     -- raw tool name (e.g. mcp__github__create_pr) for provenance
  source      text,                     -- claude-code | codex
  session_id  text,
  cwd         text,
  ts          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS asset_usage_org_ts   ON asset_usage_events(org_id, ts);
CREATE INDEX IF NOT EXISTS asset_usage_org_name ON asset_usage_events(org_id, kind, name);

-- Tool-outcome telemetry — failed governed tool calls (metadata only; feeds the Coach failure nudge).
CREATE TABLE IF NOT EXISTS tool_outcomes (
  id          text PRIMARY KEY,
  org_id      uuid NOT NULL,
  user_id     uuid,
  tool_name   text,
  outcome     text,                     -- error (failures only, for now)
  source      text,                     -- claude-code | codex
  session_id  text,
  cwd         text,
  ts          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tool_outcomes_org_ts      ON tool_outcomes(org_id, ts);
CREATE INDEX IF NOT EXISTS tool_outcomes_org_user_ts ON tool_outcomes(org_id, user_id, ts);

-- Quality-evaluation scores — DERIVED judgements about a subject (session/asset/agent_output/pr/pr_comment/org),
-- keyed back to the raw rows. Append-only time series; produced by a pluggable evaluator (rule/LLM-judge/human).
-- rationale is REDACTED before storage — never raw content.
CREATE TABLE IF NOT EXISTS quality_scores (
  id             text PRIMARY KEY,
  org_id         uuid NOT NULL,
  subject_type   text NOT NULL,          -- session | asset | tool | agent_output | pr | pr_comment | org
  subject_id     text NOT NULL,          -- session_id | `${kind}:${name}` | pr id …
  session_id     text,                   -- join key when the subject belongs to a session
  score_type     text NOT NULL,          -- score (0-100) | yes_no (0/1) | choice
  value          numeric(6,2),           -- numeric score / probability
  value_text     text,                   -- chosen label for score_type=choice
  confidence     numeric(5,4),           -- 0..1 calibrated confidence
  rubric_id      text,
  rubric_version integer,
  rationale      text,                   -- REDACTED short justification
  evaluator      text,                   -- rule:reliability@v1 | jev:1.13 | human:<email>
  evidence       jsonb,                  -- non-sensitive derivation inputs
  ts             timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz
);
CREATE INDEX IF NOT EXISTS quality_scores_org_ts      ON quality_scores(org_id, ts);
CREATE INDEX IF NOT EXISTS quality_scores_org_subject ON quality_scores(org_id, subject_type, subject_id, ts);
CREATE INDEX IF NOT EXISTS quality_scores_org_session ON quality_scores(org_id, session_id) WHERE session_id IS NOT NULL;

-- Per-team + per-user LLM routing/budget overrides (hierarchy: user > team > org, most-specific level
-- wins WHOLESALE). Same JSONB shape as the org columns; null = inherit from the level above. Provider
-- keys inside routing_policy are AES-encrypted at rest, exactly like orgs.routing_policy.
ALTER TABLE teams ADD COLUMN IF NOT EXISTS routing_policy jsonb;
ALTER TABLE teams ADD COLUMN IF NOT EXISTS budget_policy  jsonb;
ALTER TABLE users ADD COLUMN IF NOT EXISTS routing_policy jsonb;
ALTER TABLE users ADD COLUMN IF NOT EXISTS budget_policy  jsonb;

-- Inventory reconciliation (#refresh): mark an asset removed/disabled when a COMPLETE session snapshot no
-- longer lists it, instead of leaving it forever with a stale last_seen_at. Soft (nullable) so history +
-- risk elevation survive and it un-removes on re-sighting.
ALTER TABLE assets ADD COLUMN IF NOT EXISTS removed_at timestamptz;
-- Reporting user per asset (one OS HOME = one user), so staleness removal scopes to the reporting
-- user on a shared host and never sweeps a co-tenant's still-installed assets.
ALTER TABLE assets ADD COLUMN IF NOT EXISTS user_id uuid;

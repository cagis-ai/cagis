-- Phase 1 schema: multi-tenant. Re-runnable (IF NOT EXISTS + ALTER ... IF NOT EXISTS).

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS orgs (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name           TEXT NOT NULL,
  slug           TEXT UNIQUE NOT NULL,
  default_effect TEXT NOT NULL DEFAULT 'ask',
  on_timeout     TEXT NOT NULL DEFAULT 'deny',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  username       TEXT UNIQUE NOT NULL,
  email          TEXT,
  password_hash  TEXT NOT NULL,
  role           TEXT NOT NULL DEFAULT 'member',   -- super_admin | tenant_admin | member
  org_id         UUID REFERENCES orgs(id) ON DELETE CASCADE,
  slack_user_id  TEXT,
  api_token_hash TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'member';
ALTER TABLE users ADD COLUMN IF NOT EXISTS org_id UUID REFERENCES orgs(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS users_org_idx ON users (org_id);
CREATE INDEX IF NOT EXISTS users_api_token_hash_idx ON users (api_token_hash);

CREATE TABLE IF NOT EXISTS policy_rules (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          UUID REFERENCES orgs(id) ON DELETE CASCADE,
  position        INTEGER NOT NULL DEFAULT 0,
  description     TEXT,
  tool_pattern    TEXT,
  subject_pattern TEXT,
  max_risk        TEXT,
  effect          TEXT NOT NULL,
  enabled         BOOLEAN NOT NULL DEFAULT TRUE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE policy_rules ADD COLUMN IF NOT EXISTS org_id UUID REFERENCES orgs(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS policy_rules_org_pos_idx ON policy_rules (org_id, position);

CREATE TABLE IF NOT EXISTS approvals (
  id           TEXT PRIMARY KEY,
  org_id       UUID REFERENCES orgs(id) ON DELETE SET NULL,
  user_id      UUID REFERENCES users(id) ON DELETE SET NULL,
  source       TEXT NOT NULL,
  tool_name    TEXT NOT NULL,
  summary      TEXT,
  subject      TEXT,
  risk         TEXT,
  cwd          TEXT,
  session_id   TEXT,
  status       TEXT NOT NULL DEFAULT 'pending',
  decided_by   TEXT,
  reason       TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at  TIMESTAMPTZ
);
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS org_id UUID REFERENCES orgs(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS approvals_org_created_idx ON approvals (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS approvals_user_created_idx ON approvals (user_id, created_at DESC);

-- Per-tenant delivery channels (Slack today; Teams/Telegram later). config holds
-- the channel's credentials, e.g. Slack { bot_token, app_token }.
CREATE TABLE IF NOT EXISTS channels (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     UUID REFERENCES orgs(id) ON DELETE CASCADE,
  type       TEXT NOT NULL DEFAULT 'slack',   -- slack | teams | telegram
  config     JSONB NOT NULL DEFAULT '{}',
  enabled    BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS channels_org_idx ON channels (org_id);

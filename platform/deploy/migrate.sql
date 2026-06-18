-- Reins schema migrations — idempotent (safe to re-run). Run BEFORE deploying new code,
-- since the API uses synchronize:false and the models expect these columns to exist.
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrate.sql

-- Policy + escalation ladder (on the org row)
ALTER TABLE orgs  ADD COLUMN IF NOT EXISTS risk_policy       jsonb;
ALTER TABLE orgs  ADD COLUMN IF NOT EXISTS escalation_chain  jsonb;

-- Per-user channel handles
ALTER TABLE users ADD COLUMN IF NOT EXISTS telegram_chat_id  text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone             text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS teams_ref         jsonb;
ALTER TABLE users ADD COLUMN IF NOT EXISTS teams_link_code   text;

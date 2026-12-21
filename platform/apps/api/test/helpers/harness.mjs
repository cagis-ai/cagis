// Integration-test harness: boots the REAL Nest app (exact prod wiring via createApp) against a test
// Postgres, mints session JWTs with the app's own JwtService, and seeds via the app's Sequelize
// connection. Dependency-free (no @nestjs/testing / supertest) — uses fetch against a random port.
//
//   TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis node --test test/integration/*.int.test.mjs
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { randomUUID, randomBytes } from "node:crypto";

const require = createRequire(import.meta.url);
const API_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", ".."); // platform/apps/api
// Resolve Nest packages by NAME (not a hardcoded platform/node_modules path) — npm may hoist them to the
// workspace root or nest them under apps/api; normal resolution from this file handles both.
const { JwtService } = require("@nestjs/jwt");
const { getConnectionToken } = require("@nestjs/sequelize");
const { Client } = require("pg");

// Schema bootstrap is serialised across test processes. `node --test` runs every *.int.test.mjs file in its
// own process, and each boot runs Sequelize sync() (CREATE TABLE IF NOT EXISTS …). On an EMPTY database,
// concurrent syncs race inside Postgres: two sessions both find a table missing, and the loser fails with
// `duplicate key value violates unique constraint "pg_type_typname_nsp_index"`. A session-level advisory
// lock makes one process create the schema while the others wait, then sync as no-ops. Only the boot is
// serialised: module loading and the tests themselves still run in parallel. Advisory locks are scoped to
// one database, so suites pointed at different databases don't wait on each other.
const SCHEMA_LOCK_KEY = "cagis:int-harness:schema-bootstrap"; // hashed to the lock's bigint id by hashtext()
const SCHEMA_LOCK_TIMEOUT = "120s"; // a boot holds it for about a second; past this, a holder is stuck

async function withSchemaLock(databaseUrl, fn) {
  const lock = new Client({ connectionString: databaseUrl });
  await lock.connect();
  try {
    await lock.query(`SET lock_timeout = '${SCHEMA_LOCK_TIMEOUT}'`);
    try {
      await lock.query("SELECT pg_advisory_lock(hashtext($1))", [SCHEMA_LOCK_KEY]);
    } catch (e) {
      throw new Error(`test harness: waited ${SCHEMA_LOCK_TIMEOUT} for the schema-bootstrap advisory lock (${e.message}); another test process is stuck mid-boot: stop stray \`node --test\` runs and retry`);
    }
    return await fn();
  } finally {
    // Closing the session releases the advisory lock, including when fn() threw.
    await lock.end().catch(() => {}); // best-effort: the connection may already be gone, which also releases it
  }
}

// Boot the app once per test file, on a random loopback port, against the test DB (schema synced from
// the models via DB_SYNC=1). Returns { app, url, jwt, seq, close }.
export async function startTestApp() {
  process.env.NODE_ENV = "test";                 // permits the weak test secret + skips prod-only gates
  process.env.LOG_LEVEL = process.env.LOG_LEVEL || "error,warn"; // quiet Nest route-mapping noise; keep warnings
  process.env.SESSION_SECRET = process.env.SESSION_SECRET || "test-session-secret-0123456789abcdef";
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "postgres://cagis:cagis@127.0.0.1:55432/cagis";
  process.env.DB_SYNC = "1";
  const { createApp } = require(join(API_DIR, "dist", "main.js"));
  const app = await withSchemaLock(process.env.DATABASE_URL, async () => {
    const app = await createApp(); // DB_SYNC=1 → sequelize.sync() inside createApp
    const seq = app.get(getConnectionToken());
    // DB_SYNC's sync() reliably creates missing TABLES but can miss a newly-added COLUMN on an existing one
    // (a known quirk — prod uses the additive migrate.sql, not sync). Ensure the columns the suite depends on,
    // idempotently, so every int test sees the current schema regardless of a leftover table from an old run.
    await seq.query("ALTER TABLE orgs ADD COLUMN IF NOT EXISTS package_id uuid").catch(() => {});
    // Transcript-forensic dedup: ext_id + its partial unique index (sync creates the column from the model but
    // not the partial index, which the dedup — ON CONFLICT DO NOTHING — needs to actually fire).
    await seq.query("ALTER TABLE audit_bodies ADD COLUMN IF NOT EXISTS ext_id text").catch(() => {});
    await seq.query("CREATE UNIQUE INDEX IF NOT EXISTS audit_bodies_org_ext ON audit_bodies(org_id, ext_id) WHERE ext_id IS NOT NULL").catch(() => {});
    await seq.query("CREATE INDEX IF NOT EXISTS audit_bodies_org_session ON audit_bodies(org_id, session_id) WHERE session_id IS NOT NULL").catch(() => {});
    // Reporting-agent attribution (common/agent-source): the Detection / SecurityFinding models write `agent`
    // on every insert, so a leftover table without it would fail every DLP / injection record.
    await seq.query("ALTER TABLE detections ADD COLUMN IF NOT EXISTS agent text").catch(() => {});
    await seq.query("ALTER TABLE security_findings ADD COLUMN IF NOT EXISTS agent text").catch(() => {});
    return app;
  });
  await app.listen(0, "127.0.0.1");
  const url = await app.getUrl();
  const jwt = app.get(JwtService, { strict: false });
  const seq = app.get(getConnectionToken());
  return { app, url, jwt, seq, close: () => app.close() };
}

// Mint a valid SESSION JWT (what JwtGuard accepts): UUID sub, role, orgId — no `k` claim.
export function token(ctx, { userId, orgId, role = "tenant_admin", username = "admin" }) {
  return ctx.jwt.sign({ sub: userId, username, role, orgId });
}

// Seed an org + a tenant-admin user; returns ids + a ready-to-use admin JWT.
export async function seedOrgAdmin(ctx, { plan = "enterprise" } = {}) {
  const orgId = randomUUID();
  const adminId = randomUUID();
  await ctx.seq.query("INSERT INTO orgs (id,name,slug,default_effect,plan,created_at) VALUES (:id,:n,:s,'ask',:p,now())",
    { replacements: { id: orgId, n: "IntTest", s: "int-" + randomBytes(4).toString("hex"), p: plan } });
  // Admin has NO agent token — it's an operator account, not a provisioned agent seat, so it must not
  // show up in seat/engagement rollups. The session JWT is minted directly by the harness (JwtService).
  await ctx.seq.query("INSERT INTO users (id,username,email,role,org_id,api_token_hash,created_at) VALUES (:id,'admin',:e,'tenant_admin',:o,NULL,now())",
    { replacements: { id: adminId, e: `admin-${randomBytes(3).toString("hex")}@int.test`, o: orgId } });
  return { orgId, adminId, adminToken: token(ctx, { userId: adminId, orgId }) };
}

// Add a provisioned (has-token) member; optionally with usage_events over the window. Pass `email` to
// pin an exact address (e.g. the SAME email in two orgs, to prove usage attribution is org-scoped —
// user_email is unique only WITHIN an org); otherwise a random per-user address is generated.
export async function seedUser(ctx, orgId, { key, email: fixedEmail, tokened = true, events = [] } = {}) {
  const id = randomUUID();
  const email = fixedEmail || `${key}-${randomBytes(3).toString("hex")}@int.test`;
  await ctx.seq.query("INSERT INTO users (id,username,email,role,org_id,api_token_hash,created_at) VALUES (:id,:u,:e,'member',:o,:t,now())",
    { replacements: { id, u: key, e: email, o: orgId, t: tokened ? randomBytes(8).toString("hex") : null } });
  for (const ev of events) {
    // Compute ts in JS (a bound Date) rather than `now() - (:d||' days')::interval` — Postgres's `::`
    // cast operator collides with Sequelize's `:name` replacement parser and breaks the statement.
    const ts = new Date(Date.now() - (ev.daysAgo || 0) * 86400000);
    await ctx.seq.query("INSERT INTO usage_events (id,org_id,user_email,source,input_tokens,output_tokens,cost_usd,ts) VALUES (:id,:o,:e,'otel',:it,:ot,0,:ts)",
      { replacements: { id: "ue_" + randomBytes(8).toString("hex"), o: orgId, e: email, it: ev.inputTokens || 0, ot: ev.outputTokens || 0, ts } });
  }
  return { id, email };
}

// fetch wrapper: GET/POST JSON with an optional bearer token → { status, body }.
export async function api(ctx, path, { token = null, method = "GET", body } = {}) {
  const res = await fetch(ctx.url + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let parsed = null;
  try { parsed = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, body: parsed };
}

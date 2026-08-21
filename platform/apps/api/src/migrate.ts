// Run-to-completion schema migration. Applies the idempotent, baked-in deploy/migrate.sql (base tables
// + additive ALTERs — safe to re-run) and exits. Used as the k8s migrate Job AND the api pod's
// initContainer, so the schema is present before the API serves. A Postgres advisory lock serializes
// concurrent runs (multiple replicas' initContainers), so it's safe at any replica count.
//
//   node platform/apps/api/dist/migrate.js
//
// Env: DATABASE_URL (required); MIGRATE_SQL (optional path override; defaults to the baked-in file).
import { readFileSync } from "node:fs";
import { join } from "node:path";
const { Client } = require("pg");

const LOCK_KEY = 4242424242; // arbitrary constant; all CAGIS migrators share it to serialize

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) { console.error("[migrate] DATABASE_URL is required"); process.exit(1); }
  const sqlPath = process.env.MIGRATE_SQL || join(__dirname, "..", "..", "..", "deploy", "migrate.sql");
  const sql = readFileSync(sqlPath, "utf8");

  // Wait for the DB to accept connections (the Postgres pod may still be starting when this init runs).
  // A pg Client can't be reused after a failed connect, so make a fresh one each attempt.
  const deadline = Date.now() + Number(process.env.MIGRATE_CONNECT_TIMEOUT_MS || 90_000);
  let c: any;
  for (let attempt = 1; ; attempt++) {
    // connectionTimeoutMillis bounds an in-flight connect (a hung TCP/startup handshake) — without it
    // node-postgres waits forever and the deadline below (only checked between attempts) can't fire.
    c = new Client({ connectionString: url, connectionTimeoutMillis: 10000 });
    try { await c.connect(); break; }
    catch (e: any) {
      try { await c.end(); } catch { /* ignore */ }
      if (Date.now() > deadline) { console.error(`[migrate] could not reach the database: ${e?.message || e}`); process.exit(1); }
      console.log(`[migrate] waiting for database (attempt ${attempt})…`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  try {
    // Fail fast instead of stalling the LIVE api during a rolling update: statement_timeout bounds the
    // whole migration (and the advisory-lock wait below); lock_timeout bounds each DDL's wait for an
    // AccessExclusive lock, so a DROP/ALTER blocked behind an old pod's transaction gives up (→ init
    // retries) rather than head-of-line-blocking every query on users/orgs.
    await c.query("SET statement_timeout = '300s'");
    await c.query("SET lock_timeout = '15s'");
    await c.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]); // serialize across replicas
    await c.query(sql); // one simple query runs all statements; migrate.sql is idempotent DDL
    console.log(`[migrate] applied ${sqlPath}`);
  } finally {
    try { await c.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]); } catch { /* ignore */ }
    await c.end();
  }
  process.exit(0);
}

main().catch((e) => { console.error("[migrate] FAILED:", e?.message || e); process.exit(1); });

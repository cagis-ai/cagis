// ensureSuperAdmin: create a platform super_admin ONCE, persist the plaintext to a root-only file, and
// print it on every boot from that file — so the password is stable across restarts (the operator's ask).
// Integration test: real DB via the harness + the compiled module.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, rmSync, existsSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { startTestApp, seedOrgAdmin } from "../helpers/harness.mjs";

const require = createRequire(import.meta.url);
const API_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { ensureSuperAdmin } = require(join(API_DIR, "dist", "ensure-superadmin.js"));

let ctx, tmp;
before(async () => { ctx = await startTestApp(); tmp = mkdtempSync(join(tmpdir(), "cagis-sa-")); });
after(async () => { await ctx?.close(); try { rmSync(tmp, { recursive: true, force: true }); } catch {} });

// raw SELECT → first row (Sequelize returns [rows, meta]).
const row = async (sql, u) => (await ctx.seq.query(sql, { replacements: { u } }))[0][0];

// Off by default (opt-in) — must not touch the DB unless CAGIS_SUPERADMIN=1.
test("no-op unless CAGIS_SUPERADMIN=1", async () => {
  const file = join(tmp, "off.json");
  const prev = process.env.CAGIS_SUPERADMIN; delete process.env.CAGIS_SUPERADMIN;
  process.env.CAGIS_SUPERADMIN_FILE = file;
  try {
    const r = await ensureSuperAdmin(ctx.app);
    assert.equal(r, null, "returns null when disabled");
    assert.equal(existsSync(file), false, "writes no credentials file when disabled");
  } finally { if (prev !== undefined) process.env.CAGIS_SUPERADMIN = prev; }
});

test("creates the super_admin once, then prints the SAME creds on restart without changing the password", async () => {
  await seedOrgAdmin(ctx); // give it an org to home into
  const file = join(tmp, "creds.json");
  const uname = "superadmin_" + Math.random().toString(36).slice(2, 7);
  process.env.CAGIS_SUPERADMIN = "1";
  process.env.CAGIS_SUPERADMIN_FILE = file;
  process.env.CAGIS_SUPERADMIN_USERNAME = uname;
  delete process.env.CAGIS_SUPERADMIN_PASSWORD;
  delete process.env.CAGIS_SUPERADMIN_RESET;

  // --- first boot: creates ---
  const first = await ensureSuperAdmin(ctx.app);
  assert.equal(first.created, true, "created on first boot");
  assert.equal(first.username, uname);
  assert.ok(first.password && first.password.length >= 12, "a strong password is generated");
  const created = await row("SELECT role, password_hash FROM users WHERE username = :u", uname);
  assert.equal(created.role, "super_admin");
  // credentials file written, owner-only (0600)
  assert.equal(existsSync(file), true);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).username, uname);
  assert.equal(statSync(file).mode & 0o777, 0o600, "credentials file is chmod 600");

  // --- second boot (restart): same creds, NO password change ---
  const second = await ensureSuperAdmin(ctx.app);
  assert.equal(second.created, false, "not created again on restart");
  assert.equal(second.password, first.password, "prints the SAME password on restart");
  const after = await row("SELECT password_hash FROM users WHERE username = :u", uname);
  assert.equal(after.password_hash, created.password_hash, "password hash is UNCHANGED across restarts");
});

test("credentials file missing + no reset → does NOT silently change an existing super_admin's password", async () => {
  const file = join(tmp, "gone.json");
  const uname = "superadmin_" + Math.random().toString(36).slice(2, 7);
  process.env.CAGIS_SUPERADMIN = "1";
  process.env.CAGIS_SUPERADMIN_FILE = file;
  process.env.CAGIS_SUPERADMIN_USERNAME = uname;
  delete process.env.CAGIS_SUPERADMIN_RESET;

  await ensureSuperAdmin(ctx.app);                       // create + write file
  const before = await row("SELECT password_hash FROM users WHERE username = :u", uname);
  rmSync(file, { force: true });                          // operator deleted the creds file

  const r = await ensureSuperAdmin(ctx.app);             // restart with the file gone
  assert.equal(r.created, false);
  assert.equal(r.password, null, "cannot print a password it no longer has (hashed) — returns null, not a new one");
  const after = await row("SELECT password_hash FROM users WHERE username = :u", uname);
  assert.equal(after.password_hash, before.password_hash, "password NOT changed when the file is missing (no silent reset)");
});

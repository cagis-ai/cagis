#!/usr/bin/env node
// Seed a first org + admin user so a fresh install can log in immediately.
// Idempotent: if the admin username already exists it is left untouched (no password is printed).
// Mirrors platform/apps/api/src/orgs/orgs.service.ts create(): org default_effect="ask",
// user role="tenant_admin", password hashed as scrypt$<salt>$<hex> (see common/crypto.ts).
//
//   DATABASE_URL=… node scripts/seed-admin.mjs
//   SEED_ORG="Acme" SEED_USERNAME="admin" SEED_EMAIL="a@acme.com" SEED_PASSWORD="…" node scripts/seed-admin.mjs
//
// If DATABASE_URL is unset it is read from platform/apps/api/.env. If SEED_PASSWORD is unset a strong
// random one is generated and printed ONCE (on creation only).

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";
import { randomUUID, randomBytes, scryptSync } from "node:crypto";

const require = createRequire(import.meta.url);
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url)); // <root>/scripts
const ROOT = dirname(SCRIPT_DIR);
const { Client } = require(join(ROOT, "platform", "node_modules", "pg"));

function envFromFile(file, key) {
  try {
    const line = readFileSync(file, "utf8").split(/\r?\n/).find((l) => l.startsWith(key + "="));
    return line ? line.slice(key.length + 1).replace(/^"|"$/g, "").trim() : "";
  } catch { return ""; }
}

const DATABASE_URL =
  process.env.DATABASE_URL || envFromFile(join(ROOT, "platform/apps/api/.env"), "DATABASE_URL");
if (!DATABASE_URL) {
  console.error("seed-admin: DATABASE_URL not set and not found in platform/apps/api/.env"); process.exit(1);
}

const ORG_NAME = process.env.SEED_ORG || "CAGIS";
const USERNAME = (process.env.SEED_USERNAME || "admin").trim();
const EMAIL = process.env.SEED_EMAIL || null;
let PASSWORD = process.env.SEED_PASSWORD || "";
let generated = false;
if (!PASSWORD) { PASSWORD = randomBytes(12).toString("base64url"); generated = true; }

// same slug + hash scheme the API uses
const slugify = (s) =>
  s.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "org";
const hashPassword = (pw) => {
  const salt = randomBytes(16).toString("hex");
  return `scrypt$${salt}$${scryptSync(pw, salt, 64).toString("hex")}`;
};

const c = new Client({ connectionString: DATABASE_URL });
try {
  await c.connect();

  // Check the admin FIRST (idempotent by username) so we never create a stray org when re-run.
  const userHit = await c.query("SELECT id FROM users WHERE username = $1", [USERNAME]);
  if (userHit.rows.length) {
    console.log(`  ✓ admin "${USERNAME}" already exists — left unchanged (no password printed).`);
    console.log(`    To reset it, delete that user and re-run, or use SEED_USERNAME=<new>.`);
    process.exit(0);
  }

  // org (idempotent by slug)
  const slug = slugify(ORG_NAME);
  let orgId;
  const orgHit = await c.query("SELECT id, name FROM orgs WHERE slug = $1", [slug]);
  if (orgHit.rows.length) {
    orgId = orgHit.rows[0].id;
    console.log(`  · org "${orgHit.rows[0].name}" (${slug}) already exists — reusing`);
  } else {
    orgId = randomUUID();
    await c.query(
      "INSERT INTO orgs (id, name, slug, default_effect, created_at) VALUES ($1,$2,$3,'ask',now())",
      [orgId, ORG_NAME.trim(), slug]
    );
    console.log(`  · created org "${ORG_NAME.trim()}" (${slug})`);
  }

  await c.query(
    `INSERT INTO users (id, username, email, password_hash, role, org_id, created_at)
     VALUES ($1,$2,$3,$4,'tenant_admin',$5,now())`,
    [randomUUID(), USERNAME, EMAIL, hashPassword(PASSWORD), orgId]
  );

  const line = "─".repeat(48);
  console.log(`\n  ✓ admin created\n  ${line}`);
  console.log(`    org       ${ORG_NAME.trim()}`);
  console.log(`    username  ${USERNAME}`);
  console.log(`    password  ${PASSWORD}${generated ? "   (generated — save this now)" : ""}`);
  console.log(`    role      tenant_admin`);
  console.log(`  ${line}`);
  if (generated) console.log(`    Change it after first login, or set SEED_PASSWORD to choose your own.\n`);
} catch (e) {
  console.error(`seed-admin: ${e.message}`); process.exit(1);
} finally {
  await c.end().catch(() => {});
}

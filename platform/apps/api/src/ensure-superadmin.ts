// Ensure a platform SUPER ADMIN exists and print its login on every boot. Unlike dev-admin (which resets
// a dev password each boot and is prod-disabled), this is for a real single-operator deploy: it creates the
// super_admin ONCE with a stable password, saves the plaintext to an owner-only file (CAGIS_SUPERADMIN_FILE,
// chmod 600), and on every restart PRINTS the saved credentials WITHOUT changing them. Opt-in via
// CAGIS_SUPERADMIN=1 (setup.sh enables it for shell deploys).
//
// Security note: this deliberately prints a password to the log/journal (the operator asked for it, to
// recover admin access after a restart). It is gated, the plaintext lives only in the root-owned .env dir,
// and the password is generated once and never rotated on restart. Disable by unsetting CAGIS_SUPERADMIN.
//
// Env: CAGIS_SUPERADMIN=1 (enable) · CAGIS_SUPERADMIN_USERNAME (default "superadmin") ·
//      CAGIS_SUPERADMIN_PASSWORD (choose your own; else a strong one is generated once) ·
//      CAGIS_SUPERADMIN_FILE (creds file; default <cwd>/.superadmin.json) · CAGIS_SUPERADMIN_RESET=1
//      (set a NEW password for an existing super_admin — the only way it ever changes).
import { getConnectionToken } from "@nestjs/sequelize";
import { readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { hashPassword, generateId } from "./common/crypto";

type Result = { username: string; password: string | null; created: boolean; url: string } | null;

function credsFile(): string {
  return process.env.CAGIS_SUPERADMIN_FILE || join(process.cwd(), ".superadmin.json");
}
function readSaved(file: string): { username?: string; password?: string } | null {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}
function saveCreds(file: string, username: string, password: string): void {
  writeFileSync(file, JSON.stringify({ username, password, role: "super_admin", createdAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* best-effort tighten (umask may have widened it) */ }
}
function banner(url: string, username: string, password: string | null, created: boolean): void {
  const bar = "═".repeat(60);
  console.warn(
    `\n${bar}\n` +
    `  🔑  CAGIS SUPER ADMIN LOGIN  ${created ? "(created)" : "(existing — unchanged)"}\n` +
    `     url       ${url}/login\n` +
    `     username  ${username}\n` +
    (password
      ? `     password  ${password}\n`
      : `     password  <not shown — credentials file missing; set CAGIS_SUPERADMIN_RESET=1 to set a new one>\n`) +
    `     role      super_admin\n` +
    `${bar}\n`,
  );
}

export async function ensureSuperAdmin(app: any): Promise<Result> {
  if (process.env.CAGIS_SUPERADMIN !== "1") return null;
  const url = (process.env.SSO_WEB_BASE || "http://localhost:8090").replace(/\/+$/, "");
  const file = credsFile();
  const reset = process.env.CAGIS_SUPERADMIN_RESET === "1";
  try {
    const seq: any = app.get(getConnectionToken());
    const { QueryTypes } = require("sequelize");
    const sel = (sql: string, replacements?: any) => seq.query(sql, { type: QueryTypes.SELECT, replacements });
    const run = (sql: string, replacements?: any) => seq.query(sql, { replacements });

    const saved = readSaved(file);
    const username = (process.env.CAGIS_SUPERADMIN_USERNAME || saved?.username || "superadmin").trim();
    const existing = (await sel("SELECT id, role FROM users WHERE username = :u", { u: username }))[0];

    // A different-role user already holds this username — refuse to touch it (unique username).
    if (existing && existing.role !== "super_admin") {
      console.warn(`[superadmin] a non-super_admin user "${username}" already exists — refusing to modify it. Set CAGIS_SUPERADMIN_USERNAME to a different name.`);
      return { username, password: null, created: false, url };
    }

    // Normal restart: account + saved password present, no reset → print the SAME creds, change nothing.
    if (existing && saved?.password && !reset) {
      banner(url, username, saved.password, false);
      return { username, password: saved.password, created: false, url };
    }

    // Existing but we don't have the plaintext (file gone) and no reset asked → do NOT silently rotate it.
    if (existing && !reset) {
      banner(url, username, null, false);
      return { username, password: null, created: false, url };
    }

    // Create (first boot) OR reset (explicit): choose the password (env > saved > generated-once).
    const password = process.env.CAGIS_SUPERADMIN_PASSWORD || (existing ? undefined : saved?.password) || ("cgs-" + randomBytes(12).toString("base64url"));
    const pwHash = hashPassword(password);
    // Home org: the oldest org (super_admin spans all orgs; org_id is just a home and may be null).
    const org = (await sel("SELECT id FROM orgs ORDER BY created_at ASC LIMIT 1"))[0];
    const orgId = org?.id || null;

    if (existing) {
      await run("UPDATE users SET password_hash = :p, role = 'super_admin' WHERE id = :id", { p: pwHash, id: existing.id });
    } else {
      await run(
        "INSERT INTO users (id, username, email, password_hash, role, org_id, created_at) VALUES (:id, :u, NULL, :p, 'super_admin', :o, now())",
        { id: generateId(), u: username, p: pwHash, o: orgId },
      );
    }
    saveCreds(file, username, password);
    banner(url, username, password, !existing);
    return { username, password, created: !existing, url };
  } catch (e: any) {
    // Best-effort — never break API boot over the convenience admin.
    console.warn("[superadmin] skipped (could not ensure the super admin):", e?.message || e);
    return null;
  }
}

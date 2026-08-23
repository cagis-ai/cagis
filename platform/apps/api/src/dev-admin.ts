// DEV-ONLY convenience: on boot, ensure a known admin exists and PRINT its username + password to the
// log, so a local/dev instance is trivial to sign into after a restart. Gated by CAGIS_DEV_PRINT_ADMIN=1
// and HARD-DISABLED in production — logging plaintext credentials must never happen in a real deploy
// (they'd flow into the audit/SIEM stream this product ships). Existing users' passwords are one-way
// hashed and can't be printed, so this manages a DEDICATED dev admin whose password it (re)sets each boot.
import { getConnectionToken } from "@nestjs/sequelize";
import { randomBytes } from "node:crypto";
import { hashPassword, generateId } from "./common/crypto";

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "org";

export async function ensureDevAdmin(app: any): Promise<void> {
  if (process.env.CAGIS_DEV_PRINT_ADMIN !== "1") return;
  if (process.env.NODE_ENV === "production") {
    console.warn("[dev-admin] CAGIS_DEV_PRINT_ADMIN is IGNORED in production — credentials are never printed in a prod deploy.");
    return;
  }
  try {
    const seq: any = app.get(getConnectionToken());
    const { QueryTypes } = require("sequelize");
    const sel = (sql: string, replacements?: any) => seq.query(sql, { type: QueryTypes.SELECT, replacements });
    const run = (sql: string, replacements?: any) => seq.query(sql, { replacements });

    // Target org: CAGIS_DEV_ADMIN_ORG (reused/created), else the oldest existing org, else create "CAGIS".
    let org: any;
    const wantOrg = (process.env.CAGIS_DEV_ADMIN_ORG || "").trim();
    if (wantOrg) {
      const slug = slugify(wantOrg);
      org = (await sel("SELECT id, name FROM orgs WHERE slug = :slug", { slug }))[0];
      if (!org) { const id = generateId(); await run("INSERT INTO orgs (id, name, slug, default_effect, created_at) VALUES (:id, :n, :s, 'ask', now())", { id, n: wantOrg, s: slug }); org = { id, name: wantOrg }; }
    } else {
      org = (await sel("SELECT id, name FROM orgs ORDER BY created_at ASC LIMIT 1"))[0];
      if (!org) { const id = generateId(); await run("INSERT INTO orgs (id, name, slug, default_effect, created_at) VALUES (:id, 'CAGIS', 'cagis', 'ask', now())", { id }); org = { id, name: "CAGIS" }; }
    }

    const username = (process.env.CAGIS_DEV_ADMIN_USERNAME || "localadmin").trim();
    // Stable if CAGIS_DEV_ADMIN_PASSWORD is set (same creds every restart); otherwise generated + printed.
    const password = process.env.CAGIS_DEV_ADMIN_PASSWORD || ("dev-" + randomBytes(6).toString("base64url"));
    const pwHash = hashPassword(password);

    const existing = (await sel("SELECT id FROM users WHERE username = :u", { u: username }))[0];
    if (existing) await run("UPDATE users SET password_hash = :p, role = 'tenant_admin', org_id = :o WHERE username = :u", { p: pwHash, o: org.id, u: username });
    else await run("INSERT INTO users (id, username, email, password_hash, role, org_id, created_at) VALUES (:id, :u, NULL, :p, 'tenant_admin', :o, now())", { id: generateId(), u: username, p: pwHash, o: org.id });

    const webBase = (process.env.SSO_WEB_BASE || "http://localhost:8090").replace(/\/+$/, "");
    const bar = "═".repeat(60);
    console.warn(
      `\n${bar}\n` +
      `  ⚠  DEV ADMIN LOGIN  —  CAGIS_DEV_PRINT_ADMIN=1 (DEV ONLY, never prod)\n` +
      `     url       ${webBase}/login\n` +
      `     org       ${org.name}\n` +
      `     username  ${username}\n` +
      `     password  ${password}\n` +
      `     role      tenant_admin\n` +
      `${bar}\n`,
    );
  } catch (e: any) {
    console.warn("[dev-admin] skipped (could not ensure the dev admin):", e?.message || e);
  }
}

#!/usr/bin/env node
// Seed ONE fully-populated demo tenant ("Demo Corp", slug "demo") so every dashboard has realistic
// data for a walkthrough. Dependency-free (mirrors seed-admin.mjs): raw SQL via the bundled `pg`.
//
//   DEMO_SEED=1 DATABASE_URL=… CAGIS_CHAIN_KEY=… node scripts/seed-demo.mjs
//   DEMO_SEED       → MUST be "1" to do anything (fail-safe: unset/any-other value = skip). The ArgoCD
//                     Job sources this from an OPTIONAL cagis-seed secret key, so the shared base is
//                     inert by default and ONLY a cluster that sets DEMO_SEED=1 gets the demo tenant.
//   DEMO_RESEED=1   → wipe the demo org's data first, then reseed (otherwise a re-run is a no-op)
//   DEMO_ADMIN_PASSWORD=…  → set/RESET the demo admin password (applied even on a re-run, so the login
//                     is recoverable); if unset, a random one is generated + printed once on first seed
//
// Idempotent: keyed on the org slug "demo". A second run without DEMO_RESEED detects the org and exits 0,
// so it is safe for ArgoCD to run on every sync.
//
// CHAIN CORRECTNESS: approvals + audit_logs are tamper-evident hash chains. This script imports the SAME
// pure hashing primitives the API uses (platform/apps/api/dist/common/chain.js) and writes valid seq /
// prev_hash / row_hash + head anchors, so /approvals/verify and /audit-log/verify show "verified" — NOT
// a false tamper alert. The chain key MUST match the API's: chainKey() reads CAGIS_CHAIN_KEY (or falls
// back to SESSION_SECRET). Run this Job with the same cagis-chain-key secret the API mounts.

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";
import { randomUUID, randomBytes, scryptSync } from "node:crypto";

const require = createRequire(import.meta.url);
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(SCRIPT_DIR);
const { Client } = require(join(ROOT, "platform", "node_modules", "pg"));
// Pure hashing primitives — identical to what the API computes (imported from the compiled output).
const { GENESIS, CHAIN_ALG, hashRow } = require(join(ROOT, "platform", "apps", "api", "dist", "common", "chain.js"));

// Fail-safe: do NOTHING unless explicitly opted in. This keeps the shared kustomize base inert on any
// cluster that hasn't set DEMO_SEED=1 (a real customer / the company's own prod never gets a demo tenant
// by accident) while still letting ArgoCD run it wherever the flag IS set.
if (process.env.DEMO_SEED !== "1") { console.log('seed-demo: DEMO_SEED is not "1" — skipping (set DEMO_SEED=1 to seed the demo tenant).'); process.exit(0); }

function envFromFile(file, key) {
  try {
    const line = readFileSync(file, "utf8").split(/\r?\n/).find((l) => l.startsWith(key + "="));
    return line ? line.slice(key.length + 1).replace(/^"|"$/g, "").trim() : "";
  } catch { return ""; }
}
const DATABASE_URL = process.env.DATABASE_URL || envFromFile(join(ROOT, "platform/apps/api/.env"), "DATABASE_URL");
if (!DATABASE_URL) { console.error("seed-demo: DATABASE_URL not set"); process.exit(1); }
// Make chainKey() resolve to the same value the API uses. If neither is set we still produce a valid,
// self-consistent chain (verify recomputes with the same empty key) — but on the real cluster the Job
// mounts CAGIS_CHAIN_KEY so seeded rows verify against the running API.
if (!process.env.CAGIS_CHAIN_KEY && !process.env.SESSION_SECRET) {
  console.log("seed-demo: note — neither CAGIS_CHAIN_KEY nor SESSION_SECRET set; chain uses the empty-key fallback.");
}

// ── deterministic PRNG so the demo data is stable across runs ─────────────────────────────────────
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const rnd = mulberry32(0xca6157);
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const rint = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
const chance = (p) => rnd() < p;
const DAY = 86400000;
const NOW = Date.now();
const daysAgo = (d, jitterHrs = 8) => new Date(NOW - d * DAY + Math.floor((rnd() - 0.5) * jitterHrs * 3600000));
const hashPassword = (pw) => { const s = randomBytes(16).toString("hex"); return `scrypt$${s}$${scryptSync(pw, s, 64).toString("hex")}`; };

const c = new Client({ connectionString: DATABASE_URL });

// INSERT helper: double-quotes every column (safe for reserved words like "position"); JSON-encodes
// plain objects/arrays for jsonb columns; passes Date/number/string/null through.
async function ins(table, row) {
  const keys = Object.keys(row);
  const cols = keys.map((k) => `"${k}"`).join(", ");
  const ph = keys.map((_, i) => `$${i + 1}`).join(", ");
  const vals = keys.map((k) => {
    const v = row[k];
    return v !== null && typeof v === "object" && !(v instanceof Date) ? JSON.stringify(v) : v;
  });
  await c.query(`INSERT INTO ${table} (${cols}) VALUES (${ph})`, vals);
}

try {
  await c.connect();

  // ── idempotency ──────────────────────────────────────────────────────────────────────────────
  const slug = "demo";
  const RESEED = process.env.DEMO_RESEED === "1";
  const adminPw = process.env.DEMO_ADMIN_PASSWORD || "";

  // Everything after this is one transaction: a failure rolls back cleanly (no half-seeded org).
  await c.query("BEGIN");
  // Serialize concurrent seed runs so the check-then-insert below can't race a duplicate demo org
  // (orgs.slug has no unique index). Released automatically at COMMIT/ROLLBACK.
  await c.query("SELECT pg_advisory_xact_lock($1)", [727274]);

  const existing = await c.query("SELECT id FROM orgs WHERE slug=$1", [slug]);
  const orgId = existing.rows.length ? existing.rows[0].id : randomUUID();
  if (existing.rows.length && !RESEED) {
    // Already seeded — leave the data. But keep the demo login RECOVERABLE: if DEMO_ADMIN_PASSWORD is
    // set, (re)apply it here so the login is never stranded (the generated one is printed only once and
    // the Job log is TTL-deleted). Otherwise it's a clean no-op.
    if (adminPw) {
      const r = await c.query("UPDATE users SET password_hash=$1 WHERE org_id=$2 AND username=$3", [hashPassword(adminPw), orgId, "demo-admin"]);
      await c.query("COMMIT");
      console.log(`seed-demo: org "${slug}" exists — reset demo-admin password from DEMO_ADMIN_PASSWORD (${r.rowCount} row updated).`);
    } else {
      await c.query("ROLLBACK");
      console.log(`seed-demo: org "${slug}" already exists (${orgId}) — nothing to do (DEMO_RESEED=1 rebuilds; set DEMO_ADMIN_PASSWORD to reset the login).`);
    }
    process.exit(0);
  }
  if (existing.rows.length) {
    console.log(`seed-demo: DEMO_RESEED=1 — wiping existing demo org ${orgId} …`);
    // Delete children before parents (no ON DELETE CASCADE in the schema).
    const orgScoped = [
      "agent_sessions", "user_activity_days", "engagement_days", "cc_analytics_days", "compliance_events",
      "audit_bodies", "audit_logs", "security_findings", "detections", "approvals", "usage_events",
      "assets", "devices", "connectors", "policy_rules", "policy_snapshots", "audit_chain_heads", "chain_heads",
    ];
    for (const t of orgScoped) await c.query(`DELETE FROM ${t} WHERE org_id=$1`, [orgId]);
    await c.query("UPDATE users SET team_id=NULL WHERE org_id=$1", [orgId]);
    await c.query("UPDATE teams SET lead_user_id=NULL WHERE org_id=$1", [orgId]);
    await c.query("DELETE FROM teams WHERE org_id=$1", [orgId]);
    await c.query("DELETE FROM users WHERE org_id=$1", [orgId]);
    await c.query("DELETE FROM orgs WHERE id=$1", [orgId]);
  }

  const counts = {};
  const bump = (k, n = 1) => { counts[k] = (counts[k] || 0) + n; };

  // ── org ────────────────────────────────────────────────────────────────────────────────────────
  await ins("orgs", {
    id: orgId, name: "Demo Corp", slug, default_effect: "ask", created_at: daysAgo(120), plan: "enterprise",
    risk_policy: { low: "allow", medium: "ask", high: "deny" },
    threat_policy: { mode: "enforce", minSeverity: "medium" },
    dlp_policy: { email: "mask", phone: "mask", credit_card: "redact", ssn: "redact", aws_key: "block", private_key: "block", api_key: "block", secret_assignment: "block" },
    budget_policy: { enabled: true, monthlyUsdLimit: 5000, perUserMonthlyUsdLimit: 800, onExceed: "warn" },
    routing_policy: { enabled: false, primary: "anthropic", fallback: [], providers: {} },
    kill_switch: { armed: false, reason: null, by: null, at: null },
    capabilities: {},
  });
  bump("orgs");

  // ── users ────────────────────────────────────────────────────────────────────────────────────
  // usage tier drives seat right-sizing: active = many days, light = 1-3 days, idle = provisioned + 0 usage,
  // untokened = not a provisioned seat (excluded from seat counts).
  const password = adminPw || randomBytes(9).toString("base64url");
  const dummyToken = () => randomBytes(24).toString("hex"); // api_token_hash — makes hasToken=true (not a real credential)

  const roster = [
    { key: "dana", username: "demo-admin", name: "Dana Okafor", role: "tenant_admin", team: "platform", token: true, tier: "active" },
    { key: "alice", username: "demo-alice", name: "Alice Chen", role: "member", team: "platform", token: true, tier: "active", lead: "platform" },
    { key: "bruno", username: "demo-bruno", name: "Bruno Silva", role: "member", team: "platform", token: true, tier: "active" },
    { key: "chloe", username: "demo-chloe", name: "Chloe Martin", role: "member", team: "data", token: true, tier: "active", lead: "data" },
    { key: "devi", username: "demo-devi", name: "Devi Rao", role: "member", team: "data", token: true, tier: "active" },
    { key: "erik", username: "demo-erik", name: "Erik Johansson", role: "member", team: "data", token: true, tier: "light" },
    { key: "fatima", username: "demo-fatima", name: "Fatima Zahra", role: "member", team: "growth", token: true, tier: "light", lead: "growth" },
    { key: "gabriel", username: "demo-gabriel", name: "Gabriel Costa", role: "member", team: "growth", token: true, tier: "idle" },
    { key: "hana", username: "demo-hana", name: "Hana Kim", role: "member", team: "growth", token: false, tier: "none" },
    { key: "ivan", username: "demo-ivan", name: "Ivan Petrov", role: "member", team: "platform", token: false, tier: "none" },
  ];
  const U = {}; // key → {id,email,name,...}
  for (const r of roster) {
    const id = randomUUID();
    const email = `${r.key}@demo-corp.com`;
    U[r.key] = { ...r, id, email };
    await ins("users", {
      id, username: r.username, email, password_hash: hashPassword(r.key === "dana" ? password : randomBytes(9).toString("base64url")),
      role: r.role, org_id: orgId, api_token_hash: r.token ? dummyToken() : null, created_at: daysAgo(rint(60, 110)),
    });
    bump("users");
  }

  // ── teams (+ backfill users.team_id, teams.lead_user_id) ─────────────────────────────────────
  const teamDefs = [
    { key: "platform", name: "Platform", lead: "alice" },
    { key: "data", name: "Data & ML", lead: "chloe" },
    { key: "growth", name: "Growth", lead: "fatima" },
  ];
  const T = {};
  for (const t of teamDefs) {
    const id = randomUUID();
    T[t.key] = id;
    await ins("teams", { id, org_id: orgId, name: t.name, slug: t.key, created_at: daysAgo(110), lead_user_id: U[t.lead].id });
    bump("teams");
  }
  for (const r of roster) await c.query("UPDATE users SET team_id=$1 WHERE id=$2", [T[r.team], U[r.key].id]);

  // active/provisioned sets for downstream data
  const activeUsers = roster.filter((r) => r.tier === "active").map((r) => U[r.key]);
  const lightUsers = roster.filter((r) => r.tier === "light").map((r) => U[r.key]);
  const contributors = [...activeUsers, ...lightUsers]; // people who actually use agents
  const emailsActive = activeUsers.map((u) => u.email);
  const emailsLight = lightUsers.map((u) => u.email);

  // ── policy_rules ─────────────────────────────────────────────────────────────────────────────
  const rules = [
    { description: "Block destructive shell", tool_pattern: "Bash", subject_pattern: "rm -rf*", max_risk: "high", effect: "deny" },
    { description: "Ask before force-push", tool_pattern: "Bash", subject_pattern: "git push*--force*", max_risk: "high", effect: "ask" },
    { description: "Allow reads", tool_pattern: "Read", subject_pattern: "*", max_risk: "low", effect: "allow" },
    { description: "Ask on external fetches", tool_pattern: "WebFetch", subject_pattern: "*", max_risk: "medium", effect: "ask" },
    { description: "Deny prod DB writes", tool_pattern: "Bash", subject_pattern: "*psql*prod*", max_risk: "high", effect: "deny" },
    { description: "Ask before opening PRs", tool_pattern: "mcp__github__*", subject_pattern: "*", max_risk: "medium", effect: "ask" },
  ];
  const ruleIds = [];
  for (let i = 0; i < rules.length; i++) {
    const id = randomUUID();
    ruleIds.push(id);
    await ins("policy_rules", { id, org_id: orgId, position: i + 1, ...rules[i], risk_effects: {}, enabled: true, created_at: daysAgo(90) });
    bump("policy_rules");
  }

  // ── connectors (one of each; live sync won't work without a real key, but they list) ──────────
  for (const cn of [
    { type: "anthropic_admin", name: "Anthropic Admin API" },
    { type: "compliance_anthropic", name: "Anthropic Compliance API" },
    { type: "claude_code_analytics", name: "Claude Code Analytics" },
    { type: "enterprise_analytics", name: "Claude Enterprise Analytics" },
  ]) {
    await ins("connectors", { id: "cn_" + randomBytes(8).toString("hex"), org_id: orgId, type: cn.type, name: cn.name, config_encrypted: "demo:not-a-real-key", status: "active", last_sync_at: daysAgo(rint(0, 2)), created_at: daysAgo(80) });
    bump("connectors");
  }

  // ── devices + assets (inventory) ──────────────────────────────────────────────────────────────
  const osChoices = [["macOS", "14.6"], ["macOS", "15.1"], ["Windows", "11"], ["Ubuntu", "22.04"]];
  const deviceIds = [];
  for (const r of roster.filter((x) => x.token)) {
    const [os, ver] = pick(osChoices);
    const id = "dv_" + randomBytes(8).toString("hex");
    deviceIds.push(id);
    await ins("devices", { id, org_id: orgId, hostname: `${r.key}-${os === "Windows" ? "pc" : "mbp"}`, os, os_version: ver, user_id: U[r.key].id, user_email: U[r.key].email, last_seen_at: daysAgo(rint(0, 3)), created_at: daysAgo(rint(30, 90)) });
    bump("devices");
  }
  const assetTypes = ["skill", "agent", "mcp_server", "hook", "ai_app", "ide_extension", "automation"];
  const assetNames = {
    skill: ["pdf-tools", "xlsx-writer", "brand-deck", "sql-helper"], agent: ["code-implementer", "oncall-agent", "pr-reviewer"],
    mcp_server: ["github-mcp", "slack-mcp", "notion-mcp", "filesystem-mcp"], hook: ["cagis-prompt-hook", "cagis-session-end", "format-on-save"],
    ai_app: ["Claude Desktop", "Cursor", "Claude Code"], ide_extension: ["Claude for VS Code", "Copilot"], automation: ["nightly-deploy", "changelog-bot"],
  };
  for (const dev of deviceIds) {
    const n = rint(2, 4);
    const seen = new Set(); // (type,name) unique per device — the assets_uniq constraint
    for (let i = 0; i < n; i++) {
      const type = pick(assetTypes);
      const name = pick(assetNames[type]);
      if (seen.has(type + "|" + name)) continue;
      seen.add(type + "|" + name);
      const risk = type === "mcp_server" || type === "agent" || type === "hook" ? pick(["medium", "medium", "high"]) : pick(["low", "low", "medium"]);
      await ins("assets", { id: "as_" + randomBytes(8).toString("hex"), org_id: orgId, device_id: dev, type, name, owner_email: pick(contributors).email, source: "plugin", risk_level: risk, first_seen_at: daysAgo(rint(20, 80)), last_seen_at: daysAgo(rint(0, 5)) });
      bump("assets");
    }
  }

  // ── usage_events (gateway = costed; otel = cost 0) over 30 days ───────────────────────────────
  const models = ["claude-opus-4", "claude-sonnet-4-5", "claude-haiku-4-5"];
  const modelCost = { "claude-opus-4": 0.09, "claude-sonnet-4-5": 0.03, "claude-haiku-4-5": 0.004 }; // $/1k out (rough)
  const activeDaysFor = (tier) => (tier === "active" ? rint(16, 26) : tier === "light" ? rint(1, 3) : 0);
  for (const r of roster.filter((x) => x.tier === "active" || x.tier === "light")) {
    const u = U[r.key];
    const days = activeDaysFor(r.tier);
    const dayset = new Set();
    while (dayset.size < days) dayset.add(rint(0, 29));
    for (const d of dayset) {
      const calls = r.tier === "active" ? rint(3, 12) : rint(1, 3);
      for (let k = 0; k < calls; k++) {
        const model = pick(models);
        const it = rint(400, 9000), ot = rint(200, 4000);
        const cost = Number(((ot / 1000) * modelCost[model] + (it / 1000) * modelCost[model] * 0.3).toFixed(6));
        const gateway = chance(0.7);
        await ins("usage_events", {
          id: "ue_" + randomBytes(9).toString("hex"), org_id: orgId, ts: daysAgo(d), provider: gateway ? "anthropic" : "claude_code",
          source: gateway ? "gateway" : "otel", user_email: u.email, user_id: u.id, team_id: T[r.team], model,
          input_tokens: it, output_tokens: ot, cache_read_tokens: rint(0, 5000), cache_write_tokens: rint(0, 1500),
          cost_usd: gateway ? cost : 0, saved_usd: gateway && chance(0.3) ? Number((cost * 0.4).toFixed(6)) : 0, channel: "cli",
          meta: gateway ? { providerName: "anthropic", latencyMs: rint(400, 4000), costMatched: true, outcome: "ok", status: 200, attempts: 1 } : null,
        });
        bump("usage_events");
      }
    }
  }

  // ── approvals (CHAINED) ───────────────────────────────────────────────────────────────────────
  const tools = ["Bash", "Edit", "Write", "Read", "WebFetch", "mcp__github__create_pr", "Grep"];
  const subjectsByTool = {
    Bash: ["npm test", "git status", "rm -rf node_modules", "psql prod -c 'DELETE …'", "git push --force"],
    Edit: ["src/api/server.ts", "platform/apps/web/app/page.tsx"], Write: ["README.md", ".env.example"],
    Read: ["src/config.ts", "package.json"], WebFetch: ["https://docs.anthropic.com", "https://api.github.com/repos"],
    mcp__github__create_pr: ["open PR #482", "open PR #501"], Grep: ["TODO", "API_KEY"],
  };
  const approvalRows = [];
  for (let i = 0; i < 55; i++) {
    const u = pick(contributors);
    const tool = pick(tools);
    const subject = pick(subjectsByTool[tool]);
    // high-risk destructive subjects tend to deny/ask; reads allow
    let risk = pick(["low", "low", "medium", "medium", "high"]);
    let status;
    if (/rm -rf|--force|DELETE|prod/.test(subject)) { risk = "high"; status = pick(["deny", "deny", "ask"]); }
    else if (tool === "Read" || tool === "Grep") { risk = "low"; status = "allow"; }
    else status = pick(["allow", "allow", "ask", "deny"]);
    const createdAt = daysAgo(rint(0, 29));
    approvalRows.push({
      id: "ap_" + randomBytes(12).toString("hex"), orgId, userId: u.id, source: "claude-code", toolName: tool,
      subject, risk, status, decidedBy: "policy", reason: status === "deny" ? "matched deny rule" : status === "ask" ? "risk ≥ threshold" : "within policy",
      matchedRuleId: chance(0.5) ? pick(ruleIds) : null, policyHash: null, createdAtMs: createdAt.getTime(), createdAt,
    });
  }
  approvalRows.sort((a, b) => a.createdAtMs - b.createdAtMs); // chain order = time order
  const contentApproval = (a) => JSON.stringify({ v: 2, id: a.id, orgId: a.orgId, userId: a.userId ?? null, source: a.source, toolName: a.toolName, subject: a.subject, risk: a.risk, status: a.status, decidedBy: a.decidedBy, reason: a.reason, createdAt: a.createdAtMs, matchedRuleId: a.matchedRuleId ?? null, policyHash: a.policyHash ?? null });
  let prev = GENESIS, lastHash = GENESIS;
  for (let i = 0; i < approvalRows.length; i++) {
    const a = approvalRows[i], seq = i + 1;
    const rowHash = hashRow(CHAIN_ALG, orgId, seq, prev, contentApproval(a));
    await ins("approvals", {
      id: a.id, org_id: orgId, user_id: a.userId, source: a.source, tool_name: a.toolName, summary: null, subject: a.subject,
      risk: a.risk, cwd: null, session_id: null, status: a.status, decided_by: a.decidedBy, reason: a.reason,
      matched_rule_id: a.matchedRuleId, policy_hash: a.policyHash, content_ver: 2, seq, prev_hash: prev, row_hash: rowHash,
      hash_alg: CHAIN_ALG, created_at: a.createdAt, resolved_at: a.createdAt,
    });
    prev = rowHash; lastHash = rowHash; bump("approvals");
  }
  await ins("chain_heads", { org_id: orgId, head_seq: approvalRows.length, head_hash: lastHash, updated_at: new Date() });

  // ── detections (DLP) ──────────────────────────────────────────────────────────────────────────
  const secretDet = ["url_credentials", "auth_header", "aws_key", "private_key", "jwt", "api_key", "slack_token", "github_token", "google_api_key", "secret_assignment"];
  const piiDet = ["email", "credit_card", "ssn", "phone"];
  for (let i = 0; i < 40; i++) {
    const isSecret = chance(0.6);
    const detector = isSecret ? pick(secretDet) : pick(piiDet);
    await ins("detections", {
      id: "de_" + randomBytes(9).toString("hex"), org_id: orgId, ts: daysAgo(rint(0, 29)),
      source: pick(["otel:request", "otel:response"]), channel: pick(["prompt", "output"]), detector,
      action: pick(["logged", "logged", "masked", "blocked"]), count: rint(1, 4), user_email: pick(contributors).email,
      meta: { category: isSecret ? "secret" : "pii" },
    });
    bump("detections");
  }

  // ── security_findings (threats) — real rule ids + their catalog severities ────────────────────
  // ids/severities mirror platform/apps/api/src/dlp/injection.ts + security/mcp-threats.ts, so the
  // Findings table shows rules the product actually emits.
  const injRules = [
    { id: "injection.instruction_override", sev: "high" }, { id: "injection.exfil_directive", sev: "high" },
    { id: "injection.role_override", sev: "high" }, { id: "injection.system_prompt_leak", sev: "medium" },
    { id: "injection.tool_hijack", sev: "medium" },
  ];
  const mcpRules = [
    { id: "mcp.typosquat", sev: "medium" }, { id: "mcp.definition_drift", sev: "medium" },
    { id: "mcp.insecure_transport", sev: "low" }, { id: "mcp.suspicious_command", sev: "high" },
    { id: "mcp.hidden_instruction", sev: "high" },
  ];
  for (let i = 0; i < 22; i++) {
    const isInj = chance(0.6);
    const kind = isInj ? "injection" : "mcp";
    const rule = isInj ? pick(injRules) : pick(mcpRules);
    await ins("security_findings", {
      id: "sf_" + randomBytes(9).toString("hex"), org_id: orgId, ts: daysAgo(rint(0, 13)), kind,
      surface: isInj ? pick(["prompt", "output:Bash", "output:WebFetch"]) : pick(["mcp:github", "mcp:slack", "mcp:notion"]),
      rule_id: rule.id, category: kind, severity: rule.sev, count: rint(1, 3),
      user_email: pick(contributors).email, subject: isInj ? "suspicious instruction in tool output" : "unverified MCP server",
    });
    bump("security_findings");
  }

  // ── audit_logs (CHAINED) — config changes by the admin ───────────────────────────────────────
  const auditActions = [
    ["policy.rule.add", "policy_rule"], ["policy.risk", "risk_policy"], ["policy.default", "org"], ["org.plan", "org"],
    ["org.budget", "budget_policy"], ["user.capability", "user"], ["team.create", "team"], ["policy.rule.update", "policy_rule"],
    ["org.routing", "routing_policy"], ["user.team", "user"], ["policy.killswitch.arm", "kill_switch"], ["policy.killswitch.disarm", "kill_switch"],
  ];
  const auditRows = [];
  for (let i = 0; i < 18; i++) {
    const [action, resource] = pick(auditActions);
    const ts = daysAgo(rint(0, 29));
    auditRows.push({ id: randomUUID(), orgId, actorId: U.dana.id, actorUsername: U.dana.username, action, resource, detail: null, ts, tsMs: ts.getTime() });
  }
  auditRows.sort((a, b) => a.tsMs - b.tsMs);
  const contentAudit = (a) => JSON.stringify({ id: a.id, orgId: a.orgId, actorId: a.actorId ?? null, actorUsername: a.actorUsername ?? null, action: a.action ?? null, resource: a.resource ?? null, detail: a.detail === undefined ? null : a.detail, ts: a.tsMs });
  let aprev = GENESIS, alast = GENESIS;
  for (let i = 0; i < auditRows.length; i++) {
    const a = auditRows[i], seq = i + 1;
    const rowHash = hashRow(CHAIN_ALG, orgId, seq, aprev, contentAudit(a));
    await ins("audit_logs", { id: a.id, org_id: orgId, actor_id: a.actorId, actor_username: a.actorUsername, action: a.action, resource: a.resource, detail: null, ts: a.ts, seq, prev_hash: aprev, row_hash: rowHash, hash_alg: CHAIN_ALG });
    aprev = rowHash; alast = rowHash; bump("audit_logs");
  }
  await ins("audit_chain_heads", { org_id: orgId, head_seq: auditRows.length, head_hash: alast, updated_at: new Date() });

  // ── audit_bodies (forensic review) — expires_at MUST be future ────────────────────────────────
  for (let i = 0; i < 6; i++) {
    const isSecret = chance(0.5);
    const det = isSecret ? pick(secretDet) : pick(piiDet);
    await ins("audit_bodies", {
      id: "ab_" + randomBytes(9).toString("hex"), org_id: orgId, user_email: pick(contributors).email, ts: daysAgo(rint(0, 20)),
      surface: pick(["otel:request", "otel:response"]), form: "redacted", body_encrypted: "demo:redacted-body",
      detections: [{ detector: det, category: isSecret ? "secret" : "pii", count: rint(1, 3) }],
      session_id: "sess_" + randomBytes(6).toString("hex"), expires_at: new Date(NOW + 30 * DAY),
    });
    bump("audit_bodies");
  }

  // ── compliance_events (activity) ──────────────────────────────────────────────────────────────
  const compActions = [["admin_api_key_created", "api_key"], ["member_added", "member"], ["workspace_created", "workspace"], ["file_uploaded", "file"], ["skill_published", "skill"], ["member_removed", "member"], ["api_key_revoked", "api_key"]];
  for (let i = 0; i < 24; i++) {
    const [action, rtype] = pick(compActions);
    const actor = pick(contributors); // one actor → email + id stay consistent on the row
    await ins("compliance_events", { id: "ce_" + randomBytes(9).toString("hex"), org_id: orgId, external_id: "ext_" + randomBytes(8).toString("hex"), provider: "anthropic", ts: daysAgo(rint(0, 29)), actor_email: actor.email, actor_user_id: actor.id, action, resource_type: rtype, raw: {} });
    bump("compliance_events");
  }

  // ── cc_analytics_days (Claude Code analytics; powers value/roi) ────────────────────────────────
  for (const u of contributors) {
    const tier = roster.find((r) => r.key === u.key).tier;
    const activeCcDays = tier === "active" ? rint(14, 24) : rint(2, 5);
    const dayset = new Set();
    while (dayset.size < activeCcDays) dayset.add(rint(0, 44));
    for (const d of dayset) {
      const sessions = tier === "active" ? rint(2, 8) : rint(1, 2);
      const commits = rint(0, sessions * 2), prs = rint(0, Math.ceil(commits / 3));
      const acc = rint(sessions * 3, sessions * 12), rej = rint(0, sessions * 3);
      await ins("cc_analytics_days", {
        id: "cc_" + randomBytes(9).toString("hex"), org_id: orgId, provider: "anthropic", date: daysAgo(d), actor_email: u.email,
        customer_type: "enterprise", terminal_type: "vscode", num_sessions: sessions, lines_added: rint(20, 600), lines_removed: rint(5, 300),
        commits, pull_requests: prs, tool_accepted: acc, tool_rejected: rej, input_tokens: rint(10000, 200000), output_tokens: rint(4000, 90000),
        cache_read_tokens: rint(0, 50000), cache_creation_tokens: rint(0, 12000), cost_usd: Number((rnd() * 6 + 0.5).toFixed(4)), tool_actions: {}, models: {},
      });
      bump("cc_analytics_days");
    }
  }

  // ── engagement_days (adoption) — rising trend over 45 days ────────────────────────────────────
  const seats = 8;
  for (let d = 45; d >= 0; d--) {
    const ramp = (45 - d) / 45; // 0 → 1
    const mau = Math.min(seats, Math.round(4 + ramp * 4));
    const wau = Math.max(2, Math.round(mau * (0.7 + rnd() * 0.1)));
    const dau = Math.max(1, Math.round(wau * (0.5 + rnd() * 0.15)));
    await ins("engagement_days", {
      id: "en_" + randomBytes(9).toString("hex"), org_id: orgId, provider: "anthropic", date: daysAgo(d), assigned_seats: seats,
      dau, wau, mau, daily_adoption_rate: Number(((dau / seats) * 100).toFixed(2)), weekly_adoption_rate: Number(((wau / seats) * 100).toFixed(2)),
      monthly_adoption_rate: Number(((mau / seats) * 100).toFixed(2)), cowork_dau: rint(0, 2), cowork_wau: rint(1, 4), cowork_mau: rint(2, 6), pending_invites: d < 10 ? 1 : 2,
    });
    bump("engagement_days");
  }

  // ── user_activity_days (adoption per-employee) — last 10 days ─────────────────────────────────
  for (const u of contributors) {
    for (let d = 0; d < 10; d++) {
      if (chance(0.35)) continue; // not everyone every day
      await ins("user_activity_days", {
        id: "ua_" + randomBytes(9).toString("hex"), org_id: orgId, provider: "anthropic", date: daysAgo(d), actor_email: u.email, actor_user_id: u.id,
        chat_messages: rint(0, 40), chat_conversations: rint(0, 8), chat_projects: rint(0, 2), skills_used: rint(0, 4), connectors_used: rint(0, 3),
        cc_sessions: rint(0, 6), cc_commits: rint(0, 5), cc_pull_requests: rint(0, 2), cc_lines_added: rint(0, 400), cc_lines_removed: rint(0, 200),
        cowork_actions: rint(0, 3), web_searches: rint(0, 10), cost_usd: Number((rnd() * 4).toFixed(4)), meta: {},
      });
      bump("user_activity_days");
    }
  }

  // ── agent_sessions (gate coverage #3): gated + silent-gap + active ─────────────────────────────
  const mkSession = (u, { decisions, ended, silent, active }) => {
    const started = daysAgo(rint(1, 20));
    const last = active ? new Date(NOW - rint(1, 12) * 60000) : silent ? new Date(started.getTime() + 6 * 60000) : new Date(started.getTime() + rint(20, 180) * 60000);
    const sid = "sess_" + randomBytes(6).toString("hex");
    return {
      id: `${orgId}:${u.id}:${sid}`, org_id: orgId, user_id: u.id, session_id: sid, source: "claude-code", cwd: "/repo/demo",
      hook_version: "1.0.0", started_at: started, last_seen_at: last, last_decision_at: decisions ? last : null,
      decision_count: decisions, ended_at: ended ? last : null,
    };
  };
  const sessionPlan = [
    ...activeUsers.map((u) => ({ u, decisions: rint(4, 40), ended: true })), // gated + ended
    ...activeUsers.slice(0, 2).map((u) => ({ u, decisions: rint(2, 10), active: true })), // gated + active
    { u: U.gabriel, decisions: 0, ended: true, silent: true }, // silent gap (idle user's hook enrolled, never gated)
    { u: U.erik, decisions: 0, silent: true }, // silent gap (>5min, not ended)
  ];
  for (const p of sessionPlan) { await ins("agent_sessions", mkSession(p.u, p)); bump("agent_sessions"); }

  // ── done ────────────────────────────────────────────────────────────────────────────────────
  await c.query("COMMIT");
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  console.log(`\n  ✓ demo tenant seeded — org "Demo Corp" (${slug}) ${orgId}`);
  console.log("  " + "─".repeat(52));
  for (const [k, v] of Object.entries(counts).sort()) console.log(`    ${k.padEnd(22)} ${v}`);
  console.log("  " + "─".repeat(52));
  console.log(`    ${"TOTAL rows".padEnd(22)} ${total}`);
  console.log(`\n    login:  demo-admin  /  ${process.env.DEMO_ADMIN_PASSWORD ? "(your DEMO_ADMIN_PASSWORD)" : password + "   (generated — save this)"}\n`);
} catch (e) {
  await c.query("ROLLBACK").catch(() => {});
  console.error(`seed-demo: ${e.stack || e.message}`); process.exit(1);
} finally {
  await c.end().catch(() => {});
}

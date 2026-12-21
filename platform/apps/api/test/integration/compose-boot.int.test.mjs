// Regression: Mode B (docker-compose.stack.yml) never applied platform/deploy/migrate.sql. It bootstraps with
// DB_SYNC=1, and Sequelize sync() creates missing TABLES but never adds a COLUMN to an existing one. So a
// compose install upgraded in place (its Postgres volume persists) ran new models against old tables: with
// the `agent` columns added to detections / security_findings, POST /v1/dlp/event answered 500 and
// /v1/security/injection answered `recorded: 1` while persisting nothing.
//
// This boots the api service EXACTLY as compose does (its `command:`, or the image CMD when it sets none,
// run from the repo root, which is the image's /app layout) against a database left behind by an older
// image: created by sync(), then stripped of the columns this release adds. Every additive column of a
// future release is covered the same way, because the fix is to migrate on every boot.
//
// Needs CREATEDB on the TEST_DATABASE_URL role (the documented `docker run … postgres:16` user is a
// superuser). The database is uniquely named and dropped afterwards.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";
import { randomBytes, randomUUID, createHash } from "node:crypto";

const require = createRequire(import.meta.url);
const { Client } = require("pg");
const API_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ROOT = join(API_DIR, "..", "..", ".."); // the repo root = the image's WORKDIR (/app)
const BASE_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;

const dbName = "cagis_compose_" + randomBytes(6).toString("hex"); // [a-z0-9_] only: safe as an identifier
const dbUrl = (() => { const u = new URL(BASE_URL); u.pathname = "/" + dbName; return u.toString(); })();
let child = null;
let childErr = "";

async function withClient(url, fn) {
  const c = new Client({ connectionString: url });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

// The api service's block in docker-compose.stack.yml: the lines after `  api:` indented deeper than it.
function composeApiService() {
  const lines = readFileSync(join(ROOT, "docker-compose.stack.yml"), "utf8").split("\n");
  const start = lines.indexOf("  api:");
  assert.ok(start >= 0, "docker-compose.stack.yml defines the api service");
  const block = [];
  for (let i = start + 1; i < lines.length && (!lines[i].trim() || lines[i].startsWith("    ")); i++) block.push(lines[i]);
  return block.join("\n");
}

// What the api container runs: its compose `command:` (a JSON-style flow array), else the image's CMD.
function apiCommand(service) {
  const own = service.match(/^\s+command:\s*(\[.*\])\s*$/m);
  if (own) return JSON.parse(own[1]);
  const cmd = readFileSync(join(ROOT, "Dockerfile"), "utf8").match(/^CMD\s+(\[.*\])\s*$/m);
  assert.ok(cmd, "the Dockerfile has an exec-form CMD");
  return JSON.parse(cmd[1]);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

before(async () => {
  assert.ok(BASE_URL, "set TEST_DATABASE_URL (see CLAUDE.md)");
  try {
    await withClient(BASE_URL, (c) => c.query(`CREATE DATABASE ${dbName}`));
  } catch (e) {
    throw new Error(`compose-boot: cannot CREATE DATABASE (${e.message}); the TEST_DATABASE_URL role needs CREATEDB — use the postgres:16 container from CLAUDE.md`);
  }
  // An install made by an OLDER image: its schema came from sync() (DB_SYNC=1), before this release's
  // additive columns existed.
  const sync = spawnSync(process.execPath, ["-e", `require(${JSON.stringify(join(API_DIR, "dist", "main.js"))}).createApp().then((a) => a.close()).then(() => process.exit(0), (e) => { console.error(e); process.exit(1); })`], {
    env: { ...process.env, DATABASE_URL: dbUrl, DB_SYNC: "1", NODE_ENV: "test", LOG_LEVEL: "error" }, encoding: "utf8", timeout: 120_000,
  });
  assert.equal(sync.status, 0, `bootstrapping the old schema failed: ${sync.stderr.slice(-500)}`);
  await withClient(dbUrl, async (c) => {
    await c.query("ALTER TABLE detections DROP COLUMN IF EXISTS agent");
    await c.query("ALTER TABLE security_findings DROP COLUMN IF EXISTS agent");
  });
});

after(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((r) => child.once("close", r));
    child.kill("SIGTERM");
    await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  await withClient(BASE_URL, (c) => c.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`));
});

test("the compose api service upgrades an existing database on boot: new columns exist and DLP / injection records persist", { timeout: 180_000 }, async () => {
  const service = composeApiService();
  const [cmd, ...args] = apiCommand(service);
  const port = await freePort();
  const dbSync = service.match(/^\s+DB_SYNC:\s*"?([^"\s]*)"?/m)?.[1] ?? "";
  child = spawn(cmd, args, {
    cwd: ROOT,
    env: {
      ...process.env, DATABASE_URL: dbUrl, DB_SYNC: dbSync, API_PORT: String(port), API_HOST: "127.0.0.1",
      NODE_ENV: "production", SESSION_SECRET: randomBytes(32).toString("hex"), CAGIS_CHAIN_KEY: randomBytes(32).toString("hex"),
      CAGIS_DEV: "", LOG_LEVEL: "error,warn",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.resume();
  child.stderr.on("data", (d) => { childErr = (childErr + d).slice(-4000); });
  const base = `http://127.0.0.1:${port}`;

  // Up = /healthz answers (it reads the DB). A boot that exits first fails with its stderr.
  const deadline = Date.now() + 120_000;
  for (;;) {
    if (child.exitCode !== null) assert.fail(`the api exited (${child.exitCode}) before serving: ${childErr}`);
    const ok = await fetch(base + "/healthz").then((r) => r.ok, () => false);
    if (ok) break;
    if (Date.now() > deadline) assert.fail(`the api did not come up: ${childErr}`);
    await new Promise((r) => setTimeout(r, 250));
  }

  // A tenant + an agent seat with a known token, every capability on.
  const orgId = randomUUID();
  const raw = "cagis_" + randomBytes(24).toString("hex");
  await withClient(dbUrl, async (c) => {
    await c.query("INSERT INTO orgs (id,name,slug,default_effect,plan,capabilities,created_at) VALUES ($1,'ComposeBoot',$2,'ask','enterprise',$3,now())",
      [orgId, "cb-" + randomBytes(4).toString("hex"), JSON.stringify({ gate: true, dlp: true, audit: true, inventory: true })]);
    await c.query("INSERT INTO users (id,username,email,role,org_id,api_token_hash,created_at) VALUES ($1,'dev',$2,'member',$3,$4,now())",
      [randomUUID(), `dev-${randomBytes(3).toString("hex")}@int.test`, orgId, createHash("sha256").update(raw).digest("hex")]);
  });
  const post = (path, body) => fetch(base + path, {
    method: "POST", headers: { authorization: `Bearer ${raw}`, "content-type": "application/json" }, body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

  const dlp = await post("/v1/dlp/event", { source: "output", agent: "codex", dlp: [{ detector: "email", count: 2 }] });
  assert.deepEqual([dlp.status, dlp.body], [201, { ok: true, recorded: 1 }], `dlp/event: ${childErr.slice(-800)}`);
  const inj = await post("/v1/security/injection", { surface: "prompt", agent: "cursor", findings: [{ id: "injection.override", severity: "high", count: 1 }] });
  assert.deepEqual([inj.status, inj.body], [201, { ok: true, recorded: 1 }]);

  await withClient(dbUrl, async (c) => {
    const det = (await c.query("SELECT detector, count, agent FROM detections WHERE org_id=$1", [orgId])).rows;
    assert.deepEqual(det, [{ detector: "email", count: 2, agent: "codex" }], "the detection row is persisted with its agent");
    const fnd = (await c.query("SELECT rule_id, agent FROM security_findings WHERE org_id=$1", [orgId])).rows;
    assert.deepEqual(fnd, [{ rule_id: "injection.override", agent: "cursor" }], "`recorded: 1` means a row really exists");
  });
});

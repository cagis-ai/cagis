// Regression: the integration suite failed on its FIRST run against a brand-new, empty database.
// `node --test` runs every *.int.test.mjs file in its own process, each boots the app through the
// harness (DB_SYNC=1), and their concurrent Sequelize sync() calls raced on CREATE TABLE IF NOT EXISTS →
// `duplicate key value violates unique constraint "pg_type_typname_nsp_index"`. Here several harness
// instances are released at the same moment against a database this test creates empty, and every one
// must come up with a usable schema.
//
// Needs CREATEDB on the TEST_DATABASE_URL role (the documented `docker run … postgres:16` user is a
// superuser). The database is uniquely named and dropped afterwards.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

const require = createRequire(import.meta.url);
const { Client } = require("pg");
const PROBE = join(dirname(fileURLToPath(import.meta.url)), "..", "helpers", "boot-probe.mjs");
const INSTANCES = 8;
const BASE_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "postgres://cagis:cagis@127.0.0.1:55432/cagis";

const dbName = "cagis_boot_" + randomBytes(6).toString("hex"); // [a-z0-9_] only: safe as an identifier
const freshUrl = (() => { const u = new URL(BASE_URL); u.pathname = "/" + dbName; return u.toString(); })();
const children = [];

async function admin(sql) {
  const c = new Client({ connectionString: BASE_URL });
  await c.connect();
  try { await c.query(sql); } finally { await c.end(); }
}

before(async () => {
  try {
    await admin(`CREATE DATABASE ${dbName}`);
  } catch (e) {
    throw new Error(`concurrent-boot: cannot CREATE DATABASE (${e.message}); the TEST_DATABASE_URL role needs CREATEDB — use the postgres:16 container from CLAUDE.md`);
  }
});

after(async () => {
  for (const c of children) if (c.exitCode === null) c.kill("SIGKILL");
  await admin(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
});

// Spawn one probe; resolves once it has loaded the API and is waiting for "go".
function spawnProbe() {
  const child = spawn(process.execPath, [PROBE], {
    // The env the harness sets, up front, so the probe's pre-load of dist/main.js matches its boot.
    env: { ...process.env, TEST_DATABASE_URL: freshUrl, DATABASE_URL: freshUrl, DB_SYNC: "1", NODE_ENV: "test", LOG_LEVEL: "error" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  const exited = new Promise((resolve) => child.on("close", (code) => resolve(code)));
  const ready = new Promise((resolve, reject) => {
    const check = () => { if (out.includes("ready\n")) resolve(); };
    child.stdout.on("data", check);
    exited.then((code) => reject(new Error(`probe exited (${code}) before ready: ${err.slice(-500)}`)));
  });
  const result = exited.then((code) => {
    const last = out.trim().split("\n").pop();
    let verdict = null;
    try { verdict = JSON.parse(last); } catch { /* no verdict line: reported below with stderr */ }
    return { code, verdict, stderr: err.slice(-500) };
  });
  return { child, ready, result };
}

test(`${INSTANCES} harness instances booting at once against an empty database all come up`, { timeout: 180_000 }, async () => {
  const probes = Array.from({ length: INSTANCES }, spawnProbe);
  await Promise.all(probes.map((p) => p.ready));
  for (const p of probes) p.child.stdin.write("go\n"); // release them together
  const results = await Promise.all(probes.map((p) => p.result));

  const failed = results.filter((r) => r.code !== 0 || !r.verdict?.ok);
  assert.deepEqual(
    failed.map((r) => r.verdict?.error || `exit ${r.code}: ${r.stderr}`),
    [],
    `${failed.length}/${INSTANCES} concurrent boots failed`,
  );
  assert.equal(results.length, INSTANCES);
});

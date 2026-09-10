// End-to-end: `cagis config` must enable raw-body OTLP telemetry BY DEFAULT (so LLM bodies reach CAGIS
// without the Gateway), and `--no-otel` must skip it. Runs the real CLI (cagis-bin.mjs) under an isolated
// HOME against a localhost stub server that "verifies" the token. Spawned subprocess → this is a behavior
// proof, not a coverage contributor (the lib logic is unit-tested in cagis-otel-lib.test.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";

const HOOKS_DIR = dirname(fileURLToPath(import.meta.url));

// A stub CAGIS server: 200 for /v1/capabilities (verify) and /v1/inventory (register). No TLS, loopback.
function startStub() {
  const server = createServer((req, res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); }); });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}

// ASYNC spawn (not spawnSync) — the stub server shares this process's event loop, so a synchronous spawn
// would block it and deadlock the subprocess's fetch. Resolves with { code, stdout }.
function runConfig(port, home, extraArgs = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(HOOKS_DIR, "cagis-bin.mjs"), "config", "--url", `http://127.0.0.1:${port}`, "--token", "cagis_testtoken", ...extraArgs], {
      env: { ...process.env, HOME: home }, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stdout += c));
    child.on("close", (code) => resolve({ code, stdout }));
  });
}

test("cagis config enables raw-body telemetry by default", async () => {
  const { server, port } = await startStub();
  const home = mkdtempSync(join(tmpdir(), "cagis-otel-e2e-"));
  try {
    const r = await runConfig(port, home);
    assert.equal(r.code, 0, `config exited 0 (stdout: ${r.stdout})`);
    const settings = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"));
    assert.equal(settings.env.OTEL_LOG_RAW_API_BODIES, "1", "raw body export enabled by default");
    assert.equal(settings.env.OTEL_EXPORTER_OTLP_ENDPOINT, `http://127.0.0.1:${port}/v1/otlp`);
    assert.match(settings.env.OTEL_EXPORTER_OTLP_HEADERS, /Authorization=Bearer cagis_testtoken/);
  } finally { server.close(); rmSync(home, { recursive: true, force: true }); }
});

test("cagis config --no-otel skips telemetry (opt-out honored)", async () => {
  const { server, port } = await startStub();
  const home = mkdtempSync(join(tmpdir(), "cagis-otel-e2e-"));
  try {
    const r = await runConfig(port, home, ["--no-otel"]);
    assert.equal(r.code, 0, `config exited 0 (stdout: ${r.stdout})`);
    // `cagis config` alone writes settings.json ONLY for the OTEL step, so opting out leaves no file at all.
    const settingsPath = join(home, ".claude", "settings.json");
    const env = existsSync(settingsPath) ? (JSON.parse(readFileSync(settingsPath, "utf8")).env || {}) : {};
    assert.ok(!("OTEL_LOG_RAW_API_BODIES" in env), "no raw-body export when opted out");
    assert.ok(!("OTEL_EXPORTER_OTLP_ENDPOINT" in env), "no OTLP endpoint when opted out");
  } finally { server.close(); rmSync(home, { recursive: true, force: true }); }
});

test("cagis config does not clobber an existing collector (zero-egress) telemetry setup", async () => {
  const { server, port } = await startStub();
  const home = mkdtempSync(join(tmpdir(), "cagis-otel-e2e-"));
  try {
    // Pre-seed a collector setup (endpoint at localhost:4318) — the user's deliberate zero-egress choice.
    const settingsPath = join(home, ".claude", "settings.json");
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318", OTEL_LOG_RAW_API_BODIES: "1" } }));

    const r = await runConfig(port, home);
    assert.equal(r.code, 0);
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    assert.equal(settings.env.OTEL_EXPORTER_OTLP_ENDPOINT, "http://127.0.0.1:4318", "existing collector endpoint left intact");
  } finally { server.close(); rmSync(home, { recursive: true, force: true }); }
});

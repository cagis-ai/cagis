// Unit tests for cagis-otel-lib.mjs — the shared "raw-body OTLP telemetry, direct to the CAGIS server"
// env, used by BOTH `cagis otel on` and the install/config auto-enable. The whole point of this change
// (#B) is that raw LLM bodies reach CAGIS by default after install — WITHOUT the LLM Gateway — because
// OTEL_LOG_RAW_API_BODIES=1 is written automatically. These lock that contract.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { otelDirectEnv, applyOtelDirect, otelEnabled, OTEL_KEYS, OTEL_BASE_ENV } from "./cagis-otel-lib.mjs";

test("otelDirectEnv exports raw bodies to the server, no Gateway required", () => {
  const env = otelDirectEnv({ apiBase: "https://cagis.ai/api", token: "cagis_abc123" });
  assert.equal(env.OTEL_LOG_RAW_API_BODIES, "1", "raw body export is ON — the whole point");
  assert.equal(env.CLAUDE_CODE_ENABLE_TELEMETRY, "1");
  assert.equal(env.OTEL_LOGS_EXPORTER, "otlp");
  // Endpoint = <apiBase>/v1/otlp (Claude Code appends /v1/logs → /v1/otlp/v1/logs, the OTLP ingest route).
  assert.equal(env.OTEL_EXPORTER_OTLP_ENDPOINT, "https://cagis.ai/api/v1/otlp");
  // The agent token authenticates the OTLP stream — this is what makes it work independently of the Gateway.
  assert.equal(env.OTEL_EXPORTER_OTLP_HEADERS, "Authorization=Bearer cagis_abc123");
});

test("otelDirectEnv trims a trailing slash on the apiBase", () => {
  const env = otelDirectEnv({ apiBase: "https://cagis.ai/api/", token: "t" });
  assert.equal(env.OTEL_EXPORTER_OTLP_ENDPOINT, "https://cagis.ai/api/v1/otlp");
});

test("OTEL_KEYS covers every key otelDirectEnv writes (so `off` removes them all)", () => {
  for (const k of Object.keys(otelDirectEnv({ apiBase: "x", token: "y" }))) {
    assert.ok(OTEL_KEYS.includes(k), `${k} must be in OTEL_KEYS`);
  }
  assert.ok(OTEL_KEYS.includes("OTEL_LOG_RAW_API_BODIES"));
  assert.equal(OTEL_BASE_ENV.OTEL_LOG_RAW_API_BODIES, "1");
});

function tmpSettings(contents) {
  const dir = mkdtempSync(join(tmpdir(), "cagis-otel-"));
  const p = join(dir, "settings.json");
  if (contents !== undefined) writeFileSync(p, contents);
  return { dir, p };
}

test("applyOtelDirect merges the OTEL env, preserving existing settings + env keys", () => {
  const { dir, p } = tmpSettings(JSON.stringify({ hooks: { X: 1 }, env: { FOO: "bar" } }));
  try {
    applyOtelDirect(p, { apiBase: "https://cagis.ai/api", token: "cagis_z" });
    const s = JSON.parse(readFileSync(p, "utf8"));
    assert.deepEqual(s.hooks, { X: 1 }, "unrelated settings preserved");
    assert.equal(s.env.FOO, "bar", "unrelated env preserved");
    assert.equal(s.env.OTEL_LOG_RAW_API_BODIES, "1", "raw body export written");
    assert.equal(s.env.OTEL_EXPORTER_OTLP_ENDPOINT, "https://cagis.ai/api/v1/otlp");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("applyOtelDirect backs up an existing settings.json once", () => {
  const { dir, p } = tmpSettings(JSON.stringify({ env: {} }));
  try {
    applyOtelDirect(p, { apiBase: "https://s/api", token: "t" });
    assert.ok(existsSync(p + ".cagis-otel.bak"), "backup created");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("applyOtelDirect creates settings.json when none exists", () => {
  const { dir, p } = tmpSettings(undefined); // no file
  try {
    applyOtelDirect(p, { apiBase: "https://s/api", token: "t" });
    assert.ok(existsSync(p));
    assert.equal(JSON.parse(readFileSync(p, "utf8")).env.OTEL_LOG_RAW_API_BODIES, "1");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("otelEnabled detects whether an OTLP endpoint is already configured (guards auto-enable)", () => {
  assert.equal(otelEnabled({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318" } }), true, "a collector setup counts as enabled — auto-enable must not clobber it");
  assert.equal(otelEnabled({ env: {} }), false);
  assert.equal(otelEnabled({}), false);
  assert.equal(otelEnabled(null), false);
});

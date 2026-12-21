import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const V1 = join(HERE, "v1");
const load = (f) => JSON.parse(readFileSync(join(V1, f), "utf8"));

test("every v1 schema file is valid JSON with the required meta keys", () => {
  const files = readdirSync(V1).filter((f) => f.endsWith(".json"));
  assert.ok(files.length >= 4, `expected >=4 schema files, found ${files.length}`);
  for (const f of files) {
    const s = load(f);
    assert.equal(s.$schema, "https://json-schema.org/draft/2020-12/schema", `${f}: $schema`);
    assert.ok(s.$id && s.title && s.type === "object", `${f}: missing $id/title/type`);
  }
});

// The enums are a LIVE contract with the code, not stale docs: every value the detectors/threats
// actually emit must be declared, or the schema would silently under-describe real payloads.
const distinctFromCode = (path, key) => {
  const text = readFileSync(join(ROOT, path), "utf8");
  return new Set([...text.matchAll(new RegExp(`${key}:\\s*"(\\w+)"`, "g"))].map((m) => m[1]));
};

test("threat-hit severity enum covers every severity used in threats.mjs", () => {
  const enumSev = new Set(load("threat-hit.json").properties.severity.enum);
  const codeSev = distinctFromCode("plugin/hooks/threats.mjs", "severity");
  assert.ok(codeSev.size >= 3, `parsed ${codeSev.size} severities from threats.mjs`);
  for (const s of codeSev) assert.ok(enumSev.has(s), `severity "${s}" used in threats.mjs but missing from threat-hit.json enum`);
});

test("dlp-finding category enum covers every category used in detectors.mjs", () => {
  const enumCat = new Set(load("dlp-finding.json").properties.category.enum);
  const codeCat = distinctFromCode("plugin/hooks/detectors.mjs", "category");
  assert.ok(codeCat.size >= 2, `parsed ${codeCat.size} categories from detectors.mjs`);
  for (const c of codeCat) assert.ok(enumCat.has(c), `category "${c}" used in detectors.mjs but missing from dlp-finding.json enum`);
});

test("governance-request required + risk enum are the meaningful contract", () => {
  const s = load("governance-request.json");
  assert.deepEqual(s.required, ["source", "toolName"]);
  assert.deepEqual(s.properties.risk.enum, ["low", "medium", "high"]);
  const example = { source: "codex", toolName: "Bash", subject: "ls -la", risk: "low" };
  for (const r of s.required) assert.ok(r in example, `example missing required "${r}"`);
  assert.ok(s.properties.risk.enum.includes(example.risk));
});

test("governance-decision declares the three outcomes adapters enforce", () => {
  assert.deepEqual(load("governance-decision.json").properties.decision.enum, ["allow", "deny", "ask"]);
});

// `source` is a CLOSED vocabulary: the server normalises whatever an adapter sends to one of AGENT_IDS
// (platform/apps/api/src/common/agent-source.ts). The schema enum must list exactly those ids, in order,
// so the published contract and the server can't drift. Parsed from the TS source (no build needed).
const agentIdsFromServer = () => {
  const text = readFileSync(join(ROOT, "platform/apps/api/src/common/agent-source.ts"), "utf8");
  const m = text.match(/export const AGENT_IDS\s*=\s*\[([\s\S]*?)\]\s*as const/);
  assert.ok(m, "AGENT_IDS array literal not found in agent-source.ts");
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
};

test("governance-request source enum is exactly the server's AGENT_IDS (closed vocabulary)", () => {
  const ids = agentIdsFromServer();
  assert.ok(ids.length >= 15 && ids.includes("claude-code") && ids.includes("other"), `parsed ${ids.length} ids`);
  const src = load("governance-request.json").properties.source;
  assert.deepEqual(src.enum, ids);
  for (const ex of src.examples || []) assert.ok(ids.includes(ex), `example "${ex}" is not an agent id`);
});

test("governance-request no longer points adapters at the removed /v1/approvals endpoint", () => {
  const raw = readFileSync(join(V1, "governance-request.json"), "utf8");
  assert.ok(!raw.includes("/v1/approvals"), "stale /v1/approvals reference");
});

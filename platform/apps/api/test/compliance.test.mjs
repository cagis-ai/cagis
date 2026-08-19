// Coverage-map well-formedness — runs on `node --test` against dist/. Guards the framework crosswalk
// authoring: every control's evidenceKey must be a count the service computes, and every framework
// clause key must be a real FrameworkId. Catches typos that would silently show 0 evidence / drop clauses.
import { test } from "node:test";
import assert from "node:assert/strict";
import { COVERAGE, FRAMEWORKS } from "../dist/compliance/coverage-map.js";

// Keep in sync with ComplianceService.counts() keys.
const EVIDENCE_KEYS = new Set(["decisions", "policyRules", "detections", "auditLogs", "devices", "users", "usageEvents", "injectionFindings", "mcpFindings", "chainedDecisions"]);
const FW_IDS = new Set(FRAMEWORKS.map((f) => f.id));

test("frameworks include the AI/agent-specific ones", () => {
  for (const id of ["soc2", "iso27001", "gdpr", "hipaa", "owasp_agentic", "nist_ai_rmf", "eu_ai_act"]) {
    assert.ok(FW_IDS.has(id), `missing framework ${id}`);
  }
});

test("every control has a valid evidenceKey and only valid framework ids", () => {
  const ids = new Set();
  for (const c of COVERAGE) {
    assert.ok(!ids.has(c.id), `duplicate control id ${c.id}`); ids.add(c.id);
    assert.ok(EVIDENCE_KEYS.has(c.evidenceKey), `${c.id}: unknown evidenceKey "${c.evidenceKey}"`);
    assert.ok(c.link && c.control && c.description, `${c.id}: missing display fields`);
    for (const fw of Object.keys(c.frameworks)) {
      assert.ok(FW_IDS.has(fw), `${c.id}: unknown framework "${fw}"`);
      assert.ok(Array.isArray(c.frameworks[fw]), `${c.id}.${fw} not an array`);
    }
  }
});

test("the newly-shipped capabilities are represented as controls", () => {
  const ids = new Set(COVERAGE.map((c) => c.id));
  for (const id of ["injection-defense", "mcp-supply-chain", "emergency-stop", "tamper-evident-audit"]) {
    assert.ok(ids.has(id), `missing control ${id}`);
  }
});

test("the agent-specific frameworks actually have mapped clauses", () => {
  for (const fw of ["owasp_agentic", "nist_ai_rmf", "eu_ai_act"]) {
    const mapped = COVERAGE.reduce((n, c) => n + (c.frameworks[fw]?.length || 0), 0);
    assert.ok(mapped >= 5, `${fw} maps too few clauses (${mapped})`);
  }
});

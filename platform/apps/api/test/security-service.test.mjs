// Unit tests for SecurityService (prompt-injection / MCP / integrity findings) against the COMPILED service
// (dist/) with a mocked SecurityFinding model + webhooks. Focus: rows are bounded metadata, the reporting
// agent id is stored in its own `agent` column (never overloading `surface`), the webhook carries it, and
// the list/facets stay org-scoped.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { SecurityService } = require("../dist/security/security.service.js");

function mk({ bulkThrows = false, rows = [], recent = [], facet = {} } = {}) {
  const created = [];
  const delivered = [];
  const queries = [];
  const findings = {
    bulkCreate: async (r) => { if (bulkThrows) throw new Error("db down"); created.push(...r); },
    findAndCountAll: async (arg) => { queries.push({ op: "page", ...arg }); return { rows: rows.map((r) => ({ toJSON: () => r })), count: rows.length }; },
    findAll: async (arg) => {
      queries.push({ op: "all", ...arg });
      if (arg.group) return (facet[arg.attributes[0]] || []).map((v) => ({ [arg.attributes[0]]: v }));
      return recent;
    },
  };
  const webhooks = { deliver: async (...a) => { delivered.push(a); } };
  return { svc: new SecurityService(findings, webhooks), created, delivered, queries };
}

const F = (id, severity, extra = {}) => ({ id, severity, count: 2, ...extra });

test("record: stores the agent id on every row and in the webhook payload", async () => {
  const { svc, created, delivered } = mk();
  const n = await svc.record("o1", "injection", "prompt", "a@x", [F("injection.override", "high"), F("injection.exfil", "medium")], null, "codex");
  assert.equal(n, 2);
  assert.equal(created.length, 2);
  for (const r of created) {
    assert.equal(r.agent, "codex");
    assert.equal(r.surface, "prompt", "surface stays the surface — the agent has its own column");
    assert.equal(r.orgId, "o1");
  }
  assert.equal(delivered.length, 1);
  const [org, evt, payload] = delivered[0];
  assert.equal(org, "o1");
  assert.equal(evt, "injection.detected");
  assert.equal(payload.agent, "codex");
  assert.equal(payload.severity, "high", "worst severity summarised");
});

test("record: no agent (e.g. MCP findings raised during inventory ingest) → agent null, payload has no agent key", async () => {
  const { svc, created, delivered } = mk();
  await svc.record("o1", "mcp", "mcp:github", "a@x", [F("mcp.typosquat", "critical")], "github");
  assert.equal(created[0].agent, null);
  assert.equal(created[0].subject, "github");
  const [, evt, payload] = delivered[0];
  assert.equal(evt, "mcp.threat_detected");
  assert.equal("agent" in payload, false);
});

test("record: bounds every field and defaults unknown severities", async () => {
  const { svc, created } = mk();
  await svc.record("o1", "integrity", "S".repeat(500), null, [{ id: "R".repeat(500), severity: "apocalyptic", category: "C".repeat(100), count: "nan" }], "J".repeat(500), "cursor");
  const r = created[0];
  assert.equal(r.surface.length, 200);
  assert.equal(r.ruleId.length, 120);
  assert.equal(r.category.length, 40);
  assert.equal(r.severity, "medium");
  assert.equal(r.count, 1);
  assert.equal(r.subject.length, 200);
  assert.equal(r.userEmail, null);
});

test("record: kinds without a webhook event persist rows but emit nothing", async () => {
  const { svc, created, delivered } = mk();
  await svc.record("o1", "integrity", "skill:x", null, [F("integrity.drift", "low")]);
  assert.equal(created.length, 1);
  assert.equal(delivered.length, 0);
});

test("record: empty / missing input records nothing", async () => {
  const { svc, created } = mk();
  assert.equal(await svc.record("", "injection", "prompt", null, [F("injection.x", "low")]), 0);
  assert.equal(await svc.record("o1", "injection", "prompt", null, []), 0);
  assert.equal(await svc.record("o1", "injection", "prompt", null, null), 0);
  assert.equal(created.length, 0);
});

test("record: a DB failure is swallowed (best-effort path) and the webhook still fires", async () => {
  const { svc, delivered } = mk({ bulkThrows: true });
  const n = await svc.record("o1", "injection", "prompt", null, [F("injection.x", "low")], null, "gemini-cli");
  assert.equal(n, 1);
  assert.equal(delivered.length, 1);
});

test("list: org-scoped filters, clamped paging, 7-day summary and facets", async () => {
  const rows = [{ id: "f1", kind: "injection", agent: "codex" }];
  const recent = [{ kind: "injection", severity: "high" }, { kind: "mcp", severity: "critical" }, { kind: "integrity", severity: "low" }];
  const facet = { kind: ["mcp", "injection", null], severity: ["high"], surface: ["prompt"], userEmail: ["a@x"] };
  const { svc, queries } = mk({ rows, recent, facet });
  const out = await svc.list("o1", { page: "0", pageSize: "9999", kind: "injection", severity: "high", surface: "prompt", employee: "a@x" });
  const page = queries.find((q) => q.op === "page");
  assert.equal(page.where.orgId, "o1");
  assert.equal(page.where.kind, "injection");
  assert.equal(page.where.severity, "high");
  assert.equal(page.where.surface, "prompt");
  assert.equal(page.where.userEmail, "a@x");
  assert.equal(page.limit, 200);
  assert.equal(page.offset, 0);
  assert.equal(out.rows[0].agent, "codex", "rows expose the agent column");
  assert.deepEqual(out.summary7d, { injection: 1, mcp: 1, high: 2 });
  assert.deepEqual(out.facets.kinds, ["injection", "mcp"]);
  for (const q of queries.filter((x) => x.op === "all")) assert.equal(q.where.orgId, "o1", "facets + summary are org-scoped");
});

test("list: defaults (no filters) page 1 / 25", async () => {
  const { svc, queries } = mk();
  const out = await svc.list("o1");
  const page = queries.find((q) => q.op === "page");
  assert.deepEqual(Object.keys(page.where), ["orgId"]);
  assert.equal(page.limit, 25);
  assert.equal(out.page, 1);
});

// Unit tests for ApprovalsController (GET /approvals, /approvals/verify, /approvals/checkpoint) against the
// COMPILED controller (dist/) with a mocked ApprovalsService. Focus: tenancy scoping (members pinned to
// their own rows, admins to their org) and the allow-listed agent filter (?source=), which must reject an
// unknown value with an actionable 400 instead of silently widening or narrowing the view.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { ApprovalsController } = require("../dist/approvals/approvals.controller.js");
const { AGENT_IDS } = require("../dist/common/agent-source.js");

const admin = { role: "tenant_admin", orgId: "org1", sub: "u1", username: "admin" };
const member = { role: "member", orgId: "org1", sub: "u2", username: "bob" };
const superAdmin = { role: "super_admin", orgId: null, sub: "s1", username: "root" };

function mk() {
  const calls = { list: [], verify: [], checkpoint: [] };
  const svc = {
    list: async (f) => { calls.list.push(f); return { rows: [], total: 0 }; },
    verifyChain: async (org, opts) => { calls.verify.push({ org, opts }); return { ok: true }; },
    checkpoint: async (org) => { calls.checkpoint.push(org); return { orgId: org }; },
  };
  return { c: new ApprovalsController(svc), calls };
}

// list(req, org, status, from, to, employee, q, risk, tool, page, pageSize, source)
const list = async (c, user, { org, status, from, to, employee, q, risk, tool, page, pageSize, source } = {}) =>
  c.list({ user }, org, status, from, to, employee, q, risk, tool, page, pageSize, source);

test("list: admin is scoped to their own org; filters pass through; no source → null filter", async () => {
  const { c, calls } = mk();
  await list(c, admin, { org: "someone-elses-org", status: "deny", risk: "high", tool: "Bash", employee: "ali", page: "2", pageSize: "10" });
  const f = calls.list[0];
  assert.equal(f.orgId, "org1", "a tenant admin can't target another org");
  assert.equal(f.status, "deny");
  assert.equal(f.risk, "high");
  assert.equal(f.tool, "Bash");
  assert.equal(f.employee, "ali");
  assert.equal(f.page, 2);
  assert.equal(f.pageSize, 10);
  assert.equal(f.source, null);
});

test("list: an unknown status becomes 'all'; paging defaults apply", async () => {
  const { c, calls } = mk();
  await list(c, admin, { status: "bogus" });
  assert.equal(calls.list[0].status, "all");
  assert.equal(calls.list[0].page, 1);
  assert.equal(calls.list[0].pageSize, 25);
});

test("list: member sees only their own rows (employee filter ignored, org never used)", async () => {
  const { c, calls } = mk();
  await list(c, member, { employee: "someone", org: "other-org", source: "codex" });
  const f = calls.list[0];
  assert.equal(f.userId, "u2");
  assert.equal(f.orgId, undefined);
  assert.equal(f.employee, undefined);
  assert.equal(f.source, "codex");
});

test("list: super admin targets ?org=; without one (and no home org) → 400 org required", async () => {
  const { c, calls } = mk();
  await list(c, superAdmin, { org: "org9" });
  assert.equal(calls.list[0].orgId, "org9");
  await assert.rejects(() => list(c, superAdmin, {}), (e) => e.getStatus() === 400 && /org required/.test(e.message));
});

test("list: ?source= accepts a canonical id or alias (case-insensitive) and passes the canonical id", async () => {
  const { c, calls } = mk();
  await list(c, admin, { source: "cursor" });
  await list(c, admin, { source: " Gemini " });
  await list(c, admin, { source: "CLAUDE" });
  await list(c, admin, { source: "other" });
  await list(c, admin, { source: "" });
  assert.deepEqual(calls.list.map((f) => f.source), ["cursor", "gemini-cli", "claude-code", "other", null]);
});

test("list: an unknown ?source= → 400 naming every valid id; the service is never called", async () => {
  const { c, calls } = mk();
  for (const bad of ["bogus", "opencode", "x".repeat(300), ["cursor", "codex"]]) {
    await assert.rejects(() => list(c, admin, { source: bad }), (e) => {
      assert.equal(e.getStatus(), 400);
      const body = e.getResponse();
      assert.equal(body.code, "invalid_source");
      assert.match(body.message, /source/);
      for (const id of AGENT_IDS) assert.ok(body.message.includes(id), `message lists ${id}`);
      assert.deepEqual(body.validSources, [...AGENT_IDS]);
      assert.ok(!JSON.stringify(body).includes("x".repeat(100)), "the rejected value is not echoed back");
      return true;
    });
  }
  // a member gets the same validation (no leak of a different code path)
  await assert.rejects(() => list(c, member, { source: "bogus" }), (e) => e.getStatus() === 400);
  assert.equal(calls.list.length, 0);
});

test("verify: members are forbidden; admins verify their org; a checkpoint is forwarded only when complete", async () => {
  const { c, calls } = mk();
  await assert.rejects(async () => c.verify({ user: member }), (e) => e.getStatus() === 403);
  await c.verify({ user: admin }, "ignored", "5", "abc");
  assert.deepEqual(calls.verify[0], { org: "org1", opts: { sinceSeq: 5, sinceHash: "abc" } });
  await c.verify({ user: admin }, undefined, "5", undefined);
  assert.deepEqual(calls.verify[1].opts, {});
  await assert.rejects(async () => c.verify({ user: superAdmin }), (e) => e.getStatus() === 400);
});

test("checkpoint: members are forbidden; admins get their org's head; super admin needs ?org=", async () => {
  const { c, calls } = mk();
  await assert.rejects(async () => c.checkpoint({ user: member }), (e) => e.getStatus() === 403);
  await c.checkpoint({ user: admin });
  assert.deepEqual(calls.checkpoint, ["org1"]);
  await assert.rejects(async () => c.checkpoint({ user: superAdmin }), (e) => e.getStatus() === 400);
});

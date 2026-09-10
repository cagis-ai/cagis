// Integration test — the `risk` and `tool` filters on GET /approvals, added so the security-overview
// drill-downs can open the underlying rows behind a tile (e.g. "High-risk actions", "Most-blocked
// tools"). Boots the real app; seeds approvals rows directly.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { startTestApp, seedOrgAdmin, api } from "../helpers/harness.mjs";

let ctx;
before(async () => { ctx = await startTestApp(); });
after(async () => { await ctx?.close(); });

async function seedApproval(orgId, { tool, risk, status }) {
  await ctx.seq.query(
    "INSERT INTO approvals (id,org_id,tool_name,risk,status,subject,created_at) VALUES (:id,:o,:t,:r,:s,:subj,now())",
    { replacements: { id: "apr_" + randomBytes(8).toString("hex"), o: orgId, t: tool, r: risk, s: status, subj: `${tool} action` } },
  );
}

test("GET /approvals filters by risk and by tool (for the tile drill-downs)", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  await seedApproval(orgId, { tool: "Bash", risk: "high", status: "deny" });
  await seedApproval(orgId, { tool: "Bash", risk: "medium", status: "ask" });
  await seedApproval(orgId, { tool: "Write", risk: "low", status: "allow" });
  await seedApproval(orgId, { tool: "Write", risk: "high", status: "deny" });

  const risk = await api(ctx, "/approvals?risk=high", { token: adminToken });
  assert.equal(risk.status, 200);
  assert.equal(risk.body.total, 2, "two high-risk rows");
  assert.ok(risk.body.rows.every((r) => r.risk === "high"));

  const tool = await api(ctx, "/approvals?tool=Bash", { token: adminToken });
  assert.equal(tool.body.total, 2, "two Bash rows");
  assert.ok(tool.body.rows.every((r) => (r.toolName || r.tool) === "Bash"));

  const both = await api(ctx, "/approvals?risk=high&tool=Bash", { token: adminToken });
  assert.equal(both.body.total, 1, "one high-risk Bash row");

  // The tab counts also honour the filters (so a drill-down's header count matches).
  assert.equal(both.body.counts.deny, 1);
});

test("an invalid risk value is ignored (never widens or errors)", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  await seedApproval(orgId, { tool: "Bash", risk: "high", status: "deny" });
  await seedApproval(orgId, { tool: "Write", risk: "low", status: "allow" });
  const r = await api(ctx, "/approvals?risk=DROP%20TABLE", { token: adminToken });
  assert.equal(r.status, 200);
  assert.equal(r.body.total, 2, "a bogus risk is dropped, not applied as a literal");
});

test("the risk/tool filters stay org-scoped", async () => {
  const a = await seedOrgAdmin(ctx);
  const b = await seedOrgAdmin(ctx);
  await seedApproval(a.orgId, { tool: "Bash", risk: "high", status: "deny" });
  await seedApproval(b.orgId, { tool: "Bash", risk: "high", status: "deny" });
  const r = await api(ctx, "/approvals?risk=high&tool=Bash", { token: a.adminToken });
  assert.equal(r.body.total, 1, "org A sees only its own high-risk Bash row");
});

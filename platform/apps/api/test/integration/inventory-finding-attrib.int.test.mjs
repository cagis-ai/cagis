// Integration test — security findings raised during inventory ingest (MCP threats, content-integrity
// drift) must be attributed to the REPORTING agent, not "—". The hook body carries no userEmail, so the
// finding was being recorded with a null user_email; the threats page then showed "—". The fix threads the
// authenticated reporter (req.agent.username) into ingest → record. Boots the real app.
//
// Run: from platform/apps/api, app built + test DB up —
//   TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis node --test test/integration/inventory-finding-attrib.int.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { startTestApp, seedOrgAdmin } from "../helpers/harness.mjs";

let ctx;
before(async () => { ctx = await startTestApp(); });
after(async () => { await ctx?.close(); });
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

async function seedAgent(orgId, key) {
  const id = randomUUID();
  const raw = "cagis_" + randomBytes(24).toString("hex");
  await ctx.seq.query(
    "INSERT INTO users (id,username,email,role,org_id,api_token_hash,created_at) VALUES (:id,:u,:e,'member',:o,:h,now())",
    { replacements: { id, u: key, e: `${key}@int.test`, o: orgId, h: sha256(raw) } },
  );
  return { id, username: key, agentToken: raw };
}
const agentPost = (path, tok, body) =>
  fetch(ctx.url + path, { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" }, body: JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
const invBody = (sha) => ({ device: { hostname: "dev-host" }, assets: [{ type: "skill", name: "sdlc-test-gen", meta: { sha } }] });

// record() is fire-and-forget (not awaited by ingest), so the finding lands just after the POST returns.
async function waitForDrift(orgId, tries = 40) {
  for (let i = 0; i < tries; i++) {
    const [rows] = await ctx.seq.query(
      "SELECT user_email FROM security_findings WHERE org_id=:o AND rule_id='asset.content_drift'",
      { replacements: { o: orgId } },
    );
    if (rows.length) return rows;
    await new Promise((r) => setTimeout(r, 50));
  }
  return [];
}

test("content-drift finding is attributed to the reporting agent, not '—'", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const agent = await seedAgent(orgId, "driftdev");

  // First sight establishes the SHA baseline (no drift finding). Second sight with a CHANGED sha → drift.
  assert.equal((await agentPost("/v1/inventory", agent.agentToken, invBody("sha-v1"))).status, 201);
  assert.equal((await agentPost("/v1/inventory", agent.agentToken, invBody("sha-v2"))).status, 201);

  const rows = await waitForDrift(orgId);
  assert.equal(rows.length, 1, "one content_drift finding recorded");
  assert.equal(rows[0].user_email, "driftdev", "attributed to the reporting agent (was null → '—' before the fix)");
});

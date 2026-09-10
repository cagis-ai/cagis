// Integration test — transcript-based forensic capture (the DESKTOP-APP path). A Stop hook POSTs the turn's
// prompt + assistant response to /v1/forensic/transcript; the server redacts + retains per the Capture policy,
// labels them transcript:request / transcript:response, and dedups by ext_id (sessionId:messageUuid) so a
// re-fired Stop is idempotent. Gated on the forensics capability. Boots the real app.
//
// Run: from platform/apps/api, app built + test DB up —
//   TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis node --test test/integration/forensic-transcript.int.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { startTestApp, seedOrgAdmin } from "../helpers/harness.mjs";

let ctx;
before(async () => { ctx = await startTestApp(); });
after(async () => { await ctx?.close(); });
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

async function seedAgent(orgId, key, caps = null) {
  const id = randomUUID();
  const raw = "cagis_" + randomBytes(24).toString("hex");
  await ctx.seq.query(
    "INSERT INTO users (id,username,email,role,org_id,api_token_hash,capabilities,created_at) VALUES (:id,:u,:e,'member',:o,:h,:c,now())",
    { replacements: { id, u: key, e: `${key}@int.test`, o: orgId, h: sha256(raw), c: caps ? JSON.stringify(caps) : null } },
  );
  return { id, username: key, agentToken: raw };
}
const post = (path, tok, body) =>
  fetch(ctx.url + path, { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" }, body: JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
const setModeAll = (orgId) => ctx.seq.query("UPDATE orgs SET forensics_policy='{\"mode\":\"all\"}' WHERE id=:o", { replacements: { o: orgId } });
const bodies = async (orgId) => {
  const [rows] = await ctx.seq.query("SELECT surface, ext_id FROM audit_bodies WHERE org_id=:o ORDER BY surface", { replacements: { o: orgId } });
  return rows;
};

test("Capture=All: stores request + response, labeled transcript:*, and dedups a re-sent turn", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const agent = await seedAgent(orgId, "tagent");
  await setModeAll(orgId);
  const payload = { sessionId: "sessA", records: [
    { kind: "request", text: "deploy the payments service", uuid: "u1" },
    { kind: "response", text: "done, deployed to prod", uuid: "a1" },
  ] };
  assert.equal((await post("/v1/forensic/transcript", agent.agentToken, payload)).status, 201);
  let rows = await bodies(orgId);
  assert.deepEqual(rows.map((r) => r.surface), ["transcript:request", "transcript:response"]);
  assert.deepEqual(rows.map((r) => r.ext_id).sort(), ["sessA:a1", "sessA:u1"]);

  // Re-send the SAME turn (Stop can re-fire) → dedup by ext_id, still exactly 2 rows.
  assert.equal((await post("/v1/forensic/transcript", agent.agentToken, payload)).status, 201);
  rows = await bodies(orgId);
  assert.equal(rows.length, 2, "same-uuid records deduped, not double-stored");
});

test("flagged mode: retains only the record carrying a detection", async () => {
  const { orgId } = await seedOrgAdmin(ctx); // default forensics_policy is NULL → flagged
  const agent = await seedAgent(orgId, "fagent");
  const res = await post("/v1/forensic/transcript", agent.agentToken, { sessionId: "sB", records: [
    { kind: "request", text: "just a normal prompt, nothing sensitive", uuid: "u1" },
    { kind: "response", text: "sure — your key is AKIAIOSFODNN7EXAMPLE", uuid: "a1" },
  ] });
  assert.equal(res.status, 201);
  assert.deepEqual((await bodies(orgId)).map((r) => r.surface), ["transcript:response"], "only the flagged record retained");
});

test("no-op when the forensics capability is OFF (scan-and-discard tier)", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const agent = await seedAgent(orgId, "noforensics", { forensics: false });
  await setModeAll(orgId);
  const res = await post("/v1/forensic/transcript", agent.agentToken, { sessionId: "sC", records: [{ kind: "request", text: "hello", uuid: "u1" }] });
  assert.equal(res.status, 201);
  assert.equal((await bodies(orgId)).length, 0, "forensics-off tier retains nothing");
});

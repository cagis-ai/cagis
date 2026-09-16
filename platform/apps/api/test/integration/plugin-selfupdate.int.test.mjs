// Integration — the server side of signed self-update. The API only SERVES pre-signed artifacts dropped in
// CAGIS_UPDATE_DIR (produced offline at release); it never signs. /v1/plugin/manifest returns the manifest
// JSON; /v1/plugin/bundle returns the bundle BYTE-FOR-BYTE (the client hashes those exact bytes), so the
// server must not parse+re-serialize it. Both are behind the agent token. Boots the real app.
//
// Run: from platform/apps/api, app built + test DB up —
//   TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis node --test test/integration/plugin-selfupdate.int.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestApp, seedOrgAdmin } from "../helpers/harness.mjs";

let ctx, updateDir;
before(async () => { ctx = await startTestApp(); });
after(async () => { await ctx?.close(); if (updateDir) rmSync(updateDir, { recursive: true, force: true }); });
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

async function seedAgent(orgId, key) {
  const raw = "cagis_" + randomBytes(24).toString("hex");
  await ctx.seq.query("INSERT INTO users (id,username,email,role,org_id,api_token_hash,created_at) VALUES (:id,:u,:e,'member',:o,:h,now())",
    { replacements: { id: randomUUID(), u: key, e: `${key}@int.test`, o: orgId, h: sha256(Buffer.from(raw)) } });
  return raw;
}
const post = (path, tok) => fetch(ctx.url + path, { method: "POST", headers: tok ? { authorization: `Bearer ${tok}` } : {} });

test("serves the signed manifest and the bundle BYTE-FOR-BYTE (no re-serialization)", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const agent = await seedAgent(orgId, "uagent");
  updateDir = mkdtempSync(join(tmpdir(), "cagis-upd-"));
  // Distinctive spacing so a re-serialize would change the bytes (and break the hash).
  const bundleBytes = Buffer.from('{ "files": {"cagis.mjs":"export const x=1;\\n"} }\n', "utf8");
  const manifest = { v: 1, version: "2.3.4", sha256: sha256(bundleBytes), sig: "AAAA" };
  writeFileSync(join(updateDir, "bundle.json"), bundleBytes);
  writeFileSync(join(updateDir, "manifest.json"), JSON.stringify(manifest));
  process.env.CAGIS_UPDATE_DIR = updateDir;

  const m = await post("/v1/plugin/manifest", agent).then((r) => r.json());
  assert.equal(m.version, "2.3.4");
  assert.equal(m.sha256, manifest.sha256);

  const bRes = await post("/v1/plugin/bundle", agent);
  assert.ok(bRes.ok, `bundle status ${bRes.status}`);
  const got = Buffer.from(await bRes.arrayBuffer());
  assert.ok(got.equals(bundleBytes), "bundle served byte-for-byte");
  assert.equal(sha256(got), manifest.sha256, "hash of the served bytes matches the manifest");
});

test("no CAGIS_UPDATE_DIR → empty manifest and a 404 bundle (no update available)", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const agent = await seedAgent(orgId, "uagent2");
  delete process.env.CAGIS_UPDATE_DIR;
  assert.deepEqual(await post("/v1/plugin/manifest", agent).then((r) => r.json()), {});
  assert.equal((await post("/v1/plugin/bundle", agent)).status, 404);
});

test("update endpoints require the agent token", async () => {
  assert.equal((await post("/v1/plugin/manifest", null)).status, 401);
  assert.equal((await post("/v1/plugin/bundle", null)).status, 401);
});

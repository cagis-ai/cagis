// Inventory must attribute a device (and asset) to its USER. Devices are ingested with the agent token's
// userId, but the hook doesn't send a device email — so the "User" column must resolve from userId, not
// only from the (absent) userEmail. Integration test: real DB + the real InventoryService.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { startTestApp, seedOrgAdmin } from "../helpers/harness.mjs";

const require = createRequire(import.meta.url);
const API_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { InventoryService } = require(join(API_DIR, "dist", "inventory", "inventory.service.js"));

let ctx;
before(async () => { ctx = await startTestApp(); });
after(async () => { await ctx?.close(); });

test("a device is attributed to its user via the token's userId — even with no device.userEmail", async () => {
  const { orgId, adminId } = await seedOrgAdmin(ctx); // creates user 'admin'
  const inv = ctx.app.get(InventoryService);
  // Ingest exactly as the SessionStart hook does: authenticated user (userId), NO device.userEmail.
  await inv.ingest(orgId, adminId, {
    device: { hostname: "Kandakatlas-MacBook-Pro.local", os: "darwin", osVersion: "24.6.0" },
    assets: [{ type: "skill", name: "pptx" }],
  });

  const devices = await inv.listDevices(orgId);
  const dev = devices.find((d) => d.hostname === "Kandakatlas-MacBook-Pro.local");
  assert.ok(dev, "device was ingested");
  assert.equal(dev.userName, "admin", "the User column resolves via the token's userId, not the absent email");

  // Same for the asset owner.
  const assets = await inv.listAssets(orgId);
  const asset = assets.find((a) => a.name === "pptx");
  assert.ok(asset, "asset was ingested");
  assert.equal(asset.ownerName, "admin", "the asset owner resolves via userId too");
});

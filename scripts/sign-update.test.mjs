// The release signer and the client verifier must agree byte-for-byte — a signed bundle produced by
// sign-update.mjs has to pass verifyUpdate() with the matching pinned public key, or self-update can never
// apply. This is the contract test between the two ends. Uses a throwaway keypair; no real key involved.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBundle, signManifest } from "./sign-update.mjs";
import { verifyUpdate } from "../plugin/hooks/cagis-selfupdate.mjs";

function makeSrc(version) {
  const root = mkdtempSync(join(tmpdir(), "cagis-sign-"));
  const hooksDir = join(root, "hooks");
  mkdirSync(hooksDir, { recursive: true });
  mkdirSync(join(root, ".claude-plugin"), { recursive: true });
  writeFileSync(join(hooksDir, "cagis.mjs"), "export const v = 1;\n");
  writeFileSync(join(hooksDir, "cagis-bin.mjs"), "// entry\n");
  writeFileSync(join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "cagis", version }));
  return { root, hooksDir, pluginJsonPath: join(root, ".claude-plugin", "plugin.json") };
}

test("a signed bundle round-trips through the client verifier (signer/verifier contract)", () => {
  const src = makeSrc("3.0.0");
  try {
    const { bundleBytes, version } = buildBundle(src);
    assert.equal(version, "3.0.0");
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const manifest = signManifest({ version, bundleBytes, privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }) });
    const r = verifyUpdate({
      manifestObj: manifest, bundleBytes,
      pinnedKeyPem: publicKey.export({ type: "spki", format: "pem" }), currentVersion: "2.9.0",
    });
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.version, "3.0.0");
    assert.ok(r.files["cagis.mjs"].includes("export const v = 1"));
    assert.ok(r.files["plugin.json"], "plugin.json is in the bundle");
  } finally { rmSync(src.root, { recursive: true, force: true }); }
});

test("buildBundle is deterministic — same inputs produce identical bytes (stable order)", () => {
  const a = makeSrc("3.0.0"), b = makeSrc("3.0.0");
  try {
    assert.ok(buildBundle(a).bundleBytes.equals(buildBundle(b).bundleBytes), "byte-identical bundles");
  } finally { rmSync(a.root, { recursive: true, force: true }); rmSync(b.root, { recursive: true, force: true }); }
});

test("verification fails if the bundle is modified after signing (release integrity)", () => {
  const src = makeSrc("3.0.0");
  try {
    const { bundleBytes, version } = buildBundle(src);
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const manifest = signManifest({ version, bundleBytes, privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }) });
    const tampered = Buffer.from(bundleBytes.toString("utf8").replace("export const v = 1", "export const v = 666"), "utf8");
    const r = verifyUpdate({ manifestObj: manifest, bundleBytes: tampered, pinnedKeyPem: publicKey.export({ type: "spki", format: "pem" }), currentVersion: "2.9.0" });
    assert.equal(r.ok, false);
    assert.match(r.reason, /sha/);
  } finally { rmSync(src.root, { recursive: true, force: true }); }
});

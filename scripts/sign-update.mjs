#!/usr/bin/env node
// Release-signing tool for CAGIS signed self-update. Run this on a SECURE / OFFLINE machine that holds the
// ed25519 PRIVATE key — never in CI and never on the API server. It builds the update bundle from the
// plugin hooks, ed25519-signs (version, sha256), and writes two files the server serves verbatim:
//   manifest.json  { v, version, sha256, sig }   — the client verifies this against its pinned public key
//   bundle.json    { files: { "<name>.mjs": "...", "plugin.json": "..." } }  — served BYTE-FOR-BYTE
//
// One-time setup (offline): generate a keypair, commit the PUBLIC key to the repo as plugin/hooks/update-key.pub,
// keep the private key offline.
//   node -e "const c=require('crypto'),f=require('fs');const k=c.generateKeyPairSync('ed25519');\
//     f.writeFileSync('update-key.pub',k.publicKey.export({type:'spki',format:'pem'}));\
//     f.writeFileSync('update-key.pem',k.privateKey.export({type:'pkcs8',format:'pem'}))"
//
// Each release (offline): sign into the committed release dir, then commit + push — deploy distributes it.
//   node scripts/sign-update.mjs --key /secure/update-key.pem --out release/update
//   git add release/update && git commit -m "release: sign vX.Y.Z" && git push
// On the server, `git pull && ./deploy.sh` copies release/update/{manifest,bundle}.json into CAGIS_UPDATE_DIR.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, sign as edSign, createPrivateKey } from "node:crypto";
import { runtimeFiles } from "../plugin/hooks/runtime-files.mjs";

const REPO_HOOKS = join(dirname(fileURLToPath(import.meta.url)), "..", "plugin", "hooks");

// Deterministic bundle from a hooks dir: its runtime files (runtime-files.mjs — every top-level *.mjs except the
// tests; sorted for stable bytes) + plugin.json. `cagis install` stages the same set from the same definition, so an
// applied update equals a fresh install. Excludes the tests, the fixtures and the verifier key (pinned separately,
// outside the bundle, so an update can't rotate it).
export function buildBundle({ hooksDir, pluginJsonPath }) {
  const files = {};
  for (const f of runtimeFiles(hooksDir)) files[f] = readFileSync(join(hooksDir, f), "utf8");
  files["plugin.json"] = readFileSync(pluginJsonPath, "utf8");
  const version = JSON.parse(files["plugin.json"]).version;
  if (!version) throw new Error("plugin.json has no version");
  const bundleBytes = Buffer.from(JSON.stringify({ files }), "utf8");
  return { bundleBytes, version };
}

// Sign the (version, sha256) tuple with the OFFLINE private key — the same domain-separated string the
// client verifies. Returns the manifest object.
export function signManifest({ version, bundleBytes, privateKeyPem }) {
  const sha256 = createHash("sha256").update(bundleBytes).digest("hex");
  const sig = edSign(null, Buffer.from(`cagis-update:${version}:${sha256}`, "utf8"), createPrivateKey(privateKeyPem)).toString("base64");
  return { v: 1, version, sha256, sig };
}

function main(argv) {
  const arg = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const keyPath = arg("--key"), out = arg("--out"), hooksDir = arg("--hooks") || REPO_HOOKS;
  if (!keyPath || !out) { console.error("usage: node scripts/sign-update.mjs --key <ed25519-private.pem> --out <dir> [--hooks <dir>]"); process.exit(2); }
  const { bundleBytes, version } = buildBundle({ hooksDir, pluginJsonPath: join(hooksDir, "..", ".claude-plugin", "plugin.json") });
  const manifest = signManifest({ version, bundleBytes, privateKeyPem: readFileSync(keyPath, "utf8") });
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "bundle.json"), bundleBytes);                     // exact bytes the server serves
  writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  console.log(`Signed CAGIS update v${version} (${bundleBytes.length} bytes, sha256 ${manifest.sha256.slice(0, 12)}…) -> ${out}/{manifest.json,bundle.json}`);
}

// Self-run only when invoked directly (never on import — the tests import buildBundle/signManifest).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));

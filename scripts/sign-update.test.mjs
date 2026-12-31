// The release signer and the client verifier must agree byte-for-byte — a signed bundle produced by
// sign-update.mjs has to pass verifyUpdate() with the matching pinned public key, or self-update can never
// apply. This is the contract test between the two ends. Uses a throwaway keypair; no real key involved.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildBundle, signManifest } from "./sign-update.mjs";
import { verifyUpdate, stageUpdate } from "../plugin/hooks/cagis-selfupdate.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const HOOKS = join(REPO, "plugin", "hooks");
const PLUGIN_JSON = join(REPO, "plugin", ".claude-plugin", "plugin.json");
const bundleNames = (bundleBytes) => Object.keys(JSON.parse(bundleBytes.toString("utf8")).files).sort();
// The oracle, written out independently of runtime-files.mjs: every top-level hooks module except the tests.
const runtimeOracle = () => readdirSync(HOOKS).filter((f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs"));

// Run the CLI as shipped, in a child with a throwaway HOME and a minimal env — never the real ~/.claude or ~/.cagis,
// no CAGIS_* from the developer's shell, no PATH (so no real agent binary is found), no update key to pin.
function cagis(entry, argv, home) {
  const r = spawnSync(process.execPath, [entry, ...argv], {
    input: "",
    encoding: "utf8",
    env: {
      HOME: home, USERPROFILE: home, PATH: "", TMPDIR: tmpdir(), CODEX_HOME: "",
      CAGIS_BIN_DIRS: join(home, ".local", "bin"), CAGIS_UPDATE_PUBKEY: "# none\n",
      CAGIS_CODEX_MANAGED_DIR: join(home, "no-managed-codex-policy"),
    },
  });
  return { code: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
}
function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), "cagis-sign-home-"));
  try { return fn(home); } finally { rmSync(home, { recursive: true, force: true }); }
}
const signWithThrowawayKey = ({ version, bundleBytes }) => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const manifest = signManifest({ version, bundleBytes, privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }) });
  return { manifest, pinnedKeyPem: publicKey.export({ type: "spki", format: "pem" }) };
};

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

// ---- what the bundle ships: the runtime, never the tests ---------------------------------------------------

test("buildBundle leaves out tests, test fixtures and non-module files", () => {
  const src = makeSrc("3.0.0");
  try {
    writeFileSync(join(src.hooksDir, "cagis.test.mjs"), "import './cagis.mjs';\n");
    writeFileSync(join(src.hooksDir, "policy.json"), "{}\n");
    writeFileSync(join(src.hooksDir, "update-key.pub"), "-----BEGIN PUBLIC KEY-----\n");
    mkdirSync(join(src.hooksDir, "fixtures"));
    writeFileSync(join(src.hooksDir, "fixtures", "helper.mjs"), "export const h = 1;\n");
    assert.deepEqual(bundleNames(buildBundle(src).bundleBytes), ["cagis-bin.mjs", "cagis.mjs", "plugin.json"]);
  } finally { rmSync(src.root, { recursive: true, force: true }); }
});

test("the real bundle: every runtime module + plugin.json, no *.test.mjs, and the client verifier accepts it", () => {
  const { bundleBytes, version } = buildBundle({ hooksDir: HOOKS, pluginJsonPath: PLUGIN_JSON });
  const names = bundleNames(bundleBytes);
  assert.deepEqual(names.filter((n) => n.endsWith(".test.mjs")), [], "tests are not shipped");
  assert.deepEqual(names, [...runtimeOracle(), "plugin.json"].sort(), "every runtime module is shipped");
  const { manifest, pinnedKeyPem } = signWithThrowawayKey({ version, bundleBytes });
  const r = verifyUpdate({ manifestObj: manifest, bundleBytes, pinnedKeyPem, currentVersion: "0.0.1" });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.version, JSON.parse(readFileSync(PLUGIN_JSON, "utf8")).version);
});

// ---- parity: an applied update equals a fresh install ------------------------------------------------------

test("cagis install stages exactly the bundle's files, and the staged CLI runs on its own", () => withHome((home) => {
  const r = cagis(join(HOOKS, "cagis-bin.mjs"), ["install", "--no-config"], home);
  assert.equal(r.code, 0, r.stderr);
  const cli = join(home, ".cagis", "cli");
  const { bundleBytes } = buildBundle({ hooksDir: HOOKS, pluginJsonPath: PLUGIN_JSON });
  assert.deepEqual(readdirSync(cli).sort(), bundleNames(bundleBytes));
  const help = cagis(join(cli, "cagis-bin.mjs"), ["help"], home);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /cagis install/);
}));

test("a signed update staged over an old install drops its test files; the updated CLI runs without them", () => withHome((home) => {
  const cli = join(home, ".cagis", "cli");
  mkdirSync(cli, { recursive: true });
  for (const f of ["detectors.test.mjs", "cagis-selfupdate.test.mjs", "cagis.mjs"]) writeFileSync(join(cli, f), "// old install\n");
  writeFileSync(join(cli, "plugin.json"), JSON.stringify({ name: "cagis", version: "0.0.1" }));
  const { bundleBytes, version } = buildBundle({ hooksDir: HOOKS, pluginJsonPath: PLUGIN_JSON });
  const { manifest, pinnedKeyPem } = signWithThrowawayKey({ version, bundleBytes });
  const v = verifyUpdate({ manifestObj: manifest, bundleBytes, pinnedKeyPem, currentVersion: "0.0.1" });
  assert.equal(v.ok, true, v.reason);
  const s = stageUpdate(v.files, { cliDir: cli });
  assert.equal(s.ok, true, s.reason);
  assert.deepEqual(readdirSync(cli).sort(), bundleNames(bundleBytes));
  const help = cagis(join(cli, "cagis-bin.mjs"), ["help"], home);
  assert.equal(help.code, 0, help.stderr);
}));

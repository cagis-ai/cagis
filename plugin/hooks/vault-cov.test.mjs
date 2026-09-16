import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, statSync, existsSync, readFileSync } from "node:fs";
import { tmpdir, platform } from "node:os";
import { join } from "node:path";

// vault.mjs derives DIR/POLICY_FILE/CAPS_FILE/DETECTORS_FILE from homedir() at module load, and
// os.homedir() honors $HOME on POSIX. Set an isolated HOME BEFORE the dynamic import so every read
// and write lands under a throwaway temp dir — never the real ~/.cagis.
const HOME = mkdtempSync(join(tmpdir(), "cagis-vault-"));
process.env.HOME = HOME;
const {
  vaultPath, readVault, mergeVault, clearVault,
  readDlpPolicy, writeDlpPolicy,
  readCapabilities, writeCapabilities, capEnabled,
  readCustomDetectors, writeCustomDetectors,
  readEmailAllowlist, writeEmailAllowlist,
} = await import("./vault.mjs");

const CAGIS = join(HOME, ".cagis");

test("vaultPath: sanitizes session ids and defaults to 'default'", () => {
  assert.equal(vaultPath("sess-1"), join(CAGIS, "vault", "sess-1.json"));
  // path traversal / unsafe chars collapse to underscores — no escaping the vault dir
  assert.equal(vaultPath("../../etc/passwd"), join(CAGIS, "vault", "______etc_passwd.json"));
  // empty / null / undefined all fall back to the literal "default"
  assert.equal(vaultPath(""), join(CAGIS, "vault", "default.json"));
  assert.equal(vaultPath(null), join(CAGIS, "vault", "default.json"));
  assert.equal(vaultPath(undefined), join(CAGIS, "vault", "default.json"));
});

test("readVault: missing file → {} (never throws)", () => {
  assert.deepEqual(readVault("does-not-exist-yet"), {});
});

test("mergeVault: set/get round-trip, then overwrite merges keys", () => {
  const sid = "round-trip";
  mergeVault(sid, { CGS_a: "secret-a" });
  assert.deepEqual(readVault(sid), { CGS_a: "secret-a" });

  // overwrite one key, add another — existing keys survive
  mergeVault(sid, { CGS_a: "secret-a2", CGS_b: "secret-b" });
  assert.deepEqual(readVault(sid), { CGS_a: "secret-a2", CGS_b: "secret-b" });
  clearVault(sid);
});

test("mergeVault: empty/missing entries is a no-op (no file created)", () => {
  const sid = "empty-entries";
  mergeVault(sid, {});
  mergeVault(sid, null);
  mergeVault(sid, undefined);
  assert.equal(existsSync(vaultPath(sid)), false);
  assert.deepEqual(readVault(sid), {});
});

test("mergeVault: writes the vault file with 0600 permissions", () => {
  const sid = "perms";
  mergeVault(sid, { CGS_x: "v" });
  const p = vaultPath(sid);
  assert.equal(existsSync(p), true);
  if (platform() !== "win32") {
    assert.equal(statSync(p).mode & 0o777, 0o600);
  }
  clearVault(sid);
});

test("readVault: corrupt JSON is handled gracefully → {}", () => {
  const sid = "corrupt";
  mkdirSync(join(CAGIS, "vault"), { recursive: true });
  writeFileSync(vaultPath(sid), "{ this is not json", "utf8");
  assert.deepEqual(readVault(sid), {});
  clearVault(sid);
});

test("clearVault: removes the file; clearing a missing file never throws", () => {
  const sid = "clearme";
  mergeVault(sid, { CGS_z: "z" });
  assert.equal(existsSync(vaultPath(sid)), true);
  clearVault(sid);
  assert.equal(existsSync(vaultPath(sid)), false);
  // idempotent — second clear on an already-absent file is a no-op
  clearVault(sid);
  assert.equal(existsSync(vaultPath(sid)), false);
});

test("dlp policy: write/read round-trip, missing → {}, corrupt → {}", () => {
  assert.deepEqual(readDlpPolicy(), {}); // nothing written yet
  writeDlpPolicy({ ssn: "block", email: "redact" });
  assert.deepEqual(readDlpPolicy(), { ssn: "block", email: "redact" });
  // null coerces to {} on write
  writeDlpPolicy(null);
  assert.deepEqual(readDlpPolicy(), {});
  // corrupt file → {}
  writeFileSync(join(CAGIS, "dlp-policy.json"), "nope", "utf8");
  assert.deepEqual(readDlpPolicy(), {});
});

test("capabilities: write/read, missing default enabled, explicit false disables", () => {
  assert.deepEqual(readCapabilities(), {});
  // capEnabled: absent/true → enabled, only explicit false disables
  assert.equal(capEnabled({}, "dlp"), true);
  assert.equal(capEnabled({ dlp: true }, "dlp"), true);
  assert.equal(capEnabled({ dlp: false }, "dlp"), false);
  assert.equal(capEnabled(undefined, "dlp"), true); // null-safe optional chaining
  assert.equal(capEnabled(null, "dlp"), true);

  writeCapabilities({ scan: false });
  assert.deepEqual(readCapabilities(), { scan: false });
  assert.equal(capEnabled(readCapabilities(), "scan"), false);
  // corrupt → {}
  writeFileSync(join(CAGIS, "capabilities.json"), "{bad", "utf8");
  assert.deepEqual(readCapabilities(), {});
});

test("custom detectors: write/read array, missing → [], non-array coerced to []", () => {
  assert.deepEqual(readCustomDetectors(), []); // missing
  writeCustomDetectors([{ name: "d1", pattern: "x" }]);
  assert.deepEqual(readCustomDetectors(), [{ name: "d1", pattern: "x" }]);
  // non-array input is coerced to [] on write
  writeCustomDetectors({ not: "an array" });
  assert.deepEqual(readCustomDetectors(), []);
  writeCustomDetectors(null);
  assert.deepEqual(readCustomDetectors(), []);
  // corrupt file → []
  writeFileSync(join(CAGIS, "custom-detectors.json"), "]]]", "utf8");
  assert.deepEqual(readCustomDetectors(), []);
});

test("writeDlpPolicy persists valid JSON to the expected path", () => {
  writeDlpPolicy({ token: "hash" });
  const raw = readFileSync(join(CAGIS, "dlp-policy.json"), "utf8");
  assert.deepEqual(JSON.parse(raw), { token: "hash" });
});

test("email allowlist: write/read; missing/corrupt/partial → normalized {domains:[],addresses:[]}", () => {
  assert.deepEqual(readEmailAllowlist(), { domains: [], addresses: [] }); // missing file
  writeEmailAllowlist({ domains: ["astrolabs.com"], addresses: ["ceo@partner.com"] });
  assert.deepEqual(readEmailAllowlist(), { domains: ["astrolabs.com"], addresses: ["ceo@partner.com"] });
  // partial / junk input is coerced to the canonical shape on write
  writeEmailAllowlist({ domains: ["only.com"] });
  assert.deepEqual(readEmailAllowlist(), { domains: ["only.com"], addresses: [] });
  writeEmailAllowlist(null);
  assert.deepEqual(readEmailAllowlist(), { domains: [], addresses: [] });
  writeEmailAllowlist({ domains: "not-an-array", addresses: 5 });
  assert.deepEqual(readEmailAllowlist(), { domains: [], addresses: [] });
  // corrupt file → canonical empty shape (never throws into the scan path)
  writeFileSync(join(CAGIS, "dlp-allowlist.json"), "{bad", "utf8");
  assert.deepEqual(readEmailAllowlist(), { domains: [], addresses: [] });
});

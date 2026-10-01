// Unit tests for the DLP detector engine (dist/dlp/detectors.js): the scan primitives and the two
// redaction surfaces. ALL of detectors.ts's unit coverage lives in THIS one file — node --test does not
// union a source module's coverage across separate test-file processes, so splitting it would under-count.
//
// #3 focus: `redactedSample` — the MASKED snippet stored on a detection row so an operator can confirm
// on row-click that the detector caught a real secret/PII, WITHOUT ever seeing the raw value. It must be
// built only from already-redacted output (secrets→CGS_ tokens, PII→masked), so no raw secret can survive.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DETECTORS,
  scanText,
  scanWith,
  stripInvisible,
  tokenFor,
  redactForStorage,
  redactForLLM,
  redactedSample,
  compileEmailAllowlist,
} from "../dist/dlp/detectors.js";
import { compileSafe } from "../dist/dlp/threats.js";

// A linear-time RE2 detector (the shape custom/admin detectors compile to) — exercises the `.re2`
// branch of scanWith/redactForStorage/redactedSample, which the built-in regex detectors never hit.
const re2Detector = (id, category, pattern, flags = "i") => ({ id, name: id, category, re2: compileSafe(pattern, flags) });

// ---- scan primitives -------------------------------------------------------

test("scanText flags an email as PII and an AWS key as a secret", () => {
  const hits = scanText("ping alice@example.com with key AKIAIOSFODNN7EXAMPLE now");
  const byId = Object.fromEntries(hits.map((h) => [h.detector, h]));
  assert.equal(byId.email.category, "pii");
  assert.equal(byId.email.count, 1);
  assert.equal(byId.aws_key.category, "secret");
});

test("scanText returns [] for clean text", () => {
  assert.deepEqual(scanText("just some ordinary prose with no secrets"), []);
});

test("scanWith also scans the zero-width-stripped view so a split secret can't hide", () => {
  // A zero-width space injected mid-key hides it from a naive single-view scan; stripInvisible makes it
  // contiguous so the AWS detector still fires.
  const split = "AKIA​IOSFODNN7EXAMPLE";
  const hits = scanWith(split, DETECTORS);
  assert.ok(hits.some((h) => h.detector === "aws_key"), "split AWS key is detected via the stripped view");
});

test("stripInvisible removes zero-width/BiDi controls but keeps newlines", () => {
  // ​ = zero-width space, ⁠ = word joiner, ‮ = RTL override — all in the INVISIBLE set.
  assert.equal(stripInvisible("a​b⁠c‮d"), "abcd");
  assert.equal(stripInvisible("line1\nline2"), "line1\nline2");
  assert.equal(stripInvisible(null), "");
});

test("scanWith counts repeated matches for one detector", () => {
  const hit = scanWith("a@b.com and c@d.com and e@f.com", DETECTORS).find((h) => h.detector === "email");
  assert.equal(hit.count, 3);
});

// ---- redactForStorage (full-body redaction) --------------------------------

test("redactForStorage tokenizes secrets and masks PII", () => {
  const out = redactForStorage("token sk-abcdef0123456789XY for alice@example.com", DETECTORS);
  assert.match(out, /CGS_[0-9a-f]{10}/, "the secret becomes a stable CGS_ token");
  assert.ok(!out.includes("sk-abcdef0123456789XY"), "raw secret is gone");
  assert.ok(!out.includes("alice@example.com"), "raw email is gone");
  assert.match(out, /\*\*\*/, "the email is masked");
});

test("redactForLLM TOKENIZES PII too (no partial fragment survives) — the egress-safe form for the Jev judge", () => {
  const out = redactForLLM("token sk-abcdef0123456789XY for john.smith@example.com", DETECTORS);
  assert.match(out, /CGS_[0-9a-f]{10}/, "secret → token");
  assert.ok(!out.includes("sk-abcdef0123456789XY"), "raw secret gone");
  assert.ok(!out.includes("john.smith@example.com"), "raw email gone");
  assert.ok(!out.includes("***"), "PII is NOT partial-masked — it is fully tokenized");
  // The partial-mask form would have leaked 'john' and the tail; assert neither the head nor tail fragment survives.
  assert.ok(!out.includes("john"), "no leading PII fragment egresses");
  // Stable: the same PII value maps to the same token so the model can co-reference without seeing it.
  const twice = redactForLLM("mail alice@example.com then alice@example.com again", DETECTORS);
  const tokens = twice.match(/CGS_[0-9a-f]{10}/g) || [];
  assert.equal(tokens.length, 2);
  assert.equal(tokens[0], tokens[1], "same value → same stable token");
});

test("tokenFor is deterministic and prefixed", () => {
  assert.equal(tokenFor("x"), tokenFor("x"));
  assert.match(tokenFor("x"), /^CGS_[0-9a-f]{10}$/);
  assert.notEqual(tokenFor("x"), tokenFor("y"));
});

// ---- redactedSample (#3 — the masked snippet on a detection row) -----------

test("redactedSample masks PII — the raw value never appears in the snippet", () => {
  const s = redactedSample("email me at alice@example.com please", DETECTORS);
  assert.ok(!s.includes("alice@example.com"), "raw email absent");
  assert.ok(!s.includes("alice@"), "not even the local-part+@ survives");
  assert.match(s, /\*\*\*/, "a mask marker is present so the operator sees a hit landed");
});

test("redactedSample tokenizes a secret — the raw key never appears", () => {
  const key = "AKIAIOSFODNN7EXAMPLE";
  const s = redactedSample(`export AWS_KEY=${key}`, DETECTORS);
  assert.ok(!s.includes(key), "raw AWS key absent");
  assert.match(s, /CGS_[0-9a-f]{10}/, "shows the redaction token");
});

test("redactedSample collapses whitespace/newlines into a single line", () => {
  const s = redactedSample("line one\n\n   line   two\t\tline three", DETECTORS);
  assert.ok(!/\n/.test(s), "no newlines");
  assert.ok(!/ {2,}/.test(s), "no runs of spaces");
  assert.equal(s, "line one line two line three");
});

test("redactedSample truncates to maxLen and appends an ellipsis", () => {
  const long = "word ".repeat(200); // 1000 chars, no secrets
  const s = redactedSample(long, DETECTORS, null, 40); // allow=null, maxLen=40
  assert.ok(s.length <= 41, `bounded to ~maxLen (got ${s.length})`);
  assert.ok(s.endsWith("…"), "truncation is marked");
});

test("redactedSample does not append an ellipsis when the text fits", () => {
  const s = redactedSample("short and clean", DETECTORS, null, 240);
  assert.equal(s, "short and clean");
  assert.ok(!s.endsWith("…"));
});

test("redactedSample returns '' for empty/nullish input", () => {
  assert.equal(redactedSample("", DETECTORS), "");
  assert.equal(redactedSample(null, DETECTORS), "");
  assert.equal(redactedSample("   \n\t  ", DETECTORS), "", "whitespace-only collapses to empty");
});

test("redactedSample defaults maxLen when not supplied and stays bounded", () => {
  const long = "x".repeat(5000);
  const s = redactedSample(long, DETECTORS);
  assert.ok(s.length <= 241, "a sane default cap is applied");
});

// ---- email allowlist honored in OPERATOR-FACING redaction (not egress) ------
// Regression: an org that allowlists its internal domain still saw its own emails masked as PII
// (e.g. "arsa***om") in the OPERATOR detection sample, because redactForStorage/redactedSample ignored the
// allowlist even though the SCAN honored it. They must now leave an allowlisted email cleartext.
// Deliberate split: the EGRESS/at-rest body (redactForLLM → stored body → Jev judge) ALWAYS fully
// tokenizes — the allowlist never widens what leaves the box to a third party.

test("redactForStorage leaves an ALLOWLISTED internal email cleartext while still masking an external one", () => {
  const allow = compileEmailAllowlist({ domains: ["astrolabs.com"] });
  const out = redactForStorage("internal arsany@astrolabs.com and external evil@attacker.com", DETECTORS, allow);
  assert.ok(out.includes("arsany@astrolabs.com"), "allowlisted internal email stays cleartext (not masked)");
  assert.ok(!out.includes("evil@attacker.com"), "external email is still masked");
  assert.match(out, /\*\*\*/, "the external email is masked");
});

test("redactForLLM ALWAYS tokenizes — the allowlist must NOT widen third-party egress (internal email still tokenized)", () => {
  // redactForLLM takes no allowlist by design: this body egresses to the Jev/TypeSafe judge, so even an
  // org-allowlisted internal email is fully tokenized — the allowlist only quiets operator-facing views.
  const out = redactForLLM("ceo@astrolabs.com mailed evil@attacker.com", DETECTORS);
  assert.ok(!out.includes("ceo@astrolabs.com"), "internal email is tokenized on egress, NOT left cleartext");
  assert.ok(!out.includes("evil@attacker.com"), "external email tokenized");
  const tokens = out.match(/CGS_[0-9a-f]{10}/g) || [];
  assert.equal(tokens.length, 2, "both emails → stable tokens before leaving the box");
});

test("redactedSample shows an allowlisted internal email as-is (no false 'detected' mask)", () => {
  const allow = compileEmailAllowlist({ domains: ["astrolabs.com"] });
  const s = redactedSample("api body from arsany@astrolabs.com", DETECTORS, allow);
  assert.ok(s.includes("arsany@astrolabs.com"), "the operator sample does not mask the internal email");
  assert.ok(!/arsa\*\*\*om/.test(s), "the exact reported false-positive mask is gone");
});

test("with NO allowlist (allow=null) internal emails are still redacted — backward compatible", () => {
  assert.ok(!redactForStorage("arsany@astrolabs.com", DETECTORS).includes("arsany@astrolabs.com"), "no allowlist → masked as before");
  assert.ok(!redactForLLM("arsany@astrolabs.com", DETECTORS).includes("arsany@astrolabs.com"), "no allowlist → tokenized as before");
});

// ---- RE2 (linear-time custom-detector) path ---------------------------------

test("scanWith detects and counts matches for a compiled RE2 detector", () => {
  const dets = [re2Detector("cust_key", "secret", "sk-[a-z0-9]{6,}")];
  const hits = scanWith("a sk-abcdef here and sk-999999 there", dets);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].detector, "cust_key");
  assert.equal(hits[0].count, 2);
});

test("redactForStorage tokenizes an RE2 secret and masks an RE2 PII detector", () => {
  const dets = [
    re2Detector("cust_secret", "secret", "TOP-[A-Z0-9]{4,}"),
    re2Detector("cust_pii", "pii", "EMP[0-9]{5}"),
  ];
  const out = redactForStorage("badge EMP12345 code TOP-9XYZ done", dets);
  assert.match(out, /CGS_[0-9a-f]{10}/, "RE2 secret tokenized");
  assert.ok(!out.includes("TOP-9XYZ"), "raw RE2 secret gone");
  assert.ok(!out.includes("EMP12345"), "raw RE2 PII gone");
  assert.match(out, /\*\*\*/, "RE2 PII masked");
});

test("redactedSample works over the RE2 path — raw value absent, redaction shown", () => {
  const dets = [re2Detector("cust_secret", "secret", "TOP-[A-Z0-9]{4,}")];
  const s = redactedSample("deploy key TOP-9XYZ now", dets);
  assert.ok(!s.includes("TOP-9XYZ"), "raw RE2 secret absent from sample");
  assert.match(s, /CGS_[0-9a-f]{10}/, "shows the token");
});

test("RE2 replace skips overlapping/zero-width matches without looping", () => {
  // A pattern that can match empty ("a*") must not spin — re2ReplaceAll guards zero-width matches.
  const dets = [re2Detector("cust_pii", "pii", "a*")];
  const out = redactForStorage("banana", dets);
  assert.equal(typeof out, "string");
  assert.ok(out.length > 0, "returns a bounded string, no infinite loop");
});

// ---- email allowlist (per-scan, tenancy-safe) ------------------------------
// An org can whitelist its internal domains / specific addresses so a user's own email isn't flagged as
// PII, while EXTERNAL addresses still are. The server threads the compiled allowlist PER SCAN (never
// module state) so one org's allowlist can't leak into another org's concurrent scan.

test("compileEmailAllowlist normalizes and returns null when empty", () => {
  assert.equal(compileEmailAllowlist(null), null, "no config → null (no allowlisting)");
  assert.equal(compileEmailAllowlist({ domains: [], addresses: [] }), null, "empty → null");
  const a = compileEmailAllowlist({ domains: ["  @Astrolabs.COM "], addresses: ["Ceo@Partner.com"] });
  assert.ok(a.domains.has("astrolabs.com"), "domain trimmed, @-stripped, lowercased");
  assert.ok(a.addrs.has("ceo@partner.com"), "address lowercased");
});

test("scanWith honors the per-scan email allowlist; external still flagged", () => {
  const allow = compileEmailAllowlist({ domains: ["astrolabs.com"] });
  const internal = scanWith("mail dinesh@astrolabs.com", DETECTORS, allow).find((h) => h.detector === "email");
  assert.equal(internal, undefined, "allowlisted internal domain not flagged");
  const sub = scanWith("dev@eng.astrolabs.com", DETECTORS, allow).find((h) => h.detector === "email");
  assert.equal(sub, undefined, "subdomain of an allowlisted domain not flagged");
  const external = scanWith("mail someone@gmail.com", DETECTORS, allow).find((h) => h.detector === "email");
  assert.ok(external, "external email still flagged");
  // mixed input: only the external one counts
  assert.equal(scanWith("us dinesh@astrolabs.com them a@b.com", DETECTORS, allow).find((h) => h.detector === "email").count, 1);
});

test("scanWith with NO allowlist flags every email (default behavior unchanged)", () => {
  const hit = scanWith("mail dinesh@astrolabs.com", DETECTORS).find((h) => h.detector === "email");
  assert.ok(hit, "without an allowlist, internal email is flagged like any PII");
});

test("the allowlist never widens OFF-BOX redaction — egress body + audit/SIEM subject still redact internal emails", () => {
  // The allowlist affects DETECTION and OPERATOR-FACING samples only (see the redactForStorage/redactedSample
  // tests above). Anything that LEAVES the box must still fully redact an allowlisted internal email:
  //   • the egress/at-rest body (redactForLLM → stored body → Jev/TypeSafe judge) — always tokenizes;
  //   • the immutable audit-chain / SIEM subject (redactForStorage called with NO allow) — always masks.
  assert.ok(!redactForLLM("from dinesh@astrolabs.com", DETECTORS).includes("dinesh@astrolabs.com"), "egress body tokenizes the internal email");
  assert.ok(!redactForStorage("from dinesh@astrolabs.com", DETECTORS).includes("dinesh@astrolabs.com"), "audit/SIEM subject (no allow) still masks it");
});

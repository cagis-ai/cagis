// DLP detector-engine unit tests — runs on `node --test` (pure, no deps).
// The privacy guarantee under test: scanText/process* report only metadata
// ({detector, category, count}) and NEVER the matched value off-box.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { scanText, redact, maskValue, tokenFor, processOutput, processPrompt, tokenizeSecrets, setEmailAllowlist, setCustomDetectors, DETECTORS, detectorMatches, isDriven, DRIVER_READERS, CUSTOM_PASS_MS } from "./detectors.mjs";

const find = (hits, id) => hits.find((h) => h.detector === id);
const AWS = "AKIAIOSFODNN7EXAMPLE"; // canonical example AWS key (AKIA + 16)

test("scanText detects PII and secrets by category", () => {
  const hits = scanText(`email user@example.com and key ${AWS}`);
  assert.equal(find(hits, "email")?.category, "pii");
  assert.equal(find(hits, "aws_key")?.category, "secret");
});

test("scanText returns ONLY metadata — never the matched value (privacy guarantee)", () => {
  const hits = scanText(`leak ${AWS}`);
  const blob = JSON.stringify(hits);
  assert.ok(!blob.includes(AWS), "the raw secret must not appear in scan output");
  for (const h of hits) assert.deepEqual(Object.keys(h).sort(), ["category", "count", "detector"]);
});

test("scanText counts repeats and tolerates empty/garbage", () => {
  assert.equal(find(scanText("a@b.com c@d.com e@f.com"), "email").count, 3);
  assert.deepEqual(scanText(""), []);
  assert.deepEqual(scanText(null), []);
});

test("tokenFor: deterministic, opaque, no value leakage", () => {
  const t = tokenFor(AWS);
  assert.match(t, /^CGS_[0-9a-f]{10}$/);
  assert.equal(t, tokenFor(AWS), "same value → same token");
  assert.notEqual(t, tokenFor("other"));
  assert.ok(!t.includes(AWS));
});

test("maskValue keeps edges, hides middle; short values fully masked", () => {
  assert.equal(maskValue("abcdefghij"), "abcd***ij");
  assert.equal(maskValue("short"), "***");
});

test("redact: secrets → [REDACTED], PII left in place by default", () => {
  const { text, hits } = redact(`mail user@example.com key ${AWS}`);
  assert.ok(text.includes("user@example.com"), "PII not redacted by default");
  assert.ok(text.includes("[REDACTED:aws_key]"), "secret redacted");
  assert.ok(!text.includes(AWS));
  assert.ok(find(hits, "aws_key"));
});

test("processOutput: secrets tokenized + reversible via map; PII logged in place", () => {
  const { text, map, hits } = processOutput(`token ${AWS} mail a@b.com`);
  const tok = tokenFor(AWS);
  assert.ok(text.includes(tok) && !text.includes(AWS), "secret replaced by stable token");
  assert.equal(map[tok], AWS, "map round-trips token → real value");
  assert.ok(text.includes("a@b.com"), "PII left in place on output");
  assert.equal(find(hits, "aws_key")?.action, "tokenize");
  assert.equal(find(hits, "email")?.action, "log");
});

test("processOutput: block override flags without rewriting that detector", () => {
  const { block } = processOutput(`key ${AWS}`, { aws_key: "block" });
  assert.equal(block, true);
});

test("processPrompt: secret baseline blocks, PII only logs (cannot rewrite)", () => {
  assert.equal(processPrompt(`here is ${AWS}`).block, true);
  const pii = processPrompt("mail a@b.com");
  assert.equal(pii.block, false);
  assert.equal(find(pii.hits, "email")?.action, "logged");
});

test("tokenizeSecrets: secrets → tokens (+map), PII left in place", () => {
  const { text, map } = tokenizeSecrets(`${AWS} and a@b.com`);
  const tok = tokenFor(AWS);
  assert.equal(map[tok], AWS);
  assert.ok(text.includes("a@b.com"), "PII untouched");
  assert.ok(!text.includes(AWS));
});

// --- Regression: the phone detector used to be a bare-digit-run matcher that swallowed SSNs,
// credit cards, IPs, dates and IDs and mislabelled them all "phone". These lock in the fix. ---
test("phone does NOT swallow SSN / credit card / IPv4 / dates", () => {
  assert.equal(find(scanText("SSN 123-45-6789"), "phone"), undefined, "SSN is not a phone");
  assert.ok(find(scanText("SSN 123-45-6789"), "ssn"), "SSN still detected as ssn");

  assert.equal(find(scanText("card 4111 1111 1111 1111"), "phone"), undefined, "credit card is not a phone");
  assert.ok(find(scanText("card 4111 1111 1111 1111"), "credit_card"), "spaced card detected");
  assert.ok(find(scanText("4111-1111-1111-1111"), "credit_card"), "dashed card detected");
  assert.ok(find(scanText("4111111111111111"), "credit_card"), "contiguous card detected");

  assert.equal(find(scanText("server 203.0.113.42:8091"), "phone"), undefined, "IPv4 is not a phone");
  assert.equal(find(scanText("http://127.0.0.1:8091/x"), "phone"), undefined, "loopback IP is not a phone");
  assert.equal(find(scanText("released 2026-07-21"), "phone"), undefined, "a date is not a phone");
});

// credit_card must require a valid Luhn checksum — a bare 13-19 digit run (order / tracking / reference
// IDs) is NOT a card. This kills the "credit card" false positives on non-card numbers.
test("credit_card requires a valid Luhn checksum (no false positives on long IDs)", () => {
  // Real, Luhn-valid cards still detected (contiguous / spaced).
  assert.ok(find(scanText("4111111111111111"), "credit_card"), "valid Visa test card detected");
  assert.ok(find(scanText("card 5555 5555 5555 4444"), "credit_card"), "valid spaced MasterCard detected");
  // NON-card digit runs are NOT flagged.
  assert.equal(find(scanText("order 1111 1111 1111 1111"), "credit_card"), undefined, "non-Luhn 16-digit run is not a card");
  assert.equal(find(scanText("ref 1234567890123456"), "credit_card"), undefined, "non-Luhn contiguous id is not a card");
  assert.equal(find(scanText("ticket 12345678901234567890"), "credit_card"), undefined, "20-digit run (too long) is not a card");
});

test("phone still detects real, formatted numbers", () => {
  for (const p of ["call 415-555-0132", "(415) 555-0132", "+1 415 555 0132", "+1-415-555-0132", "ring +14155550132", "fax 415.555.0132"]) {
    assert.ok(find(scanText(p), "phone"), `should detect phone in: ${p}`);
  }
});

// --- Regression: API_KEY= assignments and hyphenated provider keys (sk-proj-…, sk-test-…) used to
// slip through — the api_key regex broke on the internal hyphen and secret_assignment lacked the
// api_key variable name. A secret must never leave the machine un-tokenized. ---
test("hyphenated provider keys (sk-proj-/sk-test-) are tokenized", () => {
  for (const k of ["sk-test-1234567890abcdefghij", "sk-proj-abcdEFGH1234567890ijkl", "sk-1234567890abcdef1234"]) {
    const { text, hits, map } = processOutput(`key ${k}`);
    assert.ok(find(hits, "api_key"), `api_key should fire for ${k}`);
    assert.ok(!text.includes(k), "raw key must be replaced");
    assert.ok(Object.values(map).includes(k), "key round-trips via vault map");
  }
});

test("API_KEY= / apikey: assignments are caught and tokenized (never leak)", () => {
  // A known key format is consumed by api_key; an arbitrary value by secret_assignment. Either
  // way the value must be gone from the output.
  for (const line of ["export API_KEY=sk-test-1234567890abcdefghij", "api_key: sk-test-1234567890abcdefghij", "API_KEY=plainCustomSecret99", "apikey=abcdef1234567890XYZ"]) {
    const { text, hits } = processOutput(line);
    const secretHit = hits.find((h) => h.category === "secret" && h.action === "tokenize");
    assert.ok(secretHit, `a secret should be detected + tokenized in: ${line}`);
    const value = line.split(/[:=]/).slice(1).join("=").trim();
    assert.ok(!text.includes(value), `assigned secret value must not remain in output: ${line}`);
  }
});

test("hyphenated English is not mis-flagged as an API key", () => {
  assert.equal(find(scanText("a task-oriented, risk-averse workflow"), "api_key"), undefined);
});

// --- Email allowlist: an org can whitelist its own internal domains / specific addresses so a user's
// own / internal email isn't flagged as PII, while EXTERNAL addresses still are. The allowlist is set
// from the org DLP policy by each hook via setEmailAllowlist(). ---
test("email allowlist: internal domain not flagged, external still flagged", () => {
  setEmailAllowlist({ domains: ["astrolabs.com"] });
  try {
    assert.equal(find(scanText("mail dinesh@astrolabs.com"), "email"), undefined, "allowlisted internal domain not flagged");
    assert.ok(find(scanText("mail someone@gmail.com"), "email"), "external email still flagged");
    // subdomain of an allowlisted domain is covered
    assert.equal(find(scanText("dev@eng.astrolabs.com"), "email"), undefined, "subdomain of allowlisted domain not flagged");
    // mixed text: only the external one counts
    assert.equal(find(scanText("us dinesh@astrolabs.com them a@b.com"), "email").count, 1, "only the external address counts");
  } finally {
    setEmailAllowlist(null); // reset module state for later tests
  }
});

test("email allowlist: specific-address entry, case-insensitive; @-prefixed & messy domains normalized", () => {
  setEmailAllowlist({ addresses: ["Ceo@Partner.com"], domains: ["  @Astrolabs.COM "] });
  try {
    assert.equal(find(scanText("to CEO@partner.com now"), "email"), undefined, "exact allowlisted address (case-insensitive) not flagged");
    assert.ok(find(scanText("to intern@partner.com"), "email"), "a different address on that domain is still flagged");
    assert.equal(find(scanText("to a@astrolabs.com"), "email"), undefined, "domain normalized (trim/@/case) still matches");
  } finally {
    setEmailAllowlist(null);
  }
});

test("email allowlist: empty/reset means everything is flagged again", () => {
  setEmailAllowlist(null);
  assert.ok(find(scanText("mail dinesh@astrolabs.com"), "email"), "with no allowlist, internal email is flagged like any PII");
  setEmailAllowlist({});
  assert.ok(find(scanText("mail dinesh@astrolabs.com"), "email"), "empty allowlist flags everything");
});

test("email allowlist never suppresses the raw value from redaction of OTHER detectors", () => {
  // Guard against the allowlist accidentally widening: allowlisting a domain must not change secret handling.
  setEmailAllowlist({ domains: ["astrolabs.com"] });
  try {
    const { text } = redact(`from dinesh@astrolabs.com key ${AWS}`);
    assert.ok(text.includes("[REDACTED:aws_key]"), "secret still redacted regardless of email allowlist");
  } finally {
    setEmailAllowlist(null);
  }
});

// ---- linear-time matching (the gate's watchdog cannot pre-empt a synchronous regex) ---------------------
// email, url_credentials and jwt backtrack quadratically on a long run of their leading character class
// (≈ 0.5 s per 32 KB for email, any long token; ≈ 36 s for one 260 KB token — past Claude Code's 30 s hook
// timeout, where it runs the tool). They are matched by a run-skipping driver over the SAME regex, which must
// return exactly what the regex returns. Every built-in is run over this corpus, but it only exercises the run-skipping
// drivers (and the undriven regexes): it cannot build a private_key header or a secret_assignment keyword, so those two
// drivers are checked on their own corpora below.
//
// The five built-ins that backtrack quadratically (these three, secret_assignment and private_key) must each be driven.
// Each driver is built from its regex only when the regex has the shape that driver needs: an edit that changes the
// shape leaves it on its plain regex — correct, but quadratic again — and isDriven() then says so, which fails the first
// test below.
test("every built-in that backtracks quadratically is driven, and no other detector is", () => {
  const driven = ["url_credentials", "email", "private_key", "jwt", "secret_assignment"];
  for (const d of DETECTORS) assert.equal(isDriven(d), driven.includes(d.id), d.id);
  assert.deepEqual(Object.keys(DRIVER_READERS).sort(), ["email", "jwt", "secret_assignment", "url_credentials"], "a shape reader for each of the four (private_key has its own)");
  assert.equal(isDriven({ id: "email", category: "pii", rx: /PRJ-\d+/g }), false, "a custom detector named email keeps its own regex");
});
const ALPHABET = ["a", "Z", "e", "y", "J", "0", "9", ".", "-", "_", "%", "+", "@", ":", "/", " ", "!", "eyJ", "://", ".com", "@x.io", "1s", "_e", "Jey", "s:/"];
function seeded(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; }; }
const viaRegex = (s, d) => [...s.matchAll(new RegExp(d.rx.source, d.rx.flags))].map((m) => [m.index, m[0]]);

test("detectorMatches returns exactly the regex's matches (index + text) for every built-in detector", () => {
  const rnd = seeded(0x5eed);
  const fixed = ["", "a@b.co", "x@y.com_z@w.com", "a@b@c.com", "a.b.c@d.e.fg", "aaaa@", "@a.bc", "u@h.c0m", "x@y.comma.de",
    "https://user:pass@host", "ftp://a:b@c d://e:f@g", "a.b-c+d://u:p:q@h", "1http://u:p@h", "eyJ" + "a".repeat(8) + "." + "b".repeat(8) + "." + "c".repeat(8),
    "eyJ-eyJ" + "a".repeat(10) + "." + "b".repeat(9) + "." + "c-".repeat(5), "xeyJ" + "a".repeat(9) + "." + "b".repeat(9) + "." + "c".repeat(9),
    // A match start right after a word character the run class excludes (pins the `\b` in each start class: without it
    // the driver skips a real match start inside the run — a DLP miss).
    "1s.s:/" + "/a:b@h", "J" + "ey" + "J-ey" + "J" + "a".repeat(10) + "." + "b".repeat(9) + "." + "c-".repeat(5)];
  for (const d of DETECTORS) {
    for (const s of fixed) assert.deepEqual(detectorMatches(s, d), viaRegex(s, d), `${d.id} ${JSON.stringify(s)}`);
    for (let n = 0; n < 4000; n++) {
      let s = "";
      const len = Math.floor(rnd() * 24);
      for (let i = 0; i < len; i++) s += ALPHABET[Math.floor(rnd() * ALPHABET.length)];
      assert.deepEqual(detectorMatches(s, d), viaRegex(s, d), `${d.id} ${JSON.stringify(s)}`);
    }
  }
  // Every other detector (and a custom one) is the regex itself.
  const ssn = DETECTORS.find((x) => x.id === "ssn");
  assert.deepEqual(detectorMatches("a 123-45-6789 b 987-65-4321", ssn), viaRegex("a 123-45-6789 b 987-65-4321", ssn));
  assert.deepEqual(detectorMatches("PRJ-1 PRJ-22", { id: "email", category: "pii", rx: /PRJ-\d+/g }), [[0, "PRJ-1"], [6, "PRJ-22"]], "a custom detector named email keeps its own regex");
});

// secret_assignment's value is found by a LOOKBEHIND, `(?<=KEYWORD["']?\s*[:=]\s*["']?)`, which V8 matches backwards
// from every position: inside a long whitespace run each position re-reads the whole run (≈ 3 s per 64 KB of plain
// spaces or newlines; 260 KB ran past Claude Code's 30 s hook timeout). It is driven: the same regex (sticky) is tried
// only where a value can start — a value character right after a quote, whitespace, ":" or "=" — and must return
// exactly what the regex returns.
const SA_ALPHABET = ["password", "PassWD", "pwd", "secret", "client_secret", "api-key", "API_KEY", "apikey", "access_token", "secret_access_key",
  "=", ":", " ", "  ", "\n", "\t", "\u00a0", "\u2028", '"', "'", "a", "Z", "0", "_", "-", ".", "/", "\u212a", "x=", "=:", "abcdef"];
test("secret_assignment: detectorMatches returns exactly the lookbehind regex's matches (index + text)", () => {
  const d = DETECTORS.find((x) => x.id === "secret_assignment");
  const rnd = seeded(0x5ec7e7);
  const fixed = ["", "password=abcdefgh", "DB_PASSWORD = 'abcdefgh'", 'password" : "abcdefgh"', "password=abc", "password==abcdefgh", "password = = abcdefgh",
    "password=abcdefpassword=ghijkl", "password=xxxxxxpassword = yyyyyy", "password=password=abcdefgh", "pass\u212aword=abcdefgh", "api_secret:  \n  abcdefgh",
    "password=\"\"abcdefgh", "password='\n'abcdefgh", "pwd: abcdef ghijkl secret=zzzzzz", "x" + " ".repeat(40) + "password\t:\t" + " ".repeat(40) + "abcdefg", "apikey=a:b=c:d"];
  for (const s of fixed) assert.deepEqual(detectorMatches(s, d), viaRegex(s, d), JSON.stringify(s));
  // Each character that can sit right before a value (a quote, whitespace, ":" or "=") with nothing else between the
  // keyword and the value, and value-shaped text after characters that cannot (pins the driver's start class: drop any
  // one of them and a real value is skipped — a DLP miss). Built from parts so no line here is itself a secret.
  const j = (...p) => p.join("");
  const starts = [j("password", ":", "abcdefgh"), j("password", "=", "abcdefgh"), j("password", "=", '"', "abcdefgh"), j("password", "=", "'", "abcdefgh"),
    j("password", "\u00a0", "=", "\u2028", "abcdefgh"), j("password", "=", ":", "abcdefgh"), j("passwordpassword", "=", "abcdefgh"), j("password", " = ", '"', "  abcdefgh"),
    j("password", "=", "abcdefgh", ' "=")}', "abcdefgh"), j('"secret"', ":", '"', "abcdefgh", ' " ")}', 'abcdefgh"'), j("secret", "=", '"', "abcdefgh", '"', " token=", " ".repeat(40), "zzzzzz"),
    j("x", "=", "abcdefgh"), j("password", "abcdefgh"), j("password", "-", "abcdefgh")];
  for (const s of starts) assert.deepEqual(detectorMatches(s, d), viaRegex(s, d), JSON.stringify(s));
  assert.equal(starts.filter((s) => viaRegex(s, d).length).length, 10, "the corpus keeps both matching and non-matching shapes");
  for (let n = 0; n < 6000; n++) {
    let s = "";
    const len = Math.floor(rnd() * 14);
    for (let i = 0; i < len; i++) s += SA_ALPHABET[Math.floor(rnd() * SA_ALPHABET.length)];
    assert.deepEqual(detectorMatches(s, d), viaRegex(s, d), JSON.stringify(s));
  }
  // The same matches drive redact / tokenize: the value (never the keyword) is replaced.
  assert.equal(redact("export DB_PASSWORD='hunter2hunter2' # and secret: s3cr3tv4lue").text, "export DB_PASSWORD='[REDACTED:secret_assignment]' # and secret: [REDACTED:secret_assignment]");
});

// CPU milliseconds this process spends in `fn`. CPU time, not wall time: a quadratic scan burns its tens of seconds of
// CPU on any machine, while wall time also counts waiting for a core, which fails a timing assertion on a loaded host
// (a coverage run beside the other suites) with linear code. Whole-process CPU only over-counts, never under.
const cpuMs = (fn) => { const c0 = process.cpuUsage(); fn(); const c = process.cpuUsage(c0); return (c.user + c.system) / 1000; };
// "Well under a second" per call: linear matching takes milliseconds on 260 KB, the quadratic engine took 48–94 s.
const FAST_MS = 500;
const primitives = (s) => [["scanText", () => scanText(s)], ["redact", () => redact(s, ["secret", "pii"])], ["processOutput", () => processOutput(s)],
  ["processPrompt", () => processPrompt(s)], ["tokenizeSecrets", () => tokenizeSecrets(s)]];

test("a 260 KB whitespace run costs well under a second of CPU in every scan primitive (secret_assignment's lookbehind re-read it from every position)", () => {
  const kb = 260 * 1024;
  const inputs = {
    "spaces": " ".repeat(kb), "newlines": "\n".repeat(kb), "x, spaces, y": "x" + " ".repeat(kb) + "y", "password, spaces": "password" + " ".repeat(kb),
    "password=, spaces": "password=" + " ".repeat(kb), "password=, spaces, a quote": "password=" + " ".repeat(kb) + "'", "a quote, spaces, a value": "'" + " ".repeat(kb) + "abcdefgh",
    "tab/CR/LF/space repeated": "\t\r\n ".repeat(kb / 4), "\"= \" repeated": "= ".repeat(kb / 2), "\"password: \\n\" repeated": "password: \n".repeat(kb / 11),
  };
  for (const [shape, s] of Object.entries(inputs)) {
    for (const [name, run] of primitives(s)) {
      const ms = cpuMs(run);
      assert.ok(ms < FAST_MS, `${name} used ${Math.round(ms)} ms of CPU on 260 KB of ${shape} (quadratic: tens of seconds)`);
    }
  }
  // …and a secret after such a run is still found, the value only.
  const { text } = redact(`${" ".repeat(kb)}password = ${"\n".repeat(kb)}"hunter2hunter2"`);
  assert.ok(text.endsWith(`"[REDACTED:secret_assignment]"`) && !text.includes("hunter2"), text.slice(-60));
});

test("a 260 KB token is scanned in linear time — every input that made a built-in detector quadratic", () => {
  const kb = 260 * 1024;
  const inputs = ["a".repeat(kb), "a.".repeat(kb / 2), "a-".repeat(kb / 2), "eyJ-".repeat(kb / 4), "0123456789abcdef".repeat(kb / 16), "a".repeat(kb) + "@", "x@" + "a".repeat(kb), "1".repeat(kb), "https://" + "a".repeat(kb)];
  for (const s of inputs) {
    for (const [name, run] of primitives(s)) {
      const ms = cpuMs(run);
      assert.ok(ms < FAST_MS, `${name} used ${Math.round(ms)} ms of CPU on ${JSON.stringify(s.slice(0, 12))}… (${s.length} chars; quadratic: tens of seconds)`);
    }
  }
  // …and the matches are still found around such a run.
  const hits = scanText(`${"a".repeat(kb)} mail bob@example.org now`);
  assert.equal(find(hits, "email")?.count, 1);
});

// private_key's `(?:[\s\S]*?-----END …PRIVATE KEY-----)?` scans to the end of the input from EVERY BEGIN header that
// has no END after it: headers × length, quadratic (≈ 10 s for 1 MB of header lines through the gate, ≈ 40 s for 2 MB
// — past Claude Code's 30 s hook timeout, where it runs the tool). It is driven instead — each header, then the first
// END after it, each stretch read once, with the two halves of its own regex — and must return exactly what the regex
// returns, for the regex as it is and for an edited one.
const PK = (kind, type = "") => "-----" + kind + " " + type + "PRIVATE KEY" + "-----";
// The key types a private_key regex lists ("RSA ", "EC ", …), read from its source, plus "" (no type): a type added to
// the regex is then in every corpus below without editing this file.
function pkTypes(d) {
  const lists = [...d.rx.source.matchAll(/\(\?:((?:[A-Z0-9]+ \|)*[A-Z0-9]+ )\)\?/g)].map((m) => m[1].split("|"));
  assert.equal(lists.length, 2, `${d.rx.source}: expected a key-type list in the header and one in the END line`);
  return ["", ...new Set(lists.flat())];
}
// Every BEGIN(a) + body + END(b) pair (a and b may differ), every lone header and lone END line, for every listed type.
function pkPairs(d) {
  const types = pkTypes(d);
  const out = [];
  for (const a of types) {
    out.push(PK("BEGIN", a), PK("END", a), PK("BEGIN", a) + "\nMIIE\n");
    for (const b of types) out.push(PK("BEGIN", a) + "\nMIIE\n" + PK("END", b), PK("BEGIN", a) + PK("BEGIN", b) + "x" + PK("END", a) + PK("BEGIN", b));
  }
  return out;
}
const PK_FIXED = ["", PK("BEGIN") + PK("BEGIN") + "x" + PK("END") + PK("BEGIN"), PK("BEGIN", "RSA ") + "x" + PK("END", "EC ") + PK("END"),
  PK("END") + PK("BEGIN"), PK("BEGIN") + PK("END").slice(0, -1), PK("BEGIN").slice(0, -1) + PK("END"),
  PK("BEGIN") + "\n" + PK("BEGIN") + "\n" + PK("END") + "\n" + PK("BEGIN") + "\n", PK("BEGIN") + PK("END") + PK("END") + PK("BEGIN") + "-" + PK("END")];
// The driver `matchesOf` (detectorMatches of this module, or of a copy) returns exactly `d.rx`'s matches: on the fixed
// cases, on every pair, and on seeded strings over every header, END line and loose part of them, for every type.
function assertPkDriven(d, matchesOf, seed) {
  for (const s of [...PK_FIXED, ...pkPairs(d)]) assert.deepEqual(matchesOf(s, d), viaRegex(s, d), JSON.stringify(s));
  const alphabet = [...pkTypes(d).flatMap((t) => [PK("BEGIN", t), PK("END", t), t].filter(Boolean)),
    "-----BEGIN ", "-----END ", "PRIVATE KEY-----", "PRIVATE ", "KEY", "-----", "--", "-", "x", "MIIE", "\n", " ", "\r\n"];
  const rnd = seeded(seed);
  for (let n = 0; n < 6000; n++) {
    let s = "";
    const len = Math.floor(rnd() * 12);
    for (let i = 0; i < len; i++) s += alphabet[Math.floor(rnd() * alphabet.length)];
    assert.deepEqual(matchesOf(s, d), viaRegex(s, d), JSON.stringify(s));
  }
}
test("private_key: detectorMatches returns exactly the regex's matches (index + text)", () => {
  const d = DETECTORS.find((x) => x.id === "private_key");
  const types = pkTypes(d);
  for (const t of ["RSA ", "EC ", "OPENSSH ", "DSA ", "PGP "]) assert.ok(types.includes(t), `the corpus has the ${t}type`);
  assertPkDriven(d, detectorMatches, 0x9e4b);
  // A whole block of every type is redacted, END line and all: no key material is left.
  for (const t of types) assert.equal(redact(`a ${PK("BEGIN", t)}\nMIIEkeymaterial\n${PK("END", t)} b`).text, "a [REDACTED:private_key] b", `${t || "untyped "}block`);
  // The same matches drive redact: a whole block (header to END) and a lone header are each one hit.
  const block = PK("BEGIN") + "\nMIIEkeymaterial\n" + PK("END");
  const r = redact(`a ${block} b ${PK("BEGIN")} c`);
  assert.equal(r.text, "a [REDACTED:private_key] b [REDACTED:private_key] c");
  assert.equal(find(r.hits, "private_key")?.count, 2);
});

// A copy of detectors.mjs whose DETECTORS line for detector `id` alone carries `rx` — the edit a maintainer makes (with
// the same edit to the API's detectors.ts, which scripts/detectors-parity.test.mjs requires), nothing else touched.
const DETECTORS_SRC = readFileSync(new URL("./detectors.mjs", import.meta.url), "utf8");
function withRegex(id, rx) {
  const line = new RegExp(String.raw`(\{ id: "${id}", category: "\w+", rx: )\/.+\/[a-z]*( \},\n)`);
  assert.match(DETECTORS_SRC, line, `the ${id} line of DETECTORS`);
  assert.ok(DETECTORS_SRC.includes(`from "./log.mjs";`), "detectors.mjs imports ./log.mjs");
  const src = DETECTORS_SRC.replace(line, (_, head, tail) => head + String(rx) + tail)
    .replace(`from "./log.mjs";`, `from ${JSON.stringify(new URL("./log.mjs", import.meta.url).href)};`);
  return import("data:text/javascript;base64," + Buffer.from(src).toString("base64"));
}

test("private_key: an edit to its regex reaches its driver (a copy of this module with PKCS#8's ENCRYPTED type added)", async () => {
  const rx = /-----BEGIN (?:ENCRYPTED |RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----(?:[\s\S]*?-----END (?:ENCRYPTED |RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----)?/g;
  const m = await withRegex("private_key", rx);
  const d = m.DETECTORS.find((x) => x.id === "private_key");
  assert.equal(String(d.rx), String(rx), "the copy carries the edited regex");
  assert.ok(m.isDriven(d), "the edited regex is still driven: still linear");
  assert.ok(pkTypes(d).includes("ENCRYPTED "));
  assertPkDriven(d, m.detectorMatches, 0xe4c);
  assert.equal(m.redact(`a ${PK("BEGIN", "ENCRYPTED ")}\nMIIFkeymaterial\n${PK("END", "ENCRYPTED ")} b`).text, "a [REDACTED:private_key] b");
});

test("private_key: a regex of another shape keeps its plain regex (correct, not linear) and is reported undriven", async () => {
  // None of these is HEADER(?:[\s\S]*?END)? as the driver needs it, and a driver built from any of them would differ
  // from its regex on the pairs: so no driver is built, and the test that every quadratic built-in is driven fails.
  const shapes = {
    "the END line is required": /-----BEGIN (?:RSA |EC )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC )?PRIVATE KEY-----/g,
    "a \"|\" outside the type group": /-----BEGIN (?:RSA |EC )?PRIVATE KEY-----|-----BEGIN X-----(?:[\s\S]*?-----END (?:RSA |EC )?PRIVATE KEY-----)?/g,
    "the sticky flag": /-----BEGIN (?:RSA |EC )?PRIVATE KEY-----(?:[\s\S]*?-----END (?:RSA |EC )?PRIVATE KEY-----)?/gy,
  };
  for (const [shape, rx] of Object.entries(shapes)) {
    const m = await withRegex("private_key", rx);
    const d = m.DETECTORS.find((x) => x.id === "private_key");
    assert.equal(String(d.rx), String(rx), shape);
    assert.equal(m.isDriven(d), false, `${shape}: undriven`);
    for (const s of [...PK_FIXED, ...pkPairs(d)]) assert.deepEqual(m.detectorMatches(s, d), viaRegex(s, d), `${shape}: ${JSON.stringify(s)}`);
  }
});

// ---- an edit to email, url_credentials, jwt or secret_assignment reaches its driver ---------------------------------
// These four are tried only where their regex can start (`start`) and, for the first three, past the rest of a run once
// an attempt there fails (`run`). Typed by hand next to the regex, those two would go stale when the regex is edited: a
// widened regex can start where the old `start` never looks, and a narrowed run ends before the old `run` stops, so the
// driver skips a real match start — a DLP miss, which the corpora above only catch if they happen to build such input.
// So each edit below runs on a copy of this module whose DETECTORS line alone carries it, and the copy must stay driven
// and return exactly its regex's matches: on fixed strings that hit the edit (they match differently under the edited
// and the original regex) and on seeded strings over the base alphabet, those strings and the edit's characters.
// Built from parts so no line here is itself a secret.
const cat = (...p) => p.join("");
const jwtOf = (head) => cat(head, "a".repeat(9), ".", "b".repeat(9), ".", "c".repeat(9));
const EDITS = [
  { id: "email", edit: "widened: RFC 5322 also allows ! # ' in the local part", rx: /[a-zA-Z0-9._%+!#'-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g,
    fixed: [cat("!a", "@x.io"), cat("#", "@x.io"), cat("a!b", "@x.io"), cat("x '", "'@x.io"), cat("!", "#", "'", "@x.io")], extra: ["!", "#", "'"] },
  { id: "email", edit: "narrowed: no dot in the local part", rx: /[a-zA-Z0-9_%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g,
    fixed: [cat("a.b", "@x.io"), cat("first.last", "@x.io"), cat(".", "@x.io")], extra: [] },
  // A "|" inside a group is not one between whole alternatives: the driver must keep it.
  { id: "email", edit: "internationalised top-level domains, a \"|\" inside a group", rx: /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.(?:xn--[a-z0-9]+|[a-zA-Z]{2,})/g,
    fixed: [cat("a", "@x.xn--p1ai"), cat("a.b", "@x.xn--90ae.io")], extra: ["xn--", "p1ai"] },
  { id: "url_credentials", edit: "widened: an underscore in the scheme", rx: /\b[a-z_][a-z0-9+._-]*:\/\/[^\s/:@]+:[^\s/@]+@/gi,
    fixed: [cat("_x:", "//u:p@h"), cat("a_b:", "//u:p@h"), cat("__:", "//u:p@h"), cat("1_", "x:", "//u:p@h")], extra: ["_x", "u:p"] },
  { id: "url_credentials", edit: "narrowed: no dot in the scheme", rx: /\b[a-z][a-z0-9+-]*:\/\/[^\s/:@]+:[^\s/@]+@/gi,
    fixed: [cat("ab.cd:", "//u:p@h"), cat("svn.ssh:", "//u:p@h")], extra: ["u:p"] },
  { id: "jwt", edit: "widened: no \\b before eyJ, so a token glued to an identifier is found", rx: /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    fixed: [cat("x_", jwtOf("eyJ")), cat("token", jwtOf("eyJ")), jwtOf("eyJ")], extra: ["a".repeat(8)] },
  { id: "jwt", edit: "narrowed: no - in a segment", rx: /\beyJ[A-Za-z0-9_]{8,}\.[A-Za-z0-9_]{8,}\.[A-Za-z0-9_]{8,}\b/g,
    fixed: [cat("eyJ-", jwtOf("eyJ")), cat("eyJ", "a".repeat(5), "-", jwtOf("eyJ"))], extra: ["a".repeat(8)] },
  { id: "secret_assignment", edit: "widened: backtick-quoted values",
    rx: /(?<=(?:secret_access_key|password|passwd|pwd|client_secret|api_secret|api[_-]?key|apikey|secret|access_token|auth_token|private_token)["'`]?\s*[:=]\s*["'`]?)[^\s"'`]{6,}/gi,
    fixed: [cat("password", "=", "`", "abcdefgh", "`"), cat("secret", ": ", "`", "abcdefgh"), cat("pwd", "`", "=", "abcdefgh")], extra: ["`"] },
];
const sameMatches = (a, b) => JSON.stringify(a) === JSON.stringify(b);

test("an edit to a driven regex reaches its driver (copies of this module with each regex widened or narrowed)", async (t) => {
  for (const [n, { id, edit, rx, fixed, extra }] of EDITS.entries()) {
    await t.test(`${id}, ${edit}`, async () => {
      const m = await withRegex(id, rx);
      const d = m.DETECTORS.find((x) => x.id === id);
      assert.equal(String(d.rx), String(rx), "the copy carries the edited regex");
      assert.ok(m.isDriven(d), "the edited regex is still driven: still linear");
      // The same reader in this module (the copy counts as another module in coverage, this one as detectors.mjs).
      assert.ok(DRIVER_READERS[id](rx), "this module's reader builds a driver from it too");
      const was = DETECTORS.find((x) => x.id === id);
      assert.ok(fixed.some((s) => !sameMatches(viaRegex(s, d), viaRegex(s, was))), "the fixed strings hit the edit");
      for (const s of fixed) assert.deepEqual(m.detectorMatches(s, d), viaRegex(s, d), JSON.stringify(s));
      const alphabet = [...(id === "secret_assignment" ? SA_ALPHABET : ALPHABET), ...fixed, ...extra];
      const rnd = seeded(0xed17 + n);
      for (let i = 0; i < 3000; i++) {
        let s = "";
        const len = Math.floor(rnd() * 8);
        for (let k = 0; k < len; k++) s += alphabet[Math.floor(rnd() * alphabet.length)];
        assert.deepEqual(m.detectorMatches(s, d), viaRegex(s, d), JSON.stringify(s));
      }
    });
  }
});

// Regexes no driver may be built from: shapes where a driver would skip a start the regex matches at, and atoms the
// shape reader does not read. Each keeps its plain regex (correct, not linear) and is reported undriven, so "every
// built-in that backtracks quadratically is driven" fails until a driver fits it again.
const UNDRIVEN = [
  { id: "email", shape: "a bounded run (at most 64 characters before the @: 70 fail from the first, match from the seventh)",
    rx: /[a-zA-Z0-9._%+-]{1,64}@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, fixed: [cat("a".repeat(70), "@x.io"), cat("a".repeat(64), "@x.io")] },
  { id: "email", shape: "an optional run that leads (a match can start at the @, which the run class lacks)",
    rx: /[a-zA-Z0-9._%+-]*@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, fixed: [cat(" ", "@x.io"), cat("a", "@x.io")] },
  { id: "email", shape: "the sticky flag", rx: /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/gy, fixed: [cat("a", "@x.io"), cat(" a", "@x.io")] },
  { id: "email", shape: "the v flag (its classes are read differently)", rx: /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/gv,
    fixed: [cat("a", "@x.io")] },
  // The "|" comes after a group, a "(" in a class and an escaped "(": none of them opens a group the "|" is inside.
  { id: "url_credentials", shape: "a \"|\" between whole alternatives (a scheme-less //user:pass@ need not start with a letter)",
    rx: /\b[a-z][a-z0-9+.-]*:\/\/(?:[^\s/:@(]+)\(?:[^\s/@]+@|\/\/[^\s/:@]+:[^\s/@]+@/gi, fixed: [cat(" /", "/u:p@h"), cat("x:", "//u:p@h")] },
  { id: "url_credentials", shape: "a group around the scheme's first letter (not read)", rx: /\b(?:[a-z])[a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/gi,
    fixed: [cat("x:", "//u:p@h")] },
  { id: "jwt", shape: "a bounded segment (at most 512 characters)", rx: /\beyJ[A-Za-z0-9_-]{8,512}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    fixed: [cat("eyJ", "a".repeat(510), "-", jwtOf("eyJ"))] },
  { id: "jwt", shape: "a literal head that can start again inside itself, with letters its run class lacks", rx: /aba[x]*!/g,
    fixed: ["ababa!", "abaxx!", "abababa!"] },
  { id: "secret_assignment", shape: "an optional value (it also matches empty, where no value character starts)",
    rx: /(?<=(?:password|secret)["']?\s*[:=]\s*["']?)[^\s"']*/gi, fixed: [cat("password", "="), cat("secret", ": ", "abcdefgh")] },
  { id: "secret_assignment", shape: "a lookbehind whose last required character is inside its keyword group",
    rx: /(?<=(?:password|secret)\s*)[^\s"']{6,}/gi, fixed: [cat("password", "abcdefgh"), cat("secret", " ", "abcdefgh")] },
  // Read as two code units, the key would make its low half the last required character: under the u flag no such
  // character precedes a value, the whole key does.
  { id: "secret_assignment", shape: "an astral literal in the lookbehind under the u flag (one character, two code units)",
    rx: /(?<=(?:password|secret)\s*🔑\s*)[^\s"']{6,}/giu, fixed: [cat("password", "🔑", "abcdefgh"), cat("secret", " 🔑 ", "abcdefgh")] },
  // Read as three atoms, \x3d would make "d" the last required character before a value: it is "=".
  { id: "secret_assignment", shape: "a lookbehind atom the reader does not read (\\x3d for =)",
    rx: /(?<=(?:password|secret)\s*\x3d\s*)[^\s"']{6,}/gi, fixed: [cat("password", "=", "abcdefgh"), cat("secret", "d", "abcdefgh")] },
];

test("a driven detector's regex of another shape keeps its plain regex (correct, not linear) and is reported undriven", async (t) => {
  for (const { id, shape, rx, fixed } of UNDRIVEN) {
    await t.test(`${id}, ${shape}`, async () => {
      const m = await withRegex(id, rx);
      const d = m.DETECTORS.find((x) => x.id === id);
      assert.equal(String(d.rx), String(rx), "the copy carries the edited regex");
      assert.equal(m.isDriven(d), false, "undriven");
      assert.equal(DRIVER_READERS[id](rx), null, "this module's reader refuses it too");
      assert.ok(fixed.some((s) => viaRegex(s, d).length), "the fixed strings match");
      for (const s of fixed) assert.deepEqual(m.detectorMatches(s, d), viaRegex(s, d), JSON.stringify(s));
    });
  }
});

// Linear matching takes ≈ 50–150 ms of CPU per primitive on these 2 MB inputs (coverage run included); the quadratic
// regex took ≈ 17 s for the first input's scanText + redact alone. Measured as CPU per primitive (cpuMs above), so a
// loaded host cannot fail it. The bound keeps ≈ 7× headroom, close to the ≈ 625 ms a call this test first allowed.
const PK_FAST_MS = 1000;
test("2 MB of BEGIN PRIVATE KEY header lines with no END is scanned in linear time in every scan primitive (was minutes)", () => {
  const size = 2 * 1024 * 1024;
  const fill = (unit) => unit.repeat(Math.ceil(size / unit.length));
  const inputs = [fill(PK("BEGIN") + "\n"), fill(PK("BEGIN", "RSA ")), fill(PK("BEGIN") + "x".repeat(40) + "\n"), fill(PK("END") + PK("BEGIN"))];
  for (const s of inputs) {
    for (const [name, run] of primitives(s)) {
      const ms = cpuMs(run);
      assert.ok(ms < PK_FAST_MS, `${name} used ${Math.round(ms)} ms of CPU on ${JSON.stringify(s.slice(0, 40))}… (${s.length} chars; quadratic: tens of seconds)`);
    }
  }
  // …and an END after such a run is still found: as with the regex, the first header's match runs to it (one hit).
  const d = DETECTORS.find((x) => x.id === "private_key");
  const s = fill(PK("BEGIN") + "\n") + "MIIE\n" + PK("END") + "\n" + PK("BEGIN");
  assert.deepEqual(detectorMatches(s, d), viaRegex(s, d));
  assert.equal(find(scanText(s), "private_key")?.count, 2);
});

// ---- custom detectors run inside a time limit ---------------------------------------------------------------------
// Admin-defined patterns run on this same backtracking engine, synchronously, so the gate's watchdog cannot stop one.
// The API accepts any pattern that compiles under RE2, which runs (a+)+$ in linear time on the server, so accepts it;
// here (a+)+$ on 40 characters runs for hours, past every hook timeout, where the agent runs the tool ungoverned. Each
// custom pass therefore runs inside a vm time limit.
const CATASTROPHIC = { id: "cd_legacy", name: "legacy", category: "secret", pattern: "(a+)+$" };
const EMP = { id: "cd_emp", name: "Employee id", category: "pii", pattern: "EMP-\\d{6}" };
// (a+)+$ tries ~2^30 ways to split the run before it fails: ≈ 14 s of CPU on a laptop, doubling per added "a".
const STALL = "a".repeat(30) + "!";

test("a catastrophic custom pattern cannot stall a scan: it is dropped at its time limit and everything else still runs", () => {
  const logged = [];
  setCustomDetectors([CATASTROPHIC, EMP, { id: "cd_bad", pattern: "(" }], { log: (...a) => logged.push(a) });
  try {
    const text = `${STALL} EMP-123456 key ${AWS}`;
    let hits;
    const ms = cpuMs(() => { hits = scanText(text); });
    assert.ok(ms < CUSTOM_PASS_MS * 4, `the first scan used ${Math.round(ms)} ms of CPU (the pattern alone: ≈ 14 s)`);
    assert.equal(find(hits, "cd_legacy"), undefined, "the dropped detector reports nothing");
    assert.equal(find(hits, "cd_bad"), undefined, "a pattern that does not compile is skipped, as before");
    assert.equal(find(hits, "cd_emp")?.count, 1, "the other custom detector still runs");
    assert.ok(find(hits, "aws_key"), "the built-ins still run");
    // Dropped for the rest of the run: no later pass spends its limit again, in any primitive.
    const later = cpuMs(() => {
      assert.equal(find(scanText(text), "cd_legacy"), undefined);
      const out = processOutput(text);
      assert.ok(out.text.startsWith(`${STALL} EMP-123456 key `) && !out.text.includes(AWS), out.text);
      assert.equal(find(out.hits, "cd_legacy"), undefined);
      assert.equal(find(out.hits, "cd_emp")?.action, "log");
      assert.equal(find(processPrompt(text).hits, "cd_legacy"), undefined);
      assert.ok(redact(text).text.endsWith("key [REDACTED:aws_key]"));
      assert.deepEqual(tokenizeSecrets(text).hits.map((h) => h.detector), ["aws_key", "cd_emp"]);
    });
    assert.ok(later < CUSTOM_PASS_MS, `the later scans used ${Math.round(later)} ms of CPU`);
    // Logged once, as metadata only — which detector and why, never the pattern or the scanned text.
    assert.deepEqual(logged, [["warn", "dlp.custom_detector_dropped", { detector: "cd_legacy", reason: "timeout", limitMs: CUSTOM_PASS_MS }]]);
  } finally {
    setCustomDetectors([]);
  }
});

test("a custom detector's matches and rewrites are exactly its regex's (zero-width matches included)", () => {
  const logged = [];
  setCustomDetectors([EMP, { id: "cd_word", category: "pii", pattern: "\\b", flags: "" }, { id: "cd_tok", category: "secret", pattern: "tok-[a-z]{4}", flags: "gi" }], { log: (...a) => logged.push(a) });
  try {
    const text = "EMP-123456 and EMP-654321; TOK-abcd";
    assert.deepEqual(Object.fromEntries(scanText(text).map((h) => [h.detector, h.count])), { cd_emp: 2, cd_word: text.match(/\b/g).length, cd_tok: 1 });
    const { text: out, map } = tokenizeSecrets(text);
    assert.equal(out, `EMP-123456 and EMP-654321; ${tokenFor("TOK-abcd")}`);
    assert.equal(map[tokenFor("TOK-abcd")], "TOK-abcd");
    assert.equal(processOutput("x EMP-123456", { cd_emp: "mask" }).text, "x EMP-***56");
    assert.deepEqual(logged, [], "a pattern that finishes in time is never dropped");
  } finally {
    setCustomDetectors([]);
  }
});

test("a custom pass never runs past what is left of the run's total budget", () => {
  const logged = [];
  setCustomDetectors([CATASTROPHIC], { totalMs: 120, log: (...a) => logged.push(a) });
  try {
    const ms = cpuMs(() => scanText(STALL));
    assert.ok(ms < 120 * 4, `used ${Math.round(ms)} ms of CPU`);
    assert.deepEqual(logged, [["warn", "dlp.custom_detector_dropped", { detector: "cd_legacy", reason: "timeout", limitMs: 120 }]]);
  } finally {
    setCustomDetectors([]);
  }
});

test("every custom pass of a run shares one total budget: once it is spent, custom detectors are skipped, logged once", () => {
  const logged = [];
  let t = 0;
  const now = () => (t += 300); // every pass appears to take 300 ms of the run's wall time
  setCustomDetectors([EMP, { ...EMP, id: "cd_emp2" }], { totalMs: 1500, now, log: (...a) => logged.push(a) });
  try {
    const ids = (s) => scanText(s).map((h) => h.detector);
    assert.deepEqual(ids("EMP-123456"), ["cd_emp", "cd_emp2"], "both run: 600 ms spent");
    assert.deepEqual(ids("EMP-123456"), ["cd_emp", "cd_emp2"], "both run: 1200 ms spent");
    assert.deepEqual(ids("EMP-123456"), ["cd_emp"], "one more pass spends the last 300 ms; the next is skipped");
    assert.deepEqual(ids("EMP-123456 key " + AWS), ["aws_key"], "spent: custom detectors are skipped, the built-ins still run");
    assert.deepEqual(logged, [["warn", "dlp.custom_detectors_skipped", { reason: "the run's custom-detector budget is spent", totalMs: 1500 }]]);
    setCustomDetectors([EMP], { totalMs: 1500, now });
    assert.deepEqual(ids("EMP-123456"), ["cd_emp"], "a new detector set starts a new budget");
  } finally {
    setCustomDetectors([]);
  }
});

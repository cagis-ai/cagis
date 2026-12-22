// PII / secret detectors — KEEP IN SYNC with platform/apps/api/src/dlp/detectors.ts.
// Used by the PreToolUse hook to scan tool inputs LOCALLY. Only {detector, category, count}
// metadata is ever sent to the server — the matched value never leaves the machine.
import { createHash } from "node:crypto";

export const DETECTORS = [
  // URL-embedded credentials + Authorization tokens — MUST precede `email` (a dotted-domain host would
  // otherwise let the email detector partially consume `PASSWORD@host.tld` and leak the userinfo).
  // Keep identical to platform/apps/api/src/dlp/detectors.ts (detectors-parity.test.mjs enforces it).
  { id: "url_credentials", category: "secret", rx: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/gi },
  { id: "auth_header", category: "secret", rx: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]{16,}={0,2}/g },
  { id: "email", category: "pii", rx: /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g },
  // credit_card & ssn run BEFORE phone (order matters — detectors replace sequentially). The phone
  // matcher must not swallow card/SSN/IP shapes; keeping the specific ones first also lets them
  // consume their own matches first when PII is tokenized.
  { id: "credit_card", category: "pii", rx: /\b\d(?:[ -]?\d){12,18}\b/g },
  { id: "ssn", category: "pii", rx: /\b\d{3}-\d{2}-\d{4}\b/g },
  // Phone: require a formatted 3-3-4 grouping (optional country code) OR an E.164 +number — NOT a
  // bare digit run. This stops it mislabelling SSNs, credit cards, IPs, dates, and IDs as "phone".
  { id: "phone", category: "pii", rx: /(?<!\d)(?:\+\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}(?!\d)|(?<!\d)\+\d{7,15}(?!\d)/g },
  { id: "aws_key", category: "secret", rx: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: "private_key", category: "secret", rx: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----(?:[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----)?/g },
  { id: "jwt", category: "secret", rx: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  // Provider keys allow internal hyphens (sk-proj-…, sk-ant-…, sk-test-…) so the whole key is
  // captured; generic keyword keys stay strict-alnum so hyphenated English ("token-based-…") isn't
  // flagged as a secret.
  { id: "api_key", category: "secret", rx: /\b(?:sk|pk|rk)-[A-Za-z0-9-]{16,}\b|\b(?:api|key|token|secret)[-_][A-Za-z0-9]{16,}\b/gi },
  { id: "slack_token", category: "secret", rx: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { id: "github_token", category: "secret", rx: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/g },
  { id: "google_api_key", category: "secret", rx: /\bAIza[0-9A-Za-z_-]{35}/g },
  // Assignment-style secrets (DB_PASSWORD=…, aws_secret_access_key: …). Lookbehind so only the
  // VALUE is matched/tokenized, not the variable name. No leading \b — the keyword is often
  // preceded by an underscore (DB_PASSWORD). Min 6 chars to skip "secret: true" noise.
  { id: "secret_assignment", category: "secret", rx: /(?<=(?:secret_access_key|password|passwd|pwd|client_secret|api_secret|api[_-]?key|apikey|secret|access_token|auth_token|private_token)["']?\s*[:=]\s*["']?)[^\s"']{6,}/gi },
];

// Post-match validation for detectors whose regex is deliberately permissive because a regex alone can't
// express the rule (a credit card needs a Luhn checksum). A regex match is only a real hit when the
// validator passes — this stops long IDs / order numbers being flagged as cards. Keep IDENTICAL to the
// server side (platform/apps/api/src/dlp/detectors.ts).
function luhnValid(value) {
  const d = String(value).replace(/\D/g, "");
  if (d.length < 13 || d.length > 19) return false;
  let sum = 0, dbl = false;
  for (let i = d.length - 1; i >= 0; i--) { let n = d.charCodeAt(i) - 48; if (dbl) { n *= 2; if (n > 9) n -= 9; } sum += n; dbl = !dbl; }
  return sum % 10 === 0;
}
const VALIDATORS = { credit_card: luhnValid };

// Email allowlist (org DLP policy): internal domains / specific addresses that should NOT be flagged as
// PII — kills the "my own / internal email" noise while STILL catching external addresses. Set from the
// cached policy by each hook via setEmailAllowlist(), same path as custom detectors. Keep IDENTICAL to
// the server side (platform/apps/api/src/dlp/detectors.ts).
let EMAIL_ALLOW_DOMAINS = new Set();
let EMAIL_ALLOW_ADDRS = new Set();
export function setEmailAllowlist(list) {
  EMAIL_ALLOW_DOMAINS = new Set((list?.domains || []).map((d) => String(d).trim().toLowerCase().replace(/^@/, "")).filter(Boolean));
  EMAIL_ALLOW_ADDRS = new Set((list?.addresses || []).map((a) => String(a).trim().toLowerCase()).filter(Boolean));
}
function emailAllowed(m) {
  const e = String(m).trim().toLowerCase();
  if (EMAIL_ALLOW_ADDRS.has(e)) return true;
  const at = e.lastIndexOf("@");
  if (at < 0) return false;
  const dom = e.slice(at + 1);
  for (const d of EMAIL_ALLOW_DOMAINS) if (dom === d || dom.endsWith("." + d)) return true; // domain + subdomains
  return false;
}
const passes = (id, m) => {
  if (VALIDATORS[id] && !VALIDATORS[id](m)) return false; // e.g. credit_card needs a valid Luhn checksum
  if (id === "email" && emailAllowed(m)) return false;    // allowlisted internal email → not flagged
  return true;
};
// ---- linear-time matching -------------------------------------------------------------------------------
// A regex runs synchronously, so the gate's watchdog (a timer) cannot interrupt it. email, url_credentials and
// jwt backtrack quadratically on a long run of their leading character class: the engine retries every start
// inside the run, and each retry re-reads the rest of the run (email: ≈ 0.5 s per 32 KB of ANY long token —
// a hex blob, a minified line; ≈ 36 s for one 260 KB token, past Claude Code's 30 s hook timeout, where Claude
// Code runs the tool). They are matched with the SAME regex (sticky), driven so each run is tried once: for
// these three, a failed attempt at a valid start in a run means every later start in that run fails too —
// the leading greedy run must reach the run's end (the next pattern char — "@", ":" or "." — is outside the
// class), so the rest of the match does not depend on where in the run it started (jwt's {8,} length can only
// get shorter). detectors.test.mjs checks the result is identical to the plain regex's. The regexes are
// untouched (server parity: scripts/detectors-parity.test.mjs). Custom detectors are bounded separately (below).
const RUN_SKIP = new Map();
for (const [id, start, run] of [
  ["email", /[a-zA-Z0-9._%+-]/y, /[a-zA-Z0-9._%+-]+/y],
  ["url_credentials", /\b[a-z]/iy, /[a-z0-9+.-]+/iy],
  ["jwt", /\beyJ/y, /[A-Za-z0-9_-]+/y],
]) {
  const d = DETECTORS.find((x) => x.id === id);
  RUN_SKIP.set(d, { sticky: new RegExp(d.rx.source, d.rx.flags.replace("g", "") + "y"), start, run });
}
// secret_assignment is `(?<=KEYWORD["']?\s*[:=]\s*["']?)VALUE`. V8 matches a lookbehind BACKWARDS from every
// position, so inside a long whitespace run each position re-reads the run back to its start (quadratic: ≈ 3 s per
// 64 KB of spaces or newlines, past Claude Code's 30 s hook timeout at 260 KB). Driven forwards instead, with the
// lookbehind's own body as a plain regex: each keyword + separator match ends at the only position where a value can
// start for that keyword (the separators' greedy end — a shorter \s* leaves whitespace there, a skipped quote leaves
// the quote, and neither is a value character); a keyword cannot overlap a separator; and a value hides every later
// candidate inside it, as the regex's own scan does. So the matches are exactly the regex's (detectors.test.mjs
// checks them against matchAll), and each whitespace run is read once. The regex itself is unchanged (server parity).
const DRIVEN = new Map();
{
  const d = DETECTORS.find((x) => x.id === "secret_assignment");
  const parts = /^\(\?<=(.+)\)(\[\^\\s"'\]\{6,\})$/.exec(d.rx.source);
  if (parts) { // (were the regex to change shape, the detector would keep its plain regex: correct, not linear)
    const flags = d.rx.flags.replace("g", "");
    const key = new RegExp(parts[1], flags + "g");
    const value = new RegExp(parts[2], flags + "y");
    DRIVEN.set(d, (s) => {
      const out = [];
      let last = 0;
      for (const m of s.matchAll(key)) {
        const at = m.index + m[0].length;
        if (at < last) continue; // inside the previous value
        value.lastIndex = at;
        if (value.test(s)) { out.push([at, s.slice(at, value.lastIndex)]); last = value.lastIndex; }
      }
      return out;
    });
  }
}
// private_key is `HEADER(?:[\s\S]*?END)?`. For each header the lazy group scans to the end of the input whenever no END
// line follows it, so a run of headers with no END costs headers × length (≈ 40 s for 2 MB of header lines, past
// Claude Code's 30 s hook timeout). Driven instead: the regex's match at a header is the header plus, when there is
// one, everything up to the end of the FIRST END line that starts at or after the header's end (the lazy group stops
// at the earliest such END; neither part depends on what precedes it). So: find each header, then that END once —
// the next header starts past the END, so each stretch is read once; with no END left, none follows any later header.
{
  const d = DETECTORS.find((x) => x.id === "private_key");
  const parts = /^(-----BEGIN [^()]*\(\?:[^()]*\)\?[^()]*-----)\(\?:\[\\s\\S\]\*\?(-----END [^()]*\(\?:[^()]*\)\?[^()]*-----)\)\?$/.exec(d.rx.source);
  if (parts) { // (were the regex to change shape, the detector would keep its plain regex: correct, not linear)
    const flags = d.rx.flags.replace("g", "");
    const header = new RegExp(parts[1], flags + "g");
    const end = new RegExp(parts[2], flags + "g");
    DRIVEN.set(d, (s) => {
      const out = [];
      let noEnd = false;
      header.lastIndex = 0;
      for (let h; (h = header.exec(s));) {
        const at = h.index + h[0].length;
        let e = null;
        if (!noEnd) { end.lastIndex = at; e = end.exec(s); noEnd = !e; }
        const stop = e ? e.index + e[0].length : at;
        out.push([h.index, s.slice(h.index, stop)]);
        header.lastIndex = stop;
      }
      return out;
    });
  }
}
const linear = (d) => RUN_SKIP.has(d) || DRIVEN.has(d);
// Every match of detector `d` in `s`, in order: [[index, text], …] — exactly what `s.matchAll(d.rx)` yields.
export function detectorMatches(s, d) {
  const lb = DRIVEN.get(d);
  if (lb) return lb(s);
  const k = RUN_SKIP.get(d);
  if (!k) return [...s.matchAll(new RegExp(d.rx.source, d.rx.flags.includes("g") ? d.rx.flags : d.rx.flags + "g"))].map((m) => [m.index, m[0]]);
  const out = [];
  for (let pos = 0; pos < s.length;) {
    k.sticky.lastIndex = pos;
    const m = k.sticky.exec(s);
    if (m) { out.push([pos, m[0]]); pos += m[0].length || 1; continue; }
    k.start.lastIndex = pos;
    if (k.start.test(s)) { k.run.lastIndex = pos; k.run.test(s); pos = Math.max(pos + 1, k.run.lastIndex); } // the run failed
    else pos++;
  }
  return out;
}
const splice = (s, matches, fn) => {
  let out = "", last = 0;
  for (const [i, m] of matches) { out += s.slice(last, i) + fn(m); last = i + m.length; }
  return out + s.slice(last);
};
// `s.replace(d.rx, fn)` with the same matches (fn gets the matched text only, as every caller here uses it) →
// { text, overrun }; overrun: a custom detector ran out of the scan's time budget (customDetectorMatches).
function replaceMatches(s, d, fn, budget) {
  if (d.custom) { const { matches, overrun } = customDetectorMatches(s, d, budget); return { text: splice(s, matches, fn), overrun }; }
  return { text: linear(d) ? splice(s, detectorMatches(s, d), fn) : s.replace(d.rx, (m) => fn(m)), overrun: false };
}
// The matched texts that pass d's validator → { found, overrun }.
function validMatches(s, d, budget) {
  const { matches, overrun } = d.custom ? customDetectorMatches(s, d, budget) : { matches: linear(d) ? detectorMatches(s, d) : null, overrun: false };
  return { found: (matches ? matches.map(([, m]) => m) : s.match(d.rx) || []).filter((x) => passes(d.id, x)), overrun };
}

// ---- admin-defined custom detectors, loaded from the cache by each hook before scanning ------------------------
// An admin's pattern is arbitrary, and ordinary ones are quadratic on one long token or line (an internal-email rule
// `[A-Za-z0-9._%+-]+@acme\.com`, `.*confidential.*`, `\w*codename\w*`: ≈ 9 s per 128 KB; 260 KB in one Bash command
// held the gate 46 s, past Claude Code's 30 s hook timeout, where it runs the tool — the watchdog, a timer, cannot
// pre-empt a synchronous regex). So a custom pattern is bounded twice:
//   • it runs over windows. Each window owns `chunk` characters of match starts and also sees `margin` characters on
//     either side; the scan resumes where the previous match ended, as the regex's own scan does. The cost is then
//     linear in the input (× the window), and the matches are the regex's own whenever a match and the context it
//     reads fit in the margin (a longer match is cut at the window's edge: still a hit). An input of up to `chunk`
//     characters is one window: exactly the regex.
//   • the custom detectors of one scan share a time budget, checked before each window. Past it, a detector's rest is
//     left unscanned and counted as one more hit, so that detector's own action applies (toward ask / deny / redact)
//     instead of the scan outliving the agent's hook timeout.
// Not bounded: a pattern that backtracks catastrophically (`(a+)+b`) inside ONE window — that needs a worker with a
// hard time limit, or the server rejecting such patterns when the admin saves them.
const CUSTOM_DEFAULTS = Object.freeze({ chunk: 4096, margin: 256, budgetMs: 3000, now: () => performance.now() });
let CUSTOM = [];
let CUSTOM_OPTS = CUSTOM_DEFAULTS;
// `opts` ({ chunk, margin, budgetMs, now }) is a test seam: every hook passes the list only, which restores the defaults.
export function setCustomDetectors(list, opts = {}) {
  CUSTOM = [];
  CUSTOM_OPTS = { ...CUSTOM_DEFAULTS, ...opts };
  for (const c of list || []) {
    let flags = String(c.flags || "g");
    if (!flags.includes("g")) flags += "g";
    try { CUSTOM.push({ id: c.id, name: c.name, category: c.category === "secret" ? "secret" : "pii", rx: new RegExp(c.pattern, flags), custom: true }); } catch { /* skip bad regex */ }
  }
}
const allDetectors = () => [...DETECTORS, ...CUSTOM];
// One scan's budget, shared by its custom detectors.
const customBudget = () => ({ deadline: CUSTOM_OPTS.now() + CUSTOM_OPTS.budgetMs });

// Every match of custom detector `d` in `s`, windowed and within `budget` (see above) → { matches: [[index, text], …],
// overrun } — overrun: the budget ran out before all of `s` was scanned (`matches` then holds what was found so far).
export function customDetectorMatches(s, d, budget = customBudget()) {
  const { chunk, margin, now } = CUSTOM_OPTS;
  const rx = new RegExp(d.rx.source, d.rx.flags.includes("g") ? d.rx.flags : d.rx.flags + "g");
  const unicode = rx.unicode || rx.unicodeSets === true;
  const out = [];
  let pos = 0; // where the regex's own scan would resume
  for (let w = 0; ; w += chunk) {
    if (now() > budget.deadline) return { matches: out, overrun: true };
    const last = w + chunk >= s.length;
    const from = Math.max(0, w - margin);
    const slice = s.slice(from, last ? s.length : w + chunk + margin);
    rx.lastIndex = Math.max(pos, w) - from;
    let m;
    while ((m = rx.exec(slice))) {
      const at = from + m.index;
      if (!last && at >= w + chunk) break; // the next window owns it (and sees more of what follows)
      out.push([at, m[0]]);
      pos = at + m[0].length;
      if (m[0] === "") rx.lastIndex += unicode && slice.codePointAt(rx.lastIndex) > 0xffff ? 2 : 1;
    }
    if (last || (rx.sticky && !m)) return { matches: out, overrun: false }; // a sticky scan ends at its first miss
  }
}

export function scanText(text) {
  const s = String(text || "");
  const out = [];
  const budget = customBudget();
  for (const d of allDetectors()) {
    const { found, overrun } = validMatches(s, d, budget);
    const count = found.length + (overrun ? 1 : 0);
    if (count) out.push({ detector: d.id, category: d.category, count });
  }
  return out;
}

// Scan + rewrite in one pass. Detectors in `redactCategories` have their matches replaced
// with [REDACTED:<id>]; others are only counted. Returns { text, hits }. Redaction happens
// locally (the value stays on the machine) — only `hits` metadata is ever reported.
export function redact(text, redactCategories = ["secret"]) {
  let s = String(text || "");
  const hits = [];
  const budget = customBudget();
  for (const d of allDetectors()) {
    let count = 0;
    const r = replaceMatches(s, d, (m) => {
      if (!passes(d.id, m)) return m;
      count++;
      return redactCategories.includes(d.category) ? `[REDACTED:${d.id}]` : m;
    }, budget);
    s = r.text;
    if (r.overrun) count++;
    if (count) hits.push({ detector: d.id, category: d.category, count });
  }
  return { text: s, hits };
}

// Deterministic, opaque token for a value — same value → same token (stable across a
// session and across input/output sides). Chosen to survive an LLM verbatim (no spaces,
// no markup): CGS_<10 hex>.
export function tokenFor(value) {
  return "CGS_" + createHash("sha256").update(String(value)).digest("hex").slice(0, 10);
}

// Partial mask: keep a few edge chars, hide the middle. For DLP "mask" action.
export function maskValue(s) {
  s = String(s);
  return s.length <= 6 ? "***" : s.slice(0, 4) + "***" + s.slice(-2);
}

// Per-detector action resolution + apply, governed by the org policy `overrides`
// ({ detectorId: action }). Absent → baseline. Actions: allow|log|mask|redact|tokenize|block.

// OUTPUT surface (PostToolUse): can rewrite the result. Baseline: secret→`secretBaseline`
// (tokenize unless forced to redact), PII→log. Returns { text, hits, map, block }.
export function processOutput(text, overrides = {}, secretBaseline = "tokenize") {
  let s = String(text || "");
  const hits = [];
  const map = {};
  let block = false;
  const budget = customBudget();
  for (const d of allDetectors()) {
    const action = overrides[d.id] || (d.category === "secret" ? secretBaseline : "log");
    if (action === "allow") continue;
    let count = 0;
    const rewrite = (fn) => { const r = replaceMatches(s, d, fn, budget); s = r.text; if (r.overrun) count++; };
    if (action === "mask") rewrite((m) => { if (!passes(d.id, m)) return m; count++; return maskValue(m); });
    else if (action === "redact") rewrite((m) => { if (!passes(d.id, m)) return m; count++; return `[REDACTED:${d.id}]`; });
    else if (action === "tokenize") rewrite((m) => { if (!passes(d.id, m)) return m; count++; const t = tokenFor(m); map[t] = m; return t; });
    else { const { found, overrun } = validMatches(s, d, budget); count = found.length + (overrun ? 1 : 0); if (action === "block" && count) block = true; }
    if (count) hits.push({ detector: d.id, category: d.category, count, action });
  }
  return { text: s, hits, map, block };
}

// PROMPT surface (UserPromptSubmit): cannot rewrite, only block or allow. Baseline: secret→block,
// PII→log. Any non-"block"/"allow" override degrades to log (you can't mask a prompt in place).
export function processPrompt(text, overrides = {}) {
  const s = String(text || "");
  const hits = [];
  let block = false;
  const budget = customBudget();
  for (const d of allDetectors()) {
    const action = overrides[d.id] || (d.category === "secret" ? "block" : "log");
    if (action === "allow") continue;
    const { found, overrun } = validMatches(s, d, budget);
    const count = found.length + (overrun ? 1 : 0);
    if (!count) continue;
    const blocks = action === "block";
    if (blocks) block = true;
    hits.push({ detector: d.id, category: d.category, count, action: blocks ? "blocked" : "logged" });
  }
  return { hits, block };
}

// Scan + replace SECRET matches with stable tokens (PII is only counted, left in place).
// Returns { text, hits, map } where map is { token: realValue } for the caller's vault.
export function tokenizeSecrets(text) {
  let s = String(text || "");
  const hits = [];
  const map = {};
  const budget = customBudget();
  for (const d of allDetectors()) {
    let count = 0;
    const r = replaceMatches(s, d, (m) => {
      if (!passes(d.id, m)) return m;
      count++;
      if (d.category !== "secret") return m;
      const tok = tokenFor(m);
      map[tok] = m;
      return tok;
    }, budget);
    s = r.text;
    if (r.overrun) count++;
    if (count) hits.push({ detector: d.id, category: d.category, count });
  }
  return { text: s, hits, map };
}

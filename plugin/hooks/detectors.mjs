// PII / secret detectors — KEEP IN SYNC with platform/apps/api/src/dlp/detectors.ts.
// Used by the PreToolUse hook to scan tool inputs LOCALLY. Only {detector, category, count}
// metadata is ever sent to the server — the matched value never leaves the machine.
import { createHash } from "node:crypto";
import { createContext, Script } from "node:vm";
import { log as hookLog } from "./log.mjs";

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
// A regex runs synchronously, so the gate's watchdog (a timer) cannot interrupt it. Five built-ins backtrack
// quadratically on one long run. email, url_credentials and jwt do on a run of their leading character class, because
// the engine retries every start inside the run and each retry re-reads the rest of it (email: ≈ 0.5 s per 32 KB of
// ANY long token — a hex blob, a minified line; ≈ 36 s for one 260 KB token, past Claude Code's 30 s hook timeout,
// where Claude Code runs the tool). secret_assignment does on a whitespace run: its lookbehind is tried at every
// position and scans back over the run (≈ 3 s per 64 KB of spaces or newlines; ≈ 41 s of CPU for 260 KB). private_key
// does on a run of BEGIN headers with no END line: its lazy body `(?:[\s\S]*?END)?` scans to the end of the input from
// every header (headers × length: ≈ 40 s for 2 MB of header lines).
//
// Each of the five has a driver in DRIVERS, keyed by its regex, that returns exactly that regex's matches. Every driver
// is built from its own regex's source, so an edit to a regex reaches its driver, and only from the shape that driver
// needs: a regex of any other shape, or with the sticky or v flag, gets no driver and keeps its plain regex (correct,
// not linear). email, url_credentials, jwt and secret_assignment run the SAME regex (sticky), tried only where it can
// start, so that no start is retried when it provably fails:
//   • `start` finds the next position the regex could start at (a necessary condition, checked in O(1) per position
//     by the engine's own scan). Every position it skips fails the full regex.
//   • email, url_credentials and jwt (runDriver): the source is [\b] LEAD RUN Q REST — an optional \b; a lead that is
//     one class, literal letters and digits, or nothing (RUN then leads, and Q must require it); one class RUN with an
//     unbounded quantifier Q (*, + or {n,}); then any REST with no "|" between whole alternatives. `start` is [\b] LEAD.
//     `run` is LEAD RUN*: after a failed attempt at `at` it skips to the end e of the RUN chars after the lead, because
//     no start in between can match. A match from a later start is its lead, k ≥ n RUN chars, then REST from some p;
//     from `at`, the lead then RUN chars all the way to p (at least k of them) is a match too, so `at` would not have
//     failed. Everything up to p is a RUN char: the run itself, the later start's lead (inside the run when it is one
//     char; each char of a longer literal lead is checked to be a RUN char), then its k chars. A bounded quantifier
//     breaks this (at most 64 chars before an "@": 70 fail from the first and match from the seventh), and so does a
//     "|" between whole alternatives (another alternative need not begin with the lead).
//   • secret_assignment (lookbehindDriver): the source is (?<=[GROUP] TAIL)VALUE Q REST — a lookbehind of an optional
//     (?:…) group, then one-char atoms (a class, an escape such as \s, a literal), each optional or not; a one-char
//     VALUE that Q requires at least once; then any REST with no "|" between whole alternatives. `start` is
//     (?<=LAST)VALUE, where LAST is the tail's atoms from its end back to its last required one: the char just before a
//     match can only come from those (for secret_assignment: a quote, whitespace, ":" or "="). It has no run to skip:
//     `start` alone keeps it linear while VALUE excludes whitespace. Whitespace runs are never tried, and the lookbehind
//     scans back over one only from the next value char (after an optional quote), or from the char after the ":"/"="
//     that follows the run: at most twice.
// private_key is matched by its `drive` instead. Its regex is HEADER(?:[\s\S]*?END)?, and the driver uses the two
// halves, HEADER and END, read from that regex's own source, so an edit to the regex reaches the driver:
//   • its match at a header is the header plus, when there is one, everything up to the end of the FIRST END line that
//     starts at or after the header's end (the lazy group stops at the earliest such END; neither part depends on what
//     precedes it). So `drive` finds each header, then that END once. The next header search starts past the END, so
//     each stretch is read once; and once no END is left, none follows any later header, so none is searched for.
//   • the halves are read only from that shape: each half is "-----BEGIN …-----" or "-----END …-----" with at most one
//     optional group and no "|" outside it, and the regex is not sticky, so neither half can match in a way the whole
//     regex would not. A regex of any other shape gets no driver and keeps its plain regex: correct, not linear.
// Each driver returns exactly its regex's matches: detectors.test.mjs checks every driver against matchAll on seeded
// corpora (private_key's is built from the key types its regex lists), and on copies of this module with an edited
// regex: widened or narrowed ones must stay driven and match their regex, other shapes must keep their plain regex. It
// also checks, through isDriven(), that all five are driven, so a regex edit that loses its driver fails the suite too.
// The regexes in DETECTORS are untouched (server parity: scripts/detectors-parity.test.mjs).
// Custom detectors cannot be driven: they run inside a time limit instead (below).
//
// The shape readers accept only the pieces below, so an atom they cannot read leaves the plain regex rather than a
// driver built from a misread: a class "[…]" (passed on as written), a quantifier, and as a one-char atom a class, an
// escape that is one char (\s, \d, \w, \t, … or an escaped punctuation char) or a literal char (not half of a surrogate
// pair: under the u flag the pair is one char, which two one-unit atoms would misread).
const CLASS = String.raw`\[(?:[^\]\\]|\\[\s\S])*\]`;
const QUANT = String.raw`(?:[?*+]|\{\d+(?:,\d*)?\})\??`;
const ATOM = String.raw`${CLASS}|\\[dDsSwWtnrfv]|\\[^A-Za-z0-9]|[^\\^$.|?*+()[\]{}\uD800-\uDFFF]`;
// The fewest times quantifier `q` repeats its atom (no quantifier: once).
const quantMin = (q) => (q === undefined ? 1 : q[0] === "{" ? parseInt(q.slice(1), 10) : q[0] === "+" ? 1 : 0);
// Whether regex source `src` has a "|" outside every group and class: one between whole alternatives.
function topLevelAlt(src) {
  for (let i = 0, depth = 0, inClass = false; i < src.length; i++) {
    const c = src[i];
    if (c === "\\") i++;
    else if (inClass) inClass = c !== "]";
    else if (c === "[") inClass = true;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "|" && !depth) return true;
  }
  return false;
}
const RUN_SHAPE = new RegExp(String.raw`^(\\b)?(${CLASS}|[A-Za-z0-9]*)(${CLASS})(${QUANT})([\s\S]*)$`);
function runDriver(rx) {
  const p = rx.source.match(RUN_SHAPE);
  if (!p || /[yv]/.test(rx.flags) || !/^(?:[*+]|\{\d+,\})\??$/.test(p[4]) || topLevelAlt(p[5])) return null;
  const [, b = "", lead, run, q] = p;
  const flags = rx.flags.replace("g", "");
  const inRun = new RegExp(run, flags);
  if (lead ? lead[0] !== "[" && ![...lead].every((c) => inRun.test(c)) : quantMin(q) < 1) return null;
  const head = lead || run;
  return { sticky: new RegExp(rx.source, flags + "y"), start: new RegExp(b + head, flags + "g"), run: new RegExp(head + run + "*", flags + "y") };
}
const LOOKBEHIND_SHAPE = new RegExp(String.raw`^\(\?<=(\(\?:(?:[^()\\]|\\[\s\S])*\))?((?:(?:${ATOM})(?:${QUANT})?)*)\)(${ATOM})(${QUANT})?([\s\S]*)$`);
const TAIL_ATOM = new RegExp(String.raw`(${ATOM})(${QUANT})?`, "gy");
function lookbehindDriver(rx) {
  const p = rx.source.match(LOOKBEHIND_SHAPE);
  if (!p || /[yv]/.test(rx.flags) || quantMin(p[4]) < 1 || topLevelAlt(p[5])) return null;
  const tail = [...p[2].matchAll(TAIL_ATOM)];
  const last = tail.findLastIndex((a) => quantMin(a[2]) >= 1);
  if (last < 0) return null;
  const flags = rx.flags.replace("g", "");
  const before = tail.slice(last).map((a) => a[1]).join("|");
  return { sticky: new RegExp(rx.source, flags + "y"), start: new RegExp(`(?<=(?:${before}))${p[3]}`, flags + "g") };
}
// The shape reader that builds each of these four detectors' driver from a regex (null: no driver). Exported for
// detectors.test.mjs only, so that it runs the readers on edited regexes in this module itself: the copies of this
// module it also loads count as other modules in coverage. Not for other callers.
export const DRIVER_READERS = Object.freeze({ email: runDriver, url_credentials: runDriver, jwt: runDriver, secret_assignment: lookbehindDriver });
const DRIVERS = new Map();
for (const [id, driverOf] of Object.entries(DRIVER_READERS)) {
  const rx = DETECTORS.find((d) => d.id === id).rx;
  const k = driverOf(rx);
  if (k) DRIVERS.set(rx, k);
}
{
  const rx = DETECTORS.find((d) => d.id === "private_key").rx;
  const half = String.raw`[^()|]*(?:\(\?:[^()]*\)\?[^()|]*)?-----`;
  const parts = new RegExp(String.raw`^(-----BEGIN ${half})\(\?:\[\\s\\S\]\*\?(-----END ${half})\)\?$`).exec(rx.source);
  const flags = rx.flags.replace("g", "") + "g";
  let header, end;
  // A half that does not compile on its own (an escaped paren read as the group's end) also leaves the plain regex.
  try { if (parts && !flags.includes("y")) [header, end] = [new RegExp(parts[1], flags), new RegExp(parts[2], flags)]; } catch { /* plain regex */ }
  if (header) DRIVERS.set(rx, {
    drive(s) {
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
    },
  });
}
// Whether detector `d` is matched by a driver (in linear time) rather than by its plain regex.
export const isDriven = (d) => DRIVERS.has(d.rx);

// Every match of detector `d` in `s`, in order: [[index, text], …] — exactly what `s.matchAll(d.rx)` yields.
export function detectorMatches(s, d) {
  const k = DRIVERS.get(d.rx);
  if (k?.drive) return k.drive(s);
  if (!k) return [...s.matchAll(new RegExp(d.rx.source, d.rx.flags.includes("g") ? d.rx.flags : d.rx.flags + "g"))].map((m) => [m.index, m[0]]);
  const out = [];
  for (let pos = 0; ;) {
    k.start.lastIndex = pos;
    const c = k.start.exec(s);
    if (!c) break;
    const at = c.index;
    k.sticky.lastIndex = at;
    const m = k.sticky.exec(s);
    if (m) { out.push([at, m[0]]); pos = at + (m[0].length || 1); continue; }
    if (k.run) { k.run.lastIndex = at; k.run.test(s); pos = Math.max(at + 1, k.run.lastIndex); } // the run failed
    else pos = at + 1;
  }
  return out;
}

// ---- custom detectors: a time limit on every pass ---------------------------------------------------------
// Admin-defined patterns run on this same backtracking engine, over whole prompts and tool outputs, and one can be
// catastrophic: (a+)+$ runs for hours on 40 characters. The API does not refuse such a pattern: it only checks that a
// pattern compiles under RE2 (dlp.service.ts addCustomDetector), which accepts (a+)+$ since RE2 runs it in linear time
// on the server. Here it runs on V8's backtracking engine, and a hook that outlives its timeout is killed by the agent,
// which then runs the tool ungoverned. A timer cannot interrupt a running regex; a vm timeout can (V8 terminates it at
// the deadline). So every custom pass runs in one:
//   • CUSTOM_PASS_MS bounds one pass of one detector over one text. A pass that runs past it (or throws) drops that
//     detector for the rest of the run, since it would stall every later pass the same way. Logged once, at warn.
//   • CUSTOM_TOTAL_MS bounds every custom pass of the run together (a run: one setCustomDetectors, once per hook), so
//     many slow patterns cannot add up past the shortest scanning hook's timeout (10 s). Once it is spent, custom
//     detectors are skipped for the rest of the run. Logged once, at warn.
// Both are wall time on purpose: the agent's hook timeout is wall time. A dropped or skipped pass counts as no match —
// DLP here is best-effort and never blocks a session — and the built-in detectors always run. A pass collects its
// matches before anything is rewritten, so a pass that is cut off leaves no partial rewrite, count or vault entry.
// The vm is only a clock here, not a sandbox: its script is a constant, and the pattern is compiled as data, as before.
export const CUSTOM_PASS_MS = 250;
export const CUSTOM_TOTAL_MS = 2000;
const newBudget = ({ passMs = CUSTOM_PASS_MS, totalMs = CUSTOM_TOTAL_MS, now = () => performance.now(), log = hookLog } = {}) =>
  ({ passMs, totalMs, now, log, spent: 0, spentLogged: false });
let CUSTOM = [];
let BUDGET = newBudget();

// Loads the admin-defined custom detectors for this run (each hook, from the cache, before scanning) and starts their
// time budget. The second parameter is a test seam only (limits, clock, logger); the hooks never pass it.
export function setCustomDetectors(list, opts) {
  CUSTOM = [];
  BUDGET = newBudget(opts);
  for (const c of list || []) {
    let flags = String(c.flags || "g");
    if (!flags.includes("g")) flags += "g";
    try { CUSTOM.push({ id: c.id, name: c.name, category: c.category === "secret" ? "secret" : "pii", rx: new RegExp(c.pattern, flags), custom: true }); } catch { /* skip bad regex */ }
  }
}

// The vm context a custom pass runs in: made on the first pass (≈ 2 ms), so never without custom detectors.
let CLOCK = null;
function withinMs(job, ms) {
  if (!CLOCK) CLOCK = { ctx: createContext({ job: null }), script: new Script("job()") };
  CLOCK.ctx.job = job;
  try { return CLOCK.script.runInContext(CLOCK.ctx, { timeout: ms }); } finally { CLOCK.ctx.job = null; }
}

// Every match of custom detector `d` in `s` as [index, text] — what `s.matchAll(d.rx)` yields — found within the
// budget; [] when the detector was dropped, the budget is spent, or this pass runs out of time.
function customMatches(s, d) {
  if (d.dropped) return [];
  const b = BUDGET;
  const left = b.totalMs - b.spent;
  if (left < 1) {
    if (!b.spentLogged) { b.spentLogged = true; b.log("warn", "dlp.custom_detectors_skipped", { reason: "the run's custom-detector budget is spent", totalMs: b.totalMs }); }
    return [];
  }
  const limitMs = Math.max(1, Math.floor(Math.min(b.passMs, left)));
  const t0 = b.now();
  try {
    return withinMs(() => { const out = []; for (const m of s.matchAll(d.rx)) out.push([m.index, m[0]]); return out; }, limitMs);
  } catch (e) {
    d.dropped = true;
    b.log("warn", "dlp.custom_detector_dropped", { detector: d.id, reason: e?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT" ? "timeout" : String(e?.name || "Error"), limitMs });
    return [];
  } finally {
    b.spent += b.now() - t0;
  }
}

// A driven built-in or a custom detector is matched through its [index, text] pairs; any other built-in is its regex.
const pairsOf = (s, d) => (d.custom === true ? customMatches(s, d) : isDriven(d) ? detectorMatches(s, d) : null);
// `s.replace(d.rx, fn)` with the same matches (fn gets the matched text only, as every caller here uses it).
function replaceMatches(s, d, fn) {
  const pairs = pairsOf(s, d);
  if (!pairs) return s.replace(d.rx, (m) => fn(m));
  let out = "", last = 0;
  for (const [i, m] of pairs) { out += s.slice(last, i) + fn(m); last = i + m.length; }
  return out + s.slice(last);
}
const validMatches = (s, d) => (pairsOf(s, d)?.map(([, m]) => m) ?? s.match(d.rx) ?? []).filter((x) => passes(d.id, x));

const allDetectors = () => [...DETECTORS, ...CUSTOM];

export function scanText(text) {
  const s = String(text || "");
  const out = [];
  for (const d of allDetectors()) {
    const m = validMatches(s, d);
    if (m.length) out.push({ detector: d.id, category: d.category, count: m.length });
  }
  return out;
}

// Scan + rewrite in one pass. Detectors in `redactCategories` have their matches replaced
// with [REDACTED:<id>]; others are only counted. Returns { text, hits }. Redaction happens
// locally (the value stays on the machine) — only `hits` metadata is ever reported.
export function redact(text, redactCategories = ["secret"]) {
  let s = String(text || "");
  const hits = [];
  for (const d of allDetectors()) {
    let count = 0;
    s = replaceMatches(s, d, (m) => {
      if (!passes(d.id, m)) return m;
      count++;
      return redactCategories.includes(d.category) ? `[REDACTED:${d.id}]` : m;
    });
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
  for (const d of allDetectors()) {
    const action = overrides[d.id] || (d.category === "secret" ? secretBaseline : "log");
    if (action === "allow") continue;
    let count = 0;
    if (action === "mask") s = replaceMatches(s, d, (m) => { if (!passes(d.id, m)) return m; count++; return maskValue(m); });
    else if (action === "redact") s = replaceMatches(s, d, (m) => { if (!passes(d.id, m)) return m; count++; return `[REDACTED:${d.id}]`; });
    else if (action === "tokenize") s = replaceMatches(s, d, (m) => { if (!passes(d.id, m)) return m; count++; const t = tokenFor(m); map[t] = m; return t; });
    else { const mm = validMatches(s, d); count = mm.length; if (action === "block" && count) block = true; }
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
  for (const d of allDetectors()) {
    const action = overrides[d.id] || (d.category === "secret" ? "block" : "log");
    if (action === "allow") continue;
    const mm = validMatches(s, d);
    if (!mm.length) continue;
    const blocks = action === "block";
    if (blocks) block = true;
    hits.push({ detector: d.id, category: d.category, count: mm.length, action: blocks ? "blocked" : "logged" });
  }
  return { hits, block };
}

// Scan + replace SECRET matches with stable tokens (PII is only counted, left in place).
// Returns { text, hits, map } where map is { token: realValue } for the caller's vault.
export function tokenizeSecrets(text) {
  let s = String(text || "");
  const hits = [];
  const map = {};
  for (const d of allDetectors()) {
    let count = 0;
    s = replaceMatches(s, d, (m) => {
      if (!passes(d.id, m)) return m;
      count++;
      if (d.category !== "secret") return m;
      const tok = tokenFor(m);
      map[tok] = m;
      return tok;
    });
    if (count) hits.push({ detector: d.id, category: d.category, count });
  }
  return { text: s, hits, map };
}

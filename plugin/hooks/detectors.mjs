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
// A built-in detector: `s.replace(d.rx, fn)` with the same matches (fn gets the matched text only, as every caller here
// uses it). (A custom one goes through customScans.)
const replaceMatches = (s, d, fn) => (linear(d) ? splice(s, detectorMatches(s, d), fn) : s.replace(d.rx, (m) => fn(m)));
// A built-in detector: how many of its matched texts pass its validator.
const validCount = (s, d) => (linear(d) ? detectorMatches(s, d).map(([, m]) => m) : s.match(d.rx) || []).filter((x) => passes(d.id, x)).length;

// ---- admin-defined custom detectors, loaded from the cache by each hook before scanning ------------------------
// An admin's pattern is arbitrary, and ordinary ones are quadratic on one long token or line (an internal-email rule
// `[A-Za-z0-9._%+-]+@acme\.com`, `.*confidential.*`, `\w*codename\w*`, a dotted internal-host rule
// `[a-z0-9.-]+\.internal\.acme\.com`: ≈ 0.4-0.8 s per 32 KB token, 25-50 s per 260 KB — past Claude Code's 30 s hook
// timeout, where it runs the tool; the watchdog, a timer, cannot pre-empt a synchronous regex). So a custom pattern
// is bounded. On every input the regex is tried where its own scan would try it — each start in turn, resuming at the
// end of a match, stepping over a surrogate pair under u / v, past an empty match as matchAll does — ONE sticky attempt
// at a time, and the clock is read before each attempt:
//   • an input of up to `exactLimit` (32 KB) characters (`steepLimit`, 8 KB, for a pattern costlier than quadratic per
//     attempt, below): every attempt sees the whole input, so the matches are exactly the regex's own (matchAll's) —
//     unless the input is longer than 8 KB and the scan's rate (after 256 characters) shows that its time cannot cover
//     the rest so: an exact attempt of a quadratic pattern reads the whole rest of the input, ≈ 2-3.5 × what a windowed
//     one reads over 32 KB, so under a shared budget (six rules over a two-block tool result) exact scans were cut where
//     windowed ones finish, and a rewriting rule's match was left raw. Such a scan goes on WINDOWED from where it is, as
//     a longer input does (next): a match up to 8 KB is still the regex's own; a longer one beyond that point can be
//     lost (no hit) where the exact scan would have been cut (+1, below) — what a scan its time can finish never risks.
//   • a longer input: each attempt sees a slice of the input that shows it at least `margin` (8 KB) characters before
//     and after its start (a window of `chunk` starts shares one slice). An attempt decides as on the whole input unless
//     it reads farther than that, so the matches are exactly the regex's up to the first attempt that decides otherwise.
//     In particular a match up to 8 KB long, with what its pattern reads around it (a lookaround, `\b`, `$`) — a PEM
//     certificate or key block — is never lost or changed, wherever it sits relative to a window's edge, unless an
//     earlier attempt already decided otherwise. Past the margin: a longer match is LOST when the pattern needs text
//     beyond the slice to end it (a lazy `[\s\S]+?-----END …-----`, a fixed `{n,}` length, a long lookahead), or CUT at
//     the slice's edge when a prefix of it also matches (`x+`); an attempt that needs more than the slice to fail can
//     match the truncated text instead (`\w+E\b` at the slice's end); and from there on the scan, resuming elsewhere than
//     the regex's, can report extra, shifted or fewer matches until the two meet again. Cost: linear — up to ≈ margin +
//     chunk / 2 characters read per character of input by a quadratic pattern (≈ 1.6-2.9 s for one 260 KB token).
//   • one attempt is what the clock cannot interrupt, and its cost grows with what it reads (`length`), as
//     ≈ mult × length^degree (attemptCost: the unbounded quantifiers and backreferences it can try every length with,
//     times the counts its small bounded ones can try). On a worst-case line: a degree-1 pattern (`\w*codename\w*`,
//     `.*confidential.*`, a lazy `[\s\S]+?-----END …-----`, an armor rule whose header class its next literal ends)
//     < 0.1 ms over 32 KB; degree 2 (`.*password.*=.*`, `.*a.*b`) ≈ 4-40 ms over 9 KB, ≈ 50-450 ms over 32 KB — but
//     `.*[:=].{0,256}[:=].*;` (degree 2, × 257) ≈ 8.5 s over 8 KB and ≈ 2 min over 32 KB; degree 3 ≈ 1.3 s over 9 KB
//     for `.*user.*pass.*=.*`, yet ≈ 1.5 min over 8 KB for `.*[:=].*[:=].*;` on a line of ':'. So a pattern whose
//     estimate at the input's length is no higher than a plain quadratic one's at 32 KB (every realistic admin rule of
//     degree ≤ 2 with no large bounded factor) is exact up to 32 KB; a costlier one only up to the steep limit (8 KB),
//     and windowed past it, where none of its attempts reads more than ≈ margin + chunk (9 KB) past its start. That
//     bounds what one attempt reads, not what it costs (below).
//   • time: the custom detectors share a budget (scanBudget) — of one scan, or of several scans the caller makes (the
//     output hook: every string leaf of one tool result). Each detector's scan of one input gets a FAIR SHARE of the time
//     left: (time left) × (this input's part of the characters left to scan) / (detectors left on it), so a share one
//     does not use rolls forward to the detectors and inputs after it, and slow detectors cannot spend the time of a
//     cheap one. The clock is read when a scan starts and after every attempt, and the scan stops at its first attempt
//     that would start past its time. Each detector also keeps a BALANCE across the scans of one budget: + the part of
//     its shares it left unused, − the time it ran over (an attempt already running cannot be stopped, so a scan can
//     end past its time by one attempt). Its next scans get their share plus that balance: a cheap detector can spend
//     what it saved where it needs more than its share (late in a long result, or slowed by CPU contention — a cheap
//     scan's time is wall time too), and a slow one pays its overrun back by shrinking or skipped scans. Past the
//     budget's end each scan still gets a floor of its own (`minScanMs`, 10 ms — what a cheap detector needs for
//     ≈ 250 KB on an idle machine; the floor earns no credit, and time used inside it is not owed — only time past a
//     scan's share or floor is) until the hard stop at 1.5 × the budget, after which nothing runs. So the
//     scans of one budget take at most 1.5 × the budget plus one attempt, and a detector whose own scan fits its share
//     — or its floor, or what it saved — completes, whatever the others cost. The one exception is an attempt longer
//     than a share inside the same scan (degree 3, or a large bounded factor, above): it delays the scans after it, which
//     still get their floors and savings up to the hard stop. On the budget's last input (the only one of a budget for one scan) a
//     share is a guarantee, not a cap: a scan its share cuts short RESUMES, once every detector has had its turn on the
//     input, where it stopped, in what is left of the input's part of the time — so the time the cheap detectors after
//     a slow one leave goes to it rather than unused. It resumes on the text it was cut on, so a later detector's
//     rewrite cannot hide a match from it, and its rewrites land in the text as the later ones left it (a match a later
//     rewrite overlaps is rewritten together with it). On an earlier input that time rolls forward to the later inputs
//     instead, so no scan of them is cut where it would have finished. (The input's part is fixed at its first scan:
//     (time left) × (its part of the characters left); a resumed scan earns no credit and gets no floor.)
//   • a scan that stops early leaves the detector's rest unscanned and counts it as one more hit, so that detector's own
//     action applies (toward ask / deny / block). A rewriting action (mask, redact, tokenize) rewrites only what was
//     scanned and leaves the unscanned rest as it is — no worse than before these bounds, when the hook outlived the
//     agent's timeout and the agent went on without its answer (Claude Code runs the tool, keeps the tool output and the
//     prompt as they were). The budget lists what each detector could not finish (`overruns`: detector id and name, scans
//     cut, characters unscanned — never a value) for the hook to log at warn.
// Not bounded: ONE attempt of a pattern of degree 3 or more, or of degree 2 with a large bounded factor, over the 8-9 KB
// the steep limit or a window lets it read — `.*[:=].*[:=].*;` (degree 3) on a line of ':' ≈ 1.4 s over 2 KB, ≈ 12 s
// over 4 KB, ≈ 1.5 min over 8 KB; `.*[:=].{0,256}[:=].*;` ≈ 8.5 s over 8 KB and ≈ 11 s over the 9 KB a windowed attempt
// reads (each hook answers in ≈ 11 s, inside the agents' timeouts only because the first attempt is the last its budget
// allows); `.*user.*pass.*word.*=.*` (degree 5) ≈ 1.2 s over 3 KB — nor of an exponential pattern (attemptDegree
// Infinity): a nested repetition (`(a+)+b`) or a repeated alternation whose alternatives overlap
// (`password(?:\s|\n)*[:=]`: ≈ 50 ms at 24 newlines, doubling with each more — a heredoc of 75 characters holds the hook
// past any timeout), which no limit on what it reads bounds. The clock cannot interrupt an attempt, so it holds the hook
// past the agent's timeout (the gate's watchdog, a timer, cannot fire either). That needs a worker with a hard time
// limit, or the server rejecting such patterns when the admin saves them (attemptDegree ≥ 3 — and exponential ones).
const CUSTOM_DEFAULTS = Object.freeze({ exactLimit: 32 * 1024, steepLimit: 8 * 1024, margin: 8 * 1024, chunk: 1024, budgetMs: 3000, minScanMs: 10, now: () => performance.now() });
let CUSTOM = [];
let CUSTOM_OPTS = CUSTOM_DEFAULTS;
// `opts` ({ exactLimit, steepLimit, margin, chunk, budgetMs, minScanMs, now }) is a test seam: every hook passes the list only, which
// restores the defaults.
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

// How the cost of ONE attempt of a pattern grows with the text it can read (`length`): ≈ mult × length^degree.
//   • a quantifier that can repeat without a small bound (`*`, `+`, `{n,}`, `{n,m}` with m > 256) can try every length of
//     that text: degree + 1. One with a small bound (`{n,m}` with m ≤ 256, `?`) tries its m − n + 1 counts: mult × that.
//   • unless what it repeats is one character (a class, an escape, `.`, a literal) and the literal text right after it
//     holds a character that one cannot match (`[A-Z ]+ BLOCK-----`: '-'; `[^"]*"`; `\w+@`): then only one count can go
//     on to the rest of the pattern (every other fails at that literal), so it adds a pass over the text but multiplies
//     nothing — as a backreference does (one compare of a captured text). All of those add one to the degree at most
//     (when one is unbounded), else a factor of their largest count. (Not inside a lookbehind, which V8 matches
//     backwards, or a modifier group: there every repetition counts.)
//   • a quantifier that ends the pattern or one of its top-level alternatives does not count: it takes what is left and
//     cannot fail.
//   • a repeated group: any repetition of an unbounded one inside, or an unbounded repetition of one with a repetition
//     of any length inside (one its next literal does not end: `(?:.{0,9}x)*`) or an alternation, at any depth inside,
//     whose alternatives can start alike (all but plain literal strings with distinct first characters: `(?:\s|\n)*`,
//     `(a|aa)+`, `(?:(?:a|aa)c)+`), backtracks exponentially — Infinity; a bounded count multiplies `mult` by what the
//     group costs per repeat.
// It over-counts — every factor multiplies, alternatives' too — and errs in both directions at a cost: a pattern it
// over-counts gets a smaller exact limit, where a match longer than the margin can be lost (see the scan above); one it
// under-counted would have one attempt read a whole input at a cost the clock cannot interrupt. → { degree, mult }.
const COSTS = new Map();
const LITERAL = /[^\\^$.|?*+()[\]{}]/; // a character that stands for itself outside a class
const PLAIN = /^(?:[^\\^$.|?*+()[\]{}]|\\[^A-Za-z0-9])+$/; // a plain literal string
function quantifierAt(source, i) { // → { min, max, end } for a quantifier at i, else null
  const c = source[i];
  let min = 0, max = 1, end = i + 1;
  if (c === "*") max = Infinity;
  else if (c === "+") { min = 1; max = Infinity; }
  else if (c === "{") {
    const q = /^\{(\d+)(,(\d*))?\}/.exec(source.slice(i, i + 40));
    if (!q) return null;
    min = +q[1]; max = q[2] === undefined ? min : q[3] === "" ? Infinity : +q[3]; end = i + q[0].length;
  } else if (c !== "?") return null;
  return { min, max, end: source[end] === "?" ? end + 1 : end }; // (a lazy one)
}
// The escape at i (source[i] === "\\") → its end, and whether it is a backreference.
function escapeAt(source, i, u) {
  const e = source.charAt(i + 1);
  if (/[1-9]/.test(e)) return { end: i + 2, backref: true };
  // `\k<name>` ends at its ">" (an unclosed `\k<` — no named group, no u — is a plain "k<", but counts as one)
  if (e === "k" && source[i + 2] === "<") { const k = source.indexOf(">", i + 3); return { end: k < 0 ? i + 2 : k + 1, backref: true }; }
  const brace = (u && /[pPu]/.test(e) && source[i + 2] === "{") ? source.indexOf("}", i + 3) : -1; // `\p{…}` `\u{…}` (u / v)
  if (brace >= 0) return { end: brace + 1, backref: false };
  const fixed = { x: /^[0-9A-Fa-f]{2}/, u: /^[0-9A-Fa-f]{4}/, c: /^[A-Za-z]/ }[e]?.exec(source.slice(i + 2, i + 6));
  return { end: i + 2 + (fixed ? fixed[0].length : 0), backref: false };
}
// Whether the literal text that starts at j (past group ends that are not repeated) holds a character `one` (a
// one-character atom's source) cannot match — one no case folding reaches: ASCII, and no letter under i.
function endedByLiteral(source, j, one, flags) {
  let rx;
  try { rx = new RegExp(one, flags.replace(/[gy]/g, "")); } catch { return false; }
  while (source[j] === ")" && !quantifierAt(source, j + 1)) j++;
  for (;;) {
    let c, next;
    if (source[j] === "\\" && j + 1 < source.length && !/[A-Za-z0-9]/.test(source[j + 1])) { c = source[j + 1]; next = j + 2; }
    else if (j < source.length && LITERAL.test(source[j])) { c = source[j]; next = j + 1; }
    else return false;
    if (quantifierAt(source, next)) return false; // optional or repeated: nothing after it is certain
    if (c.charCodeAt(0) < 128 && !(flags.includes("i") && /[A-Za-z]/.test(c)) && !rx.test(c)) return true;
    j = next;
  }
}
const STEEPEST = Object.freeze({ degree: Infinity, mult: 1 });
export function attemptCost(source, flags = "") {
  const key = `${flags}/${source}`;
  if (!COSTS.has(key)) COSTS.set(key, Object.freeze(estimateCost(String(source), String(flags))));
  return { ...COSTS.get(key) };
}
function estimateCost(source, flags) {
  const u = /[uv]/.test(flags);
  // per open group: degree / mult as above; ended — the largest count of a repetition its next literal ends, or of a
  // backreference (Infinity); rep — a repetition inside; bars — its top-level `|`s; free — no repetition counts as ended
  const frames = [{ degree: 0, mult: 1, ended: 0, rep: false, bars: [], free: false, start: 0 }];
  let atom = null; // what a quantifier at i would repeat: { one: source } (one character), { group }, or {} (other)
  for (let i = 0; i < source.length;) {
    const c = source[i];
    const f = frames[frames.length - 1];
    const q = atom && quantifierAt(source, i);
    if (q) {
      const bounded = q.max <= 256;
      const counts = bounded ? q.max - q.min + 1 : Infinity;
      const trailing = q.end === source.length || (source[q.end] === "|" && frames.length === 1);
      const ended = !trailing && counts > 1 && atom.one !== undefined && !f.free && endedByLiteral(source, q.end, atom.one, flags);
      if (q.max > 1) {
        const g = atom.group;
        if (g && (g.degree > 0 || g.ended === Infinity || (!bounded && (g.rep || g.ambiguous)))) return STEEPEST;
        if (g && bounded) f.mult *= (g.mult * Math.max(1, g.ended) * (g.ambiguous ? g.alts : 1)) ** (q.max - 1);
      }
      // a choice of counts the next literal does not settle (`(?:a?a)+`, `(?:.{0,9}x)*`; not `(?:\d{1,3}\.)+`, `\d{3}`)
      if (counts > 1 && !ended) f.rep = true;
      if (!trailing && counts > 1) {
        if (ended) f.ended = Math.max(f.ended, counts);
        else if (counts === Infinity) f.degree++;
        else f.mult *= counts;
      }
      atom = null;
      i = q.end;
      continue;
    }
    if (c === "\\") {
      const e = escapeAt(source, i, u);
      if (e.backref) f.ended = Infinity;
      atom = e.backref ? {} : { one: source.slice(i, e.end) };
      i = e.end;
    } else if (c === "[") { // a class: nothing in it is a quantifier (under v, classes nest)
      const at = i;
      let depth = 1;
      for (i++; i < source.length && depth; i++) {
        if (source[i] === "\\") i++;
        else if (source[i] === "]") depth--;
        else if (source[i] === "[" && flags.includes("v")) depth++;
      }
      atom = { one: source.slice(at, i) };
    } else if (c === "(") { // `(?:` `(?=` `(?!` `(?<=` `(?<!` `(?<name>` `(?i:` (a modifier group)
      let j = i + 1, free = f.free;
      if (source[j] === "?") {
        const mod = /^[a-zA-Z-]+:/.exec(source.slice(j + 1, j + 16));
        if (source[j + 1] === "<" && /[=!]/.test(source[j + 2] || "")) { free = true; j += 3; }
        else if (source[j + 1] === "<") { const k = source.indexOf(">", j); j = k < 0 ? j + 2 : k + 1; }
        else if (mod) { free = true; j += 1 + mod[0].length; }
        else j += 2;
      }
      frames.push({ degree: 0, mult: 1, ended: 0, rep: false, bars: [], free, start: j });
      atom = null;
      i = j;
    } else if (c === ")") { // (an unmatched one is no valid pattern: the steepest)
      if (frames.length === 1) return STEEPEST;
      const g = frames.pop();
      if (g.bars.length) {
        const alts = [...g.bars, i].map((b, k) => source.slice(k ? g.bars[k - 1] + 1 : g.start, b));
        const first = (a) => (PLAIN.test(a) && !g.free ? (a[0] === "\\" ? a[1] : a[0]) : null);
        // (under i, a non-ASCII first character may fold to another one — `ſ` matches 's' — so it counts as alike)
        const firsts = alts.map(first).map((x) => (x && flags.includes("i") ? (x.charCodeAt(0) < 128 ? x.toLowerCase() : null) : x));
        g.alts = alts.length;
        g.ambiguous = firsts.includes(null) || new Set(firsts).size < firsts.length;
      }
      const p = frames[frames.length - 1];
      p.degree += g.degree; p.mult *= g.mult; p.ended = Math.max(p.ended, g.ended);
      p.rep ||= g.rep || Boolean(g.ambiguous); // an ambiguous alternation is a choice, as a repetition is: `(?:(?:a|aa))+`
      atom = { group: g };
      i++;
    } else if (c === "|") { f.bars.push(i); atom = null; i++; }
    else if (c === "^" || c === "$") { atom = {}; i++; }
    else { // `.` or a literal (under u / v an astral one is one atom)
      const n = u && /[\uD800-\uDBFF]/.test(c) && /[\uDC00-\uDFFF]/.test(source[i + 1] || "") ? 2 : 1;
      atom = { one: source.slice(i, i + n) };
      i += n;
    }
  }
  if (frames.length > 1) return STEEPEST; // an unclosed group: no valid pattern either
  const f = frames[0];
  return f.ended === Infinity ? { degree: f.degree + 1, mult: f.mult } : { degree: f.degree, mult: f.mult * Math.max(1, f.ended) };
}
// The degree of attemptCost: how one attempt's cost grows with what it reads (Infinity: exponentially).
export const attemptDegree = (source, flags = "") => attemptCost(source, flags).degree;

// The time budget of the custom detectors of one or more scans — pass the same object to each scanText / redact /
// processOutput / processPrompt / tokenizeSecrets call it covers. `size`: the characters those scans will cover in all
// (the output hook: the length of every string leaf of one result), so each input gets a part of the time in
// proportion to its length; 0 (the default) — a budget for one scan. A scan made without a budget gets its own.
// `overruns`: [{ detector, name, scans, unscanned }], per detector, what its scans could not finish (see above).
// A non-finite ms or size (NaN, ±Infinity) counts as 0: a budget the caller got wrong fails closed, as a negative one does.
export function scanBudget(ms = CUSTOM_OPTS.budgetMs, size = 0) {
  const t = CUSTOM_OPTS.now();
  const m = Number.isFinite(ms) ? ms : 0;
  return { end: t + m, stop: t + 1.5 * m, size: Number.isFinite(size) ? Math.max(0, size) : 0, w: 0, left: 0, balance: new Map(), overruns: [], input: null, last: t };
}
// One scan of `s` begins, with `k` custom detectors to run: the previous scan's characters are spent, this one's are
// its part of the size left (a caller that counted fewer characters than it scans gives the rest to this scan, which is
// then its last). `final`: no characters the caller counted are left after this scan's — the budget's last input.
function beginScan(budget, s, k) {
  budget.size = Math.max(0, budget.size - budget.w);
  budget.w = Math.max(1, s.length);
  budget.final = budget.size <= budget.w;
  budget.size = Math.max(budget.size, budget.w);
  budget.left = k;
  budget.input = null; // this input's part of the time: set by its first scan
  return budget;
}
function noteOverrun(budget, d, unscanned) {
  const o = budget.overruns.find((x) => x.detector === d.id && x.name === d.name);
  if (o) { o.scans++; o.unscanned += unscanned; } else budget.overruns.push({ detector: d.id, name: d.name, scans: 1, unscanned });
}

// Every match of custom detector `d` in `s`, as bounded above, within its share of `budget` → { matches: [[index, text],
// …], overrun } — overrun: the scan stopped before all of `s` was scanned (`matches` then holds what was found so far).
export function customDetectorMatches(s, d, budget = scanBudget()) {
  const { matches, overrun, q } = scanCustom(s, d, budget, 0, false);
  if (overrun) noteOverrun(budget, d, Math.max(0, s.length - q));
  return { matches, overrun };
}
// Whether a custom detector's attempts read the whole of an input of n characters: up to the steep limit always; up to
// the exact limit when attemptCost puts one attempt there no higher than a plain quadratic pattern's at the exact limit
// (one `.*` before a literal and one after it: the certificate rule, `.*password.*=.*`).
function exactFits(rx, n) {
  const { exactLimit, steepLimit } = CUSTOM_OPTS;
  if (n <= Math.min(exactLimit, steepLimit)) return true;
  if (n > exactLimit) return false;
  const { degree, mult } = attemptCost(rx.source, rx.flags);
  return mult * n ** degree <= exactLimit ** 2; // (Infinity, or NaN: no)
}
// The characters an exact scan above the steep limit goes through before its rate decides whether it can finish so.
const SWITCH_AFTER = 256;
// One scan of `s` by custom detector `d`, from `from` (where the regex's own scan tries next) → { matches, overrun, q }:
// q — where it stopped (overrun) or ended. `resume`: it goes on from where its share cut it short (customScans).
function scanCustom(s, d, budget, from, resume) {
  const { exactLimit, steepLimit, margin, chunk, minScanMs, now } = CUSTOM_OPTS;
  const t0 = now();
  const part = budget.w ? budget.w / budget.size : 1; // this input's part of the time left (1: called on its own)
  budget.input ??= { t1: t0, time: (budget.end - t0) * part }; // this input's part of the time, from its first scan
  const fair = Math.max(0, (resume ? budget.input.time - (t0 - budget.input.t1) : (budget.end - t0) * part) / Math.max(1, budget.left)); // 0 past the end
  budget.left = Math.max(0, budget.left - 1);
  const balance = budget.balance.get(d) || 0; // this detector's earlier scans: + time they left unused, − time they ran over
  const allowance = resume ? fair : Math.max(minScanMs, fair); // its share, or the floor
  const end = Math.min(t0 + allowance + balance, budget.stop); // no attempt starts at or past it
  let t = t0;
  const finish = (matches, overrun, q) => {
    // Credit only what it left of its fair share (the floor, and the time a resumed scan gets, earn none); owe only what
    // it ran past its allowance (an attempt that ran past `end`, or credit it spent). Time used inside the floor is
    // neither: each scan past the budget's end has a floor of its own.
    const used = t - t0;
    budget.balance.set(d, balance + (used <= fair ? (resume ? 0 : fair - used) : -Math.max(0, used - allowance)));
    budget.last = t;
    return { matches, overrun, q };
  };
  const flags = d.rx.flags.replace("g", "");
  const sticky = d.rx.sticky; // the regex's own scan ends at its first miss
  const rx = new RegExp(d.rx.source, sticky ? flags : flags + "y"); // test() = one attempt, at lastIndex
  const unicode = rx.unicode || rx.unicodeSets === true; // a failed attempt steps over a whole surrogate pair
  let exact = exactFits(d.rx, s.length); // every attempt sees the whole input: the regex's own scan
  // An input above the steep limit is exact by choice, not need: once its rate shows that the rest cannot be scanned so
  // in the time left, it goes on windowed from where it is (an attempt then reads ≤ chunk + margin, not the rest of the
  // input) — so a scan its share could finish windowed is not cut for being exact.
  const windowable = exact && s.length > Math.min(steepLimit, exactLimit);
  const q0 = from;
  const out = [];
  for (let q = from; ;) { // q: the start the regex's own scan tries next (the end of the input too: an empty match fits)
    const from = exact ? 0 : Math.max(0, q - margin);
    const slice = exact ? s : s.slice(from, q + chunk + margin); // every start below q + chunk sees `margin` characters on each side
    for (const stop = exact ? s.length + 1 : Math.min(q + chunk, s.length + 1); q < stop;) {
      if (!(t < end)) return finish(out, true, q); // (not `t >= end`: a NaN clock reading or end stops the scan — fails closed)
      if (exact && windowable && q - q0 >= SWITCH_AFTER && ((t - t0) / (q - q0)) * (s.length - q) > end - t) { exact = false; break; }
      rx.lastIndex = q - from;
      const hit = rx.test(slice); // a sticky match: [q, rx.lastIndex)
      t = now();
      if (hit) {
        const m = slice.slice(q - from, rx.lastIndex);
        out.push([q, m]);
        if (m) { q += m.length; continue; }
      } else if (sticky) return finish(out, false, q);
      q += unicode && s.codePointAt(q) > 0xffff ? 2 : 1;
    }
    if (q > s.length) return finish(out, false, q);
  }
}

// Edits found on the text a scan was cut on, mapped into the text as the rewrites made since have left it. `edits`:
// [start, end, replacement], in order and not overlapping; `log`: one such list per rewrite since, each in the text it
// was made on. A position inside a later rewrite moves to that rewrite's start (an edit's start) or end (an edit's
// end), so an edit a later rewrite overlaps grows to cover it — its replacement then stands for both, and nothing of
// the match is left to show (a later mask keeps the edges of what it masks) — and edits that come to overlap merge.
function remapEdits(edits, log) {
  let spans = edits;
  for (const pass of log) {
    let k = 0, delta = 0;
    const at = (p, end) => { // positions come in order, so the walk over `pass` goes on where it stopped
      for (; k < pass.length; k++) {
        const [st, en, v] = pass[k];
        if (p >= en && p > st) { delta += v.length - (en - st); continue; } // wholly before p
        if (p > st) return st + delta + (end ? v.length : 0); // inside it
        break;
      }
      return p + delta;
    };
    const out = [];
    for (const [i, j, v] of spans) {
      const e = [at(i, false), at(j, true), v];
      const prev = out[out.length - 1];
      if (prev && e[0] < prev[1]) { prev[1] = Math.max(prev[1], e[1]); prev[2] += v; } else out.push(e);
    }
    spans = out;
  }
  return spans;
}

// The custom detectors `ds` over one input `s`, in order (beginScan first). Each scan gets its fair share of the time
// (above). On the budget's last input, one its share cuts short resumes once every detector has had its turn, in what
// is left of this input's part of the time — time nothing else of this budget would get (on an earlier input it rolls
// forward to the later ones, and a resumed scan spending it could cut a scan there that finished before): from where
// it stopped, on the text it was cut on — a later detector's rewrite cannot hide a match from it — and each match it
// then finds is rewritten in the text as the later detectors left it (remapEdits). `use(d,
// matches)` gets each part of d's matches as it is found and returns how to rewrite them (match → replacement) or null
// to leave the text as it is; `done(d, overrun)` runs for each detector, in order, once every scan has ended. → the
// text, rewritten.
function customScans(s, ds, budget, use, done) {
  // text / log: a scan waiting to resume — the text it was cut on, and every rewrite made since (its own included)
  const runs = ds.map((d) => ({ d, q: 0, cut: false, text: null, log: null }));
  const rewrite = (edits) => {
    if (!edits.length) return;
    let out = "", last = 0;
    for (const [i, j, v] of edits) { out += s.slice(last, i) + v; last = j; }
    s = out + s.slice(last);
    for (const r of runs) r.log?.push(edits);
  };
  const run = (r, resume) => {
    const { matches, overrun, q } = scanCustom(resume ? r.text : s, r.d, budget, r.q, resume);
    const log = r.log;
    Object.assign(r, { q, cut: overrun }, resume ? { log: null } : overrun ? { text: s, log: [] } : {});
    const fn = use(r.d, matches);
    if (!fn) return;
    let edits = [];
    for (const [i, m] of matches) { const v = fn(m); if (v !== m) edits.push([i, i + m.length, v]); } // (a match left as it was moves nothing)
    rewrite(resume ? remapEdits(edits, log) : edits);
  };
  for (const r of runs) run(r, false);
  const cut = runs.filter((r) => r.cut);
  if (cut.length && budget.final && budget.input.time - (budget.last - budget.input.t1) > 0 && budget.last < budget.stop) { // time is left
    budget.left = cut.length;
    for (const r of cut) run(r, true);
  }
  for (const r of runs) {
    if (r.cut) noteOverrun(budget, r.d, Math.max(0, r.text.length - r.q));
    done(r.d, r.cut);
  }
  return s;
}

// Every detector in `ds` over `s`, in order (the built-in ones before the custom ones, as allDetectors lists them).
// `rewrite(d)` → how to rewrite a match of d that passes its validator (match → replacement), or null to only count
// them; `hit(d, count)` runs once per detector, in order, with the matches that passed (+1 for a custom scan that
// stopped early). → the text, rewritten.
function scanEach(s, ds, budget, rewrite, hit) {
  const custom = ds.filter((d) => d.custom);
  beginScan(budget, s, custom.length);
  const counts = new Map(ds.map((d) => [d, 0]));
  const counting = (d, fn) => (m) => { if (!passes(d.id, m)) return m; counts.set(d, counts.get(d) + 1); return fn(m); };
  for (const d of ds) {
    if (d.custom) continue;
    const fn = rewrite(d);
    if (fn) s = replaceMatches(s, d, counting(d, fn));
    else counts.set(d, validCount(s, d));
  }
  const over = new Map();
  s = customScans(s, custom, budget, (d, matches) => {
    const fn = rewrite(d);
    if (fn) return counting(d, fn);
    counts.set(d, counts.get(d) + matches.filter(([, m]) => passes(d.id, m)).length);
    return null;
  }, (d, overrun) => over.set(d, overrun));
  for (const d of ds) hit(d, counts.get(d) + (over.get(d) ? 1 : 0));
  return s;
}

// Every scan below takes an optional `budget` (scanBudget) shared with the caller's other scans; without one it gets its own.
export function scanText(text, budget = scanBudget()) {
  const out = [];
  scanEach(String(text || ""), allDetectors(), budget, () => null, (d, count) => { if (count) out.push({ detector: d.id, category: d.category, count }); });
  return out;
}

// Scan + rewrite in one pass. Detectors in `redactCategories` have their matches replaced
// with [REDACTED:<id>]; others are only counted. Returns { text, hits }. Redaction happens
// locally (the value stays on the machine) — only `hits` metadata is ever reported.
export function redact(text, redactCategories = ["secret"], budget = scanBudget()) {
  const hits = [];
  const s = scanEach(String(text || ""), allDetectors(), budget, (d) => (m) => (redactCategories.includes(d.category) ? `[REDACTED:${d.id}]` : m),
    (d, count) => { if (count) hits.push({ detector: d.id, category: d.category, count }); });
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
export function processOutput(text, overrides = {}, secretBaseline = "tokenize", budget = scanBudget()) {
  const hits = [];
  const map = {};
  let block = false;
  const actionOf = (d) => overrides[d.id] || (d.category === "secret" ? secretBaseline : "log");
  const s = scanEach(String(text || ""), allDetectors().filter((d) => actionOf(d) !== "allow"), budget, (d) => {
    const action = actionOf(d);
    if (action === "mask") return (m) => maskValue(m);
    if (action === "redact") return () => `[REDACTED:${d.id}]`;
    if (action === "tokenize") return (m) => { const t = tokenFor(m); map[t] = m; return t; };
    return null;
  }, (d, count) => {
    const action = actionOf(d);
    if (action === "block" && count) block = true;
    if (count) hits.push({ detector: d.id, category: d.category, count, action });
  });
  return { text: s, hits, map, block };
}

// PROMPT surface (UserPromptSubmit): cannot rewrite, only block or allow. Baseline: secret→block,
// PII→log. Any non-"block"/"allow" override degrades to log (you can't mask a prompt in place).
export function processPrompt(text, overrides = {}, budget = scanBudget()) {
  const hits = [];
  let block = false;
  const actionOf = (d) => overrides[d.id] || (d.category === "secret" ? "block" : "log");
  scanEach(String(text || ""), allDetectors().filter((d) => actionOf(d) !== "allow"), budget, () => null, (d, count) => {
    if (!count) return;
    const blocks = actionOf(d) === "block";
    if (blocks) block = true;
    hits.push({ detector: d.id, category: d.category, count, action: blocks ? "blocked" : "logged" });
  });
  return { hits, block };
}

// Scan + replace SECRET matches with stable tokens (PII is only counted, left in place).
// Returns { text, hits, map } where map is { token: realValue } for the caller's vault.
export function tokenizeSecrets(text, budget = scanBudget()) {
  const hits = [];
  const map = {};
  const s = scanEach(String(text || ""), allDetectors(), budget, (d) => (m) => {
    if (d.category !== "secret") return m;
    const tok = tokenFor(m);
    map[tok] = m;
    return tok;
  }, (d, count) => { if (count) hits.push({ detector: d.id, category: d.category, count }); });
  return { text: s, hits, map };
}

// Client text made safe to store in a Postgres `text` column, so that it reads back EXACTLY as written.
//
// Postgres changes two kinds of JavaScript string on the way in:
//   - a lone UTF-16 surrogate (half of an astral character such as an emoji): stored as U+FFFD. A JSON body
//     can carry one ("\ud83d"), and String.prototype.slice() leaves one when the cut splits a pair;
//   - U+0000: Postgres text cannot hold it. A bound parameter is rejected, and Sequelize escapes it to the
//     two characters `\0`.
// That matters most for the tamper-evident audit chain (approvals.service logAuto): the row hash is computed
// over the in-memory value and verify recomputes it over what Postgres returns, so an altered value reads
// back as tampering, and verify stops at the first break. Anything hashed into the chain, or bounded for
// storage at a request boundary, goes through here first.

// A high surrogate not followed by a low one, or a low surrogate not preceded by a high one. No `u` flag:
// the regex must see UTF-16 code units, not code points. (String.prototype.toWellFormed does the same, but
// is outside this build's ES2021 lib.)
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const NUL = /\u0000/g;
const REPLACEMENT = "\uFFFD";

// `s` cut to at most `max` UTF-16 code units, with no lone surrogate and no NUL (each becomes U+FFFD, which
// is what Postgres itself stores for a lone surrogate). A cut that would split a surrogate pair drops the
// dangling half, so a bounded value ends on a whole character. Never throws.
export function storableText(s: string, max = Infinity): string {
  let t = s;
  if (t.length > max) {
    t = t.slice(0, max);
    const last = t.charCodeAt(t.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) t = t.slice(0, -1);
  }
  return t.replace(LONE_SURROGATE, REPLACEMENT).replace(NUL, REPLACEMENT);
}

// A client-supplied scalar as storable text: a non-empty string via storableText, a number or boolean
// stringified (a text column hands back the string, so hashing the raw number would never verify), and
// anything else (missing, empty, objects, arrays, functions) → undefined, so a hostile body can neither
// make String() throw nor store "[object Object]". Never throws.
export function storableScalar(v: unknown, max = Infinity): string | undefined {
  if (typeof v === "string") return v ? storableText(v, max) : undefined;
  if (typeof v === "number" || typeof v === "boolean") return storableText(String(v), max);
  return undefined;
}

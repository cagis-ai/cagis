// shell-ast.mjs — a small, linear POSIX-ish shell tokenizer used to DE-OBFUSCATE commands before the
// threat catalog scans them. Regex-on-raw-string is evadable by quoting/splitting/whitespace tricks
// (`c""url`, `cur\l`, `curl${IFS}http…`, comments, line continuations); a real tokenizer resolves the
// command to its argv tokens per pipeline stage, so the catalog sees the canonical form an attacker
// can't hide behind. This is the parser-based upgrade to threats.mjs's regex `normalizeSubject`.
//
// Single left-to-right pass → strictly O(n), no backtracking (so no ReDoS surface, unlike a regex
// normalizer). Best-effort and intentionally lenient: it never throws on malformed input, it does not
// expand variables or run anything, and it preserves pipeline operators so pipe-aware rules still fire.
// Mirrored byte-identically in platform/apps/api/src/dlp/shell-ast.ts (guarded by threats-parity.test).

const CAP = 8192; // bound the pass; scanThreats already caps at 4096, this is a safety ceiling

// Parse a command line into pipeline/list SEGMENTS, each { argv:[...], op } where op is the operator
// that FOLLOWS the segment ("|","||","&&","&",";","\n") or null for the last. Quoting, backslash
// escapes, ${IFS}/$IFS word-splitting and trailing comments are resolved. A lone `&` is a background/
// list separator (so `rm -rf /&whoami` still segments — it runs rm in the background then whoami),
// EXCEPT when it forms an fd-dup redirect (`>&`, `&>`, `2>&1`), which is kept as token text so
// reverse-shell patterns survive. Known limitations (best-effort; raw view still scanned): it does not
// decode ANSI-C `$'\xNN'` quoting, nor run command/process substitution `$(…)`/`` `…` ``.
export function parseShell(cmd) {
  const s = String(cmd || "").slice(0, CAP);
  const segments = [];
  let argv = [], cur = "", hasTok = false;
  const endTok = () => { if (hasTok) argv.push(cur); cur = ""; hasTok = false; };
  const endSeg = (op) => { endTok(); segments.push({ argv, op }); argv = []; };
  let i = 0;
  const n = s.length;
  while (i < n) {
    const c = s[i];
    if (c === "'") { // single quotes: everything literal until the next '
      hasTok = true; i++;
      while (i < n && s[i] !== "'") { cur += s[i]; i++; }
      i++; continue;
    }
    if (c === '"') { // double quotes: literal until ", with \" \\ \$ \` escapes
      hasTok = true; i++;
      while (i < n && s[i] !== '"') {
        if (s[i] === "\\" && i + 1 < n && (s[i + 1] === '"' || s[i + 1] === "\\" || s[i + 1] === "$" || s[i + 1] === "`")) { cur += s[i + 1]; i += 2; }
        else { cur += s[i]; i++; }
      }
      i++; continue;
    }
    if (c === "\\") { // backslash escape (unquoted): next char is literal; \<newline> is a line-continuation
      if (i + 1 < n) { if (s[i + 1] === "\n") { i += 2; continue; } cur += s[i + 1]; hasTok = true; i += 2; continue; }
      i++; continue;
    }
    if (c === "$") { // $IFS / ${IFS...} act as a word separator; other ${…}/$… kept as literal token text
      if (s.substr(i, 4) === "$IFS" && !/[A-Za-z0-9_]/.test(s[i + 4] || "")) { endTok(); i += 4; continue; }
      if (s.substr(i, 2) === "${") {
        const close = s.indexOf("}", i);
        const inner = close >= 0 ? s.slice(i + 2, close) : s.slice(i + 2);
        if (/^IFS/.test(inner)) { endTok(); i = close >= 0 ? close + 1 : n; continue; }
        cur += close >= 0 ? s.slice(i, close + 1) : s.slice(i); hasTok = true; i = close >= 0 ? close + 1 : n; continue;
      }
      cur += c; hasTok = true; i++; continue;
    }
    if (c === "#" && !hasTok) { while (i < n && s[i] !== "\n") i++; continue; } // comment to end of line
    if (c === "|") { const two = s[i + 1] === "|"; endSeg(two ? "||" : "|"); i += two ? 2 : 1; continue; }
    if (c === "&") { // && = AND-list; lone & = background/list SEPARATOR; but >& / &> / 2>&1 are fd-dups → keep as text
      if (s[i + 1] === "&") { endSeg("&&"); i += 2; continue; }
      if (cur.endsWith(">") || s[i + 1] === ">") { cur += c; hasTok = true; i++; continue; }
      endSeg("&"); i++; continue;
    }
    if (c === ";") { endSeg(";"); i++; continue; }
    if (c === "\n") { endSeg("\n"); i++; continue; }
    if (c === " " || c === "\t" || c === "\r") { endTok(); i++; continue; }
    cur += c; hasTok = true; i++;
  }
  endSeg(null);
  return segments.filter((seg) => seg.argv.length > 0 || seg.op);
}

// Canonical, de-obfuscated command string: each segment's argv rejoined with single spaces, pipeline
// operators preserved (so `curl${IFS}x|sh` → "curl x | sh" still trips a pipe-to-shell rule). This is
// the extra scan VIEW the threat catalog matches against, alongside the raw command.
export function canonicalize(cmd) {
  return parseShell(cmd)
    .map((seg) => seg.argv.join(" ") + (seg.op && seg.op !== "\n" ? " " + seg.op : ""))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

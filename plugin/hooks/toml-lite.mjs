// toml-lite.mjs — a small, TOTAL TOML reader for inspecting agent config files (Codex config.toml and
// requirements.toml). Read-only: CAGIS never rewrites a user's TOML.
//
//   parseToml(text) → { value, errors }   value = the tables it could read; errors = "line N: why" strings
//
// Covers what agent configs use: comments, bare/quoted/dotted keys, [table] and [[array.of.tables]]
// headers (quoted segments included, e.g. [hooks.state."/p/hooks.json:pre_tool_use:0:0"]), basic and literal
// strings (single- and multi-line, every TOML escape), integers (dec/hex/oct/bin, `_`), floats, inf/nan,
// booleans, dates/times (kept as their text), arrays and inline tables. It is deliberately lenient where
// TOML is strict (re-opening a table is allowed) and never throws: a line it cannot read is skipped, reported
// in `errors`, and a bad table header detaches the keys under it so they never land in the previous table.
// Keys are stored as own data properties (a `__proto__` key cannot reach the prototype). Pure: no I/O.

const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const put = (o, k, val) => { Object.defineProperty(o, k, { value: val, writable: true, enumerable: true, configurable: true }); return val; };
const isTable = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

const BARE = /[A-Za-z0-9_-]/;
const SCALAR_CHAR = /[A-Za-z0-9_+\-.:]/;
const ESCAPES = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", e: "\u001b", '"': '"', "\\": "\\" };
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME = /^\d{4}-\d{2}-\d{2}([Tt ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?([Zz]|[+-]\d{2}:\d{2})?$/;
const TIME = /^\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

class TomlError extends Error {}
const fail = (msg) => { throw new TomlError(msg); };

export function parseToml(text) {
  const src = (typeof text === "string" ? text : text === null || text === undefined ? "" : String(text))
    .replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const n = src.length;
  const root = {};
  const errors = [];
  let cur = root;
  let i = 0;

  const ws = () => { while (i < n && (src[i] === " " || src[i] === "\t")) i++; };
  const comment = () => { if (src[i] === "#") while (i < n && src[i] !== "\n") i++; };
  const wsnl = () => { for (;;) { ws(); comment(); if (src[i] !== "\n") return; i++; } };
  const lineOf = (pos) => { let l = 1; for (let k = 0; k < pos; k++) if (src[k] === "\n") l++; return l; };

  function escape() { // just after a backslash
    const c = src[i++];
    if (c !== undefined && own(ESCAPES, c)) return ESCAPES[c];
    if (c === "u" || c === "U") {
      const len = c === "u" ? 4 : 8;
      const hex = src.slice(i, i + len);
      if (hex.length !== len || !/^[0-9A-Fa-f]+$/.test(hex)) fail("invalid unicode escape");
      i += len;
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) fail("invalid unicode scalar value");
      return String.fromCodePoint(cp);
    }
    return fail(`invalid escape '\\${c ?? ""}'`);
  }

  function multiLineBasic() {
    i += 3;
    if (src[i] === "\n") i++;
    let out = "";
    for (;;) {
      if (i >= n) fail("unterminated multi-line string");
      if (src.startsWith('"""', i)) {
        let q = 3;
        while (src[i + q] === '"' && q < 5) q++; // up to two quotes right before the closer are content
        out += '"'.repeat(q - 3);
        i += q;
        return out;
      }
      const c = src[i++];
      if (c !== "\\") { out += c; continue; }
      let j = i;
      while (j < n && (src[j] === " " || src[j] === "\t")) j++;
      if (src[j] === "\n") { i = j; while (i < n && (src[i] === " " || src[i] === "\t" || src[i] === "\n")) i++; continue; } // line-ending backslash
      out += escape();
    }
  }

  function basicString() {
    if (src.startsWith('"""', i)) return multiLineBasic();
    i++;
    let out = "";
    for (;;) {
      if (i >= n || src[i] === "\n") fail("unterminated string");
      const c = src[i++];
      if (c === '"') return out;
      out += c === "\\" ? escape() : c;
    }
  }

  function literalString() {
    if (src.startsWith("'''", i)) {
      i += 3;
      if (src[i] === "\n") i++;
      const end = src.indexOf("'''", i);
      if (end < 0) fail("unterminated multi-line literal string");
      let e = end;
      while (src[e + 3] === "'" && e - end < 2) e++;
      const s = src.slice(i, e);
      i = e + 3;
      return s;
    }
    i++;
    const s = i;
    while (i < n && src[i] !== "'" && src[i] !== "\n") i++;
    if (src[i] !== "'") fail("unterminated literal string");
    return src.slice(s, i++);
  }

  function keySegment() {
    if (src[i] === '"') return basicString();
    if (src[i] === "'") return literalString();
    const s = i;
    while (i < n && BARE.test(src[i])) i++;
    if (i === s) fail("expected a key");
    return src.slice(s, i);
  }

  function keyPath() {
    const path = [keySegment()];
    for (;;) {
      ws();
      if (src[i] !== ".") return path;
      i++;
      ws();
      path.push(keySegment());
    }
  }

  function scalar() {
    const s = i;
    while (i < n && SCALAR_CHAR.test(src[i])) i++;
    let tok = src.slice(s, i);
    if (DATE_ONLY.test(tok) && src[i] === " " && /^\d{2}:\d{2}/.test(src.slice(i + 1, i + 6))) {
      i++;
      while (i < n && /[0-9:.+\-Zz]/.test(src[i])) i++;
      tok = src.slice(s, i);
    }
    if (tok === "true") return true;
    if (tok === "false") return false;
    if (/^[+-]?inf$/.test(tok)) return tok[0] === "-" ? -Infinity : Infinity;
    if (/^[+-]?nan$/.test(tok)) return NaN;
    const radix = { x: 16, o: 8, b: 2 }[tok[1]];
    if (tok[0] === "0" && radix && /^0[xob][0-9A-Fa-f_]+$/.test(tok)) {
      const digits = tok.slice(2).replace(/_/g, "");
      const ok = { 16: /^[0-9A-Fa-f]+$/, 8: /^[0-7]+$/, 2: /^[01]+$/ }[radix].test(digits);
      if (ok) return parseInt(digits, radix);
    }
    if (/^[+-]?\d[\d_]*(\.\d[\d_]*)?([eE][+-]?\d[\d_]*)?$/.test(tok)) return Number(tok.replace(/_/g, ""));
    if (DATETIME.test(tok) || TIME.test(tok)) return tok;
    return fail(tok ? `unsupported value '${tok.slice(0, 24)}'` : "expected a value");
  }

  function array() {
    i++;
    const out = [];
    for (;;) {
      wsnl();
      if (src[i] === "]") { i++; return out; }
      if (i >= n) fail("unterminated array");
      out.push(value());
      wsnl();
      if (src[i] === ",") { i++; continue; }
      if (src[i] === "]") { i++; return out; }
      fail("expected ',' or ']' in an array");
    }
  }

  function inlineTable() {
    i++;
    const t = {};
    ws();
    if (src[i] === "}") { i++; return t; }
    for (;;) {
      ws();
      const [path, val] = keyValue();
      assign(t, path, val);
      ws();
      if (src[i] === ",") { i++; continue; }
      if (src[i] === "}") { i++; return t; }
      fail("expected ',' or '}' in an inline table");
    }
  }

  function value() {
    const c = src[i];
    if (c === '"') return basicString();
    if (c === "'") return literalString();
    if (c === "[") return array();
    if (c === "{") return inlineTable();
    return scalar();
  }

  function keyValue() {
    const path = keyPath();
    if (src[i] !== "=") fail("expected '=' after a key");
    i++;
    ws();
    return [path, value()];
  }

  function assign(target, path, val) {
    let t = target;
    for (const k of path.slice(0, -1)) {
      if (!own(t, k)) put(t, k, {});
      else if (!isTable(t[k])) fail(`key '${k}' already holds a value`);
      t = t[k];
    }
    put(t, path[path.length - 1], val);
  }

  function header() {
    const isArray = src[i + 1] === "[";
    i += isArray ? 2 : 1;
    ws();
    const path = keyPath();
    const close = isArray ? "]]" : "]";
    if (!src.startsWith(close, i)) fail(`expected '${close}' to close the table header`);
    i += close.length;
    let t = root;
    for (const k of path.slice(0, -1)) {
      if (!own(t, k)) put(t, k, {});
      let next = t[k];
      if (Array.isArray(next)) next = next[next.length - 1];
      if (!isTable(next)) fail(`'${k}' is not a table`);
      t = next;
    }
    const last = path[path.length - 1];
    if (isArray) {
      if (!own(t, last)) put(t, last, []);
      if (!Array.isArray(t[last])) fail(`'${last}' is not an array of tables`);
      const fresh = {};
      t[last].push(fresh);
      return fresh;
    }
    if (!own(t, last)) put(t, last, {});
    if (!isTable(t[last])) fail(`'${last}' is not a table`);
    return t[last];
  }

  while (i < n) {
    wsnl();
    if (i >= n) break;
    const start = i;
    try {
      if (src[i] === "[") {
        const t = header();
        ws(); comment();
        if (i < n && src[i] !== "\n") fail("unexpected text after the table header");
        cur = t;
      } else {
        const [path, val] = keyValue();
        ws(); comment();
        if (i < n && src[i] !== "\n") fail("unexpected text after the value");
        assign(cur, path, val);
      }
    } catch (e) {
      errors.push(`line ${lineOf(start)}: ${e instanceof TomlError ? e.message : `unreadable (${e?.message || e})`}`);
      if (src[start] === "[") cur = {}; // keys under a bad header must not land in the previous table
      i = start;
      while (i < n && src[i] !== "\n") i++;
    }
  }
  return { value: root, errors };
}

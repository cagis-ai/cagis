// hook-io.mjs — the I/O primitives every CAGIS hook shares, whatever agent invoked it.
//
//   readStdin(stream?)                       whole stdin as UTF-8 (multi-byte safe across chunks, leading BOM dropped)
//   writeAndExit({stdout, stderr, exitCode}) write both streams, exit ONLY after both have flushed
//   isRendered(x)                            x is a rendered hook answer {stdout, stderr, exitCode}
//   noOpAnswer(adapter, hook, ev?)           a best-effort hook's "nothing to say": adapter.render(hook, {}), exit 0
//   exitNoOp(adapter, hook, ev?, io?)        print that answer (if any) and exit 0
//   shellQuote(path, platform?)              quote a path for a hook command line (POSIX '…' / Windows "…")
//   parseArgs(argv)                          → { agent, event, flags, positionals } for `hook <name> …` args
//   hookCommandLine({hook, agentId, …})      the `<runtime> <cagis-bin> hook <hook> --agent <id>` command line
//   splitCommandLine(cmd, platform?)         the words of a command line (reads back what shellQuote wrote)
//   hookCommandPaths(cmd, platform?)         {runtime, entry} of a command hookCommandLine wrote, else null
//   stableNodePath({execPath, env, existing}) a node path that survives a node upgrade (for hookCommandLine)
//
// Why writeAndExit exists: on macOS, writes to a pipe are asynchronous, so `process.stdout.write(x);
// process.exit(n)` delivers only the first 64 KB of x. For an agent that reads the decision from stdout
// that is unparseable output; for one that reads exit 2 + stderr, an empty stderr turns a deny into a
// "Failed" hook run, which several agents (Codex, Devin) treat as fail-OPEN. Exiting from the write
// callbacks guarantees the agent receives the whole decision.
//
// Pure module: Node built-ins only, nothing runs at import time (cagis-bin.mjs is the sole entrypoint).

import { win32, posix } from "node:path";
import { realpathSync, accessSync, statSync, constants as fsConstants } from "node:fs";

const realIo = () => ({ stdout: process.stdout, stderr: process.stderr, exit: (c) => process.exit(c) });

// One leading U+FEFF is dropped: Windows PowerShell pipes prefix a hook's stdin with a UTF-8 BOM, which JSON.parse
// rejects — the gate would deny every call unevaluated and the DLP hooks would skip it. Every hook reads through
// here, so they all accept a BOM-prefixed payload. Decoded after concatenation, so a BOM split across chunks counts.
export async function readStdin(stream = process.stdin) {
  const chunks = [];
  for await (const c of stream) chunks.push(typeof c === "string" ? Buffer.from(c, "utf8") : c);
  const text = Buffer.concat(chunks).toString("utf8");
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

// Exit code as an integer; anything unusable is 0. A numeric string ("2") is honoured so a sloppy
// renderer can't silently turn an exit-2 deny into success.
function toExitCode(v) {
  const n = Number(v);
  return Number.isInteger(n) ? n : 0;
}

export function writeAndExit(result, io = realIo()) {
  const { stdout = "", stderr = "", exitCode = 0 } = result || {};
  const code = toExitCode(exitCode);
  return new Promise((resolve) => {
    let pending = 2;
    let exited = false;
    const done = () => {
      if (--pending > 0 || exited) return;
      exited = true;
      io.exit(code);
      resolve();
    };
    const write = (stream, text) => {
      if (!text) return done();
      try {
        // The callback fires once the chunk is handed to the OS (or with an error, e.g. EPIPE when the
        // agent already closed the pipe). Either way there is nothing more we can deliver: exit with
        // the decision's code rather than hang until the agent's hook timeout.
        stream.write(String(text), () => done());
      } catch {
        done(); // deliberate: a throwing stream must not keep the process (and the agent) waiting
      }
    };
    write(io.stdout, stdout);
    write(io.stderr, stderr);
  });
}

export const isRendered = (o) => o !== null && typeof o === "object" && typeof o.stdout === "string" && typeof o.stderr === "string" && Number.isInteger(o.exitCode);

// What a best-effort hook (prompt, output, usage, session-end, inventory) answers when it has nothing to say: the
// resolved agent's own render(hook, {}). Claude Code's is empty, so its bytes never change. An agent that reads one
// JSON answer from every hook gets its no-op (Antigravity "{}", Cline {"cancel":false}, Cursor's prompt
// {"continue":true}) instead of an empty stdout it would log as a failed hook. The exit is always 0: a best-effort
// hook never blocks. A missing render, one that throws or one that returns garbage → null (print nothing).
export function noOpAnswer(adapter, hook, ev) {
  let out;
  try { out = adapter.render(hook, {}, ev); } catch { return null; } // deliberate: fail open, print nothing
  return isRendered(out) ? { stdout: out.stdout, stderr: out.stderr, exitCode: 0 } : null;
}

// Print the no-op answer (if any) and exit 0, after the streams have flushed.
export function exitNoOp(adapter, hook, ev, io) {
  return writeAndExit(noOpAnswer(adapter, hook, ev) || { stdout: "", stderr: "", exitCode: 0 }, io);
}

// Wait for a hook's best-effort reports together, for at most `ms`: resolves true once every one settled (a rejection
// counts — never thrown), false when the grace ran out first; whatever is still pending is abandoned when the hook
// exits. The timer is cleared on settling but never unref'd: the hook must still be running to answer at the grace.
export function settleWithin(promises, ms) {
  let timer;
  const grace = new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  const all = Promise.allSettled(promises).then(() => true);
  return Promise.race([all, grace]).finally(() => clearTimeout(timer));
}

// Quote one path for a hook command line. POSIX: single quotes (no $, `, \ or ! expansion inside),
// with embedded ' written as '\''. Windows (cmd.exe / PowerShell): double quotes — a Windows path can
// never legally contain ", so one that does is refused rather than emitted half-quoted. Control
// characters are refused everywhere: a newline in a hook command splits it into two commands.
export function shellQuote(value, platform = process.platform) {
  if (typeof value !== "string" || value === "") throw new TypeError("shellQuote: expected a non-empty path string");
  if (/[\0\r\n]/.test(value)) throw new TypeError("shellQuote: path contains a control character (NUL/CR/LF) and cannot be used in a hook command");
  if (platform === "win32") {
    if (value.includes('"')) throw new TypeError(`shellQuote: a path containing '"' cannot be quoted for cmd.exe: ${value}`);
    return `"${value}"`;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// Parse the args that follow `hook <name>` (cagis-bin passes them through). Only the flags in
// VALUE_FLAGS consume the next token (`--agent codex`); any other flag is boolean unless written
// `--name=value`, so `--dry-run extra` never swallows a positional. `--agent` given with no value
// yields "" (explicit-but-empty), which the gate treats as an unknown agent and DENIES — a malformed
// wiring must fail closed, not silently fall back to another agent's output format.
const VALUE_FLAGS = new Set(["agent", "event"]);
export function parseArgs(argv) {
  const list = Array.isArray(argv) ? argv.map(String) : [];
  const flags = {};
  const positionals = [];
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (!a.startsWith("--") || a === "--") { positionals.push(a); continue; }
    const eq = a.indexOf("=");
    if (eq !== -1) { flags[a.slice(2, eq)] = a.slice(eq + 1); continue; }
    const name = a.slice(2);
    const next = list[i + 1];
    if (VALUE_FLAGS.has(name) && next !== undefined && !next.startsWith("--")) { flags[name] = next; i++; }
    else flags[name] = true;
  }
  const strOrEmpty = (v) => (v === undefined ? undefined : v === true ? "" : String(v));
  return { agent: strOrEmpty(flags.agent), event: strOrEmpty(flags.event), flags, positionals };
}

// The hook command line CAGIS writes into an agent's config: the absolute runtime (desktop apps launched
// from the Dock have no `node` on PATH) and `--agent <id>` rather than an env prefix (`CAGIS_SOURCE=x cmd`
// does not run in cmd.exe / PowerShell), every path shell-quoted for the target platform. Lives here, not
// in agent-registry.mjs, so an adapter can build its own commands without importing the registry (which
// imports every adapter). The registry's buildCommand adds the "is this a known agent" check on top.
export function hookCommandLine({ hook, agentId, cliDir, binaryPath = null, nodePath = process.execPath, platform = process.platform } = {}) {
  if (typeof hook !== "string" || !/^[a-z][a-z0-9-]*$/.test(hook)) throw new TypeError(`hookCommandLine: invalid hook name ${JSON.stringify(hook)}`);
  if (typeof agentId !== "string" || !/^[a-z][a-z0-9-]*$/.test(agentId)) throw new TypeError(`hookCommandLine: invalid agent id ${JSON.stringify(agentId)}`);
  const tail = `hook ${hook} --agent ${agentId}`;
  if (binaryPath) return `${shellQuote(binaryPath, platform)} ${tail}`;
  if (!cliDir) throw new TypeError("hookCommandLine: cliDir is required in node mode (or pass binaryPath)");
  const pj = platform === "win32" ? win32.join : posix.join;
  return `${shellQuote(nodePath, platform)} ${shellQuote(pj(cliDir, "cagis-bin.mjs"), platform)} ${tail}`;
}

// The words of a hook command line — the inverse of shellQuote/hookCommandLine. POSIX: '…' is literal (so
// '\'' reads back as '), "…" honours \\ \" \$ \` escapes, a bare \ escapes the next character. Windows: "…"
// groups, backslashes are literal (shellQuote never writes a '"' inside a path). Never throws.
export function splitCommandLine(cmd, platform = process.platform) {
  if (typeof cmd !== "string") return [];
  const win = platform === "win32";
  const words = [];
  let cur = "", inWord = false, i = 0;
  while (i < cmd.length) {
    const c = cmd[i];
    if (/\s/.test(c)) { if (inWord) { words.push(cur); cur = ""; inWord = false; } i++; continue; }
    inWord = true;
    if (c === "'" && !win) {
      const end = cmd.indexOf("'", i + 1);
      cur += end === -1 ? cmd.slice(i + 1) : cmd.slice(i + 1, end);
      i = end === -1 ? cmd.length : end + 1;
    } else if (c === '"') {
      i++;
      while (i < cmd.length && cmd[i] !== '"') {
        if (!win && cmd[i] === "\\" && /["\\$`]/.test(cmd[i + 1] ?? "")) i++;
        cur += cmd[i++];
      }
      i++;
    } else if (c === "\\" && !win && i + 1 < cmd.length) {
      cur += cmd[i + 1];
      i += 2;
    } else {
      cur += c;
      i++;
    }
  }
  if (inWord) words.push(cur);
  return words;
}

// The runtime (node, or the cagis binary) and entry point (cagis-bin.mjs, node form only) of a command
// hookCommandLine wrote; null for any other shape (the env-prefixed legacy form, a foreign hook).
export function hookCommandPaths(cmd, platform = process.platform) {
  const w = splitCommandLine(cmd, platform);
  if (w.length >= 3 && /(^|[\\/])cagis-bin\.mjs$/.test(w[1]) && w[2] === "hook") return { runtime: w[0], entry: w[1] };
  if (w.length >= 2 && w[1] === "hook") return { runtime: w[0], entry: null };
  return null;
}

const realFs = {
  realpath: (p) => realpathSync(p),
  isExecutable: (p) => { accessSync(p, fsConstants.X_OK); return statSync(p).isFile(); },
};

// The node path to write into a hook command. process.execPath is the REAL file — under Homebrew, asdf,
// volta or a versioned install that is a version-specific path (…/Cellar/node/22.1.0/bin/node) the next
// upgrade deletes, after which every hook exits 127 and a Codex gate fails. So, in order:
//   1. `existing` — the runtime already wired, while it is still an absolute executable file. Re-wiring
//      (self-update runs it) then leaves the hook declaration, and so Codex's trust hash, unchanged.
//   2. the first node on PATH that resolves to the running node (the package manager's stable symlink).
//   3. execPath.
// A plain versioned install with no stable link (nvm) has no better answer than 3. Never throws.
export function stableNodePath({ execPath = process.execPath, env = process.env, platform = process.platform, existing = null, fs = realFs } = {}) {
  const win = platform === "win32";
  const p = win ? win32 : posix;
  const attempt = (f, fallback) => { try { return f(); } catch { return fallback; } };
  const runs = (path) => attempt(() => fs.isExecutable(path) === true, false);
  if (typeof existing === "string" && existing !== "" && p.isAbsolute(existing) && runs(existing)) return existing;
  const norm = (x) => (win ? String(x).toLowerCase() : String(x));
  const target = norm(attempt(() => fs.realpath(execPath), execPath));
  const e = env && typeof env === "object" ? env : {};
  const key = win ? Object.keys(e).find((k) => k.toUpperCase() === "PATH") : "PATH";
  const dirs = String((key && e[key]) || "").split(win ? ";" : ":");
  for (const dir of dirs) {
    if (!dir || !p.isAbsolute(dir)) continue; // a relative PATH entry depends on the hook's cwd
    const candidate = p.join(dir, win ? "node.exe" : "node");
    if (runs(candidate) && norm(attempt(() => fs.realpath(candidate), "")) === target) return candidate;
  }
  return execPath;
}

// hook-io.mjs — the I/O primitives every CAGIS hook shares, whatever agent invoked it.
//
//   readStdin(stream?)                       whole stdin as UTF-8 (multi-byte safe across chunks)
//   writeAndExit({stdout, stderr, exitCode}) write both streams, exit ONLY after both have flushed
//   shellQuote(path, platform?)              quote a path for a hook command line (POSIX '…' / Windows "…")
//   parseArgs(argv)                          → { agent, event, flags, positionals } for `hook <name> …` args
//   hookCommandLine({hook, agentId, …})      the `<runtime> <cagis-bin> hook <hook> --agent <id>` command line
//
// Why writeAndExit exists: on macOS, writes to a pipe are asynchronous, so `process.stdout.write(x);
// process.exit(n)` delivers only the first 64 KB of x. For an agent that reads the decision from stdout
// that is unparseable output; for one that reads exit 2 + stderr, an empty stderr turns a deny into a
// "Failed" hook run, which several agents (Codex, Devin) treat as fail-OPEN. Exiting from the write
// callbacks guarantees the agent receives the whole decision.
//
// Pure module: Node built-ins only, nothing runs at import time (cagis-bin.mjs is the sole entrypoint).

import { win32, posix } from "node:path";

const realIo = () => ({ stdout: process.stdout, stderr: process.stderr, exit: (c) => process.exit(c) });

export async function readStdin(stream = process.stdin) {
  const chunks = [];
  for await (const c of stream) chunks.push(typeof c === "string" ? Buffer.from(c, "utf8") : c);
  return Buffer.concat(chunks).toString("utf8");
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

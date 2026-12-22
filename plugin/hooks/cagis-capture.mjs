// cagis-capture.mjs — record an agent's raw hook payloads, REDACTED, so a new adapter can be built (and
// tested) from real fixtures instead of guessed docs (DESIGN §2.5).
//
//   cagis hook capture --agent <id> [--event <name>]   stdin → ~/.cagis/captures/<id>-<event>-<n>.json, then
//                                                      the agent's pass-through ("no objection") answer, exit 0.
//                                                      <event>: --event, else the payload's hook_event_name,
//                                                      else the adapter's optional eventName(payload)
//   cagis captures [--clear]                           list / delete those files
//
// Redaction is local and total: every string — values AND keys — goes through the DLP scanner with every
// category on (secrets and PII, plus the org's custom detectors, ignoring the email allowlist), each match
// becoming <redacted:detector>; numbers are scanned through their decimal text (an integer too large to
// scan faithfully becomes <redacted:long_number>); any string over 2 KB is dropped entirely as <truncated:N bytes>. Files are
// 0600 in a 0700 directory and never overwritten. The hook is best-effort: it never blocks the agent — a
// capture it cannot write is reported on stderr and the tool call proceeds.
//
// Export only — never self-executes (cagis-bin.mjs is the sole entrypoint).

import { mkdirSync, chmodSync, readdirSync, writeFileSync, statSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readStdin, writeAndExit, parseArgs } from "./hook-io.mjs";
import { passThrough } from "./adapter-kit.mjs";
import { ADAPTERS, AGENT_IDS, resolveAgent } from "./agent-registry.mjs";
import { redact, setCustomDetectors, setEmailAllowlist } from "./detectors.mjs";
import { readCustomDetectors } from "./vault.mjs";

export const CAPTURE_MAX_BYTES = 2048;
const MAX_DEPTH = 32;
const CAPTURE_FILE = /^[a-z0-9-]+-[A-Za-z0-9_-]+-\d+\.json$/;
const capturesDir = (home) => join(home, ".cagis", "captures");

function redactString(s) {
  const bytes = Buffer.byteLength(s, "utf8");
  if (bytes > CAPTURE_MAX_BYTES) return `<truncated:${bytes}>`;
  return redact(s, ["secret", "pii"]).text.replace(/\[REDACTED:([^\]]+)\]/g, "<redacted:$1>");
}

// A number is scanned through its decimal text (a card number sent as a JSON number is still a card number) and
// kept as a number when nothing matched. An integer past 2^53 was already rounded by JSON.parse, so its digits
// cannot be scanned faithfully — it is replaced outright.
function redactNumber(v) {
  if (Number.isInteger(v) && !Number.isSafeInteger(v)) return "<redacted:long_number>";
  const text = String(v);
  const out = redactString(text);
  return out === text ? v : out;
}

function walk(v, depth) {
  if (typeof v === "string") return redactString(v);
  if (typeof v === "number") return redactNumber(v);
  if (v === null || typeof v !== "object") return v;
  if (depth >= MAX_DEPTH) return "<truncated:depth>";
  if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
  const out = {};
  for (const [k, x] of Object.entries(v)) out[redactString(k)] = walk(x, depth + 1);
  return out;
}

// The capture-safe copy of a payload. Sets the scanner's custom detectors (default: none) and clears the email
// allowlist — a capture is shared as a fixture, so even "internal" addresses are redacted.
export function redactForCapture(value, { customDetectors = [] } = {}) {
  setCustomDetectors(Array.isArray(customDetectors) ? customDetectors : []);
  setEmailAllowlist(null);
  return walk(value, 0);
}

// The event part of the file name: --event, else the payload's own event name (hook_event_name / hookEventName),
// else the adapter's optional eventName(payload) — for agents whose payloads name their event another way
// (Windsurf: agent_action_name) — else "event". Best-effort: an eventName that throws or returns a non-string
// counts as none.
function adapterEventName(adapter, payload) {
  try {
    const name = typeof adapter?.eventName === "function" ? adapter.eventName(payload) : undefined;
    return typeof name === "string" ? name : "";
  } catch {
    return ""; // deliberate: naming a capture never fails it
  }
}
export function captureEvent(flag, payload, adapter) {
  const p = payload !== null && typeof payload === "object" ? payload : {};
  const raw = flag || p.hook_event_name || p.hookEventName || adapterEventName(adapter, payload);
  const clean = String(raw).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
  return clean || "event";
}

const realFs = { mkdirSync, chmodSync, readdirSync, writeFileSync };

// Write one capture: next free <id>-<event>-<n>.json (exclusive create, so concurrent hooks never clobber; a
// name another hook took first moves on to the next, up to 20 tries). `fs` is injectable for tests.
export function writeCapture(home, id, event, body, fs = realFs) {
  const { mkdirSync, chmodSync, readdirSync, writeFileSync } = fs;
  const dir = capturesDir(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700); // an existing, looser directory is tightened
  const prefix = `${id}-${event}-`;
  let n = 0;
  for (const f of readdirSync(dir)) {
    const m = f.startsWith(prefix) ? f.slice(prefix.length).match(/^(\d+)\.json$/) : null;
    if (m) n = Math.max(n, Number(m[1]));
  }
  const text = JSON.stringify(body, null, 2) + "\n";
  for (let i = 1; i <= 20; i++) {
    const path = join(dir, `${prefix}${n + i}.json`);
    try {
      writeFileSync(path, text, { mode: 0o600, flag: "wx" });
      chmodSync(path, 0o600);
      return path;
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
    }
  }
  throw Object.assign(new Error("no free capture file name"), { code: "EEXIST" });
}

// `cagis hook capture`. deps (tests): home, readInput, io, env, customDetectors, fs, adapters (an adapter
// table; undefined = the registry).
export async function main(args = [], deps = {}) {
  const { home = homedir(), readInput = () => readStdin(), io, env = process.env } = deps;
  const parsed = parseArgs(args);
  let text = null;
  try { text = String(await readInput()); } catch { text = null; } // nothing to capture; still answer
  let payload;
  try { payload = text === null ? undefined : JSON.parse(text); } catch { payload = undefined; }
  // CAGIS_SOURCE is the approval gate's legacy label only: a capture hook is identified by --agent or its payload.
  const { adapter, id } = resolveAgent({ args: parsed, env, payload, adapters: deps.adapters, useEnv: false });
  if (!adapter) {
    return writeAndExit({ ...passThrough(), stderr: `cagis capture: unknown agent '${id}' (known: ${AGENT_IDS.join(", ")}) — nothing captured.\n` }, io);
  }
  let note = "";
  if (text !== null) {
    try {
      const customDetectors = deps.customDetectors ?? readCustomDetectors();
      const body = payload === undefined ? { parseError: true, raw: text } : payload;
      writeCapture(home, id, captureEvent(parsed.event, payload, adapter), redactForCapture(body, { customDetectors }), deps.fs);
    } catch (e) {
      note = `cagis capture: capture not written (${e?.code || "error"}) — the tool call proceeds.\n`; // best-effort
    }
  }
  // render(hook, result, ev) like every hook; capture only records, so a parse that throws just means no event.
  let ev;
  try { ev = adapter.parse("capture", payload); } catch { ev = undefined; }
  let out;
  try { out = adapter.render("capture", {}, ev); } catch { out = passThrough(); }
  return writeAndExit({ stdout: out?.stdout || "", stderr: (out?.stderr || "") + note, exitCode: 0 }, io);
}

// `cagis captures [--clear]`. Returns the exit code. deps (tests): home, log.
export function capturesCmd(args = [], { home = homedir(), log = console.log } = {}) {
  const dir = capturesDir(home);
  let files = [];
  try { files = readdirSync(dir).filter((f) => CAPTURE_FILE.test(f)); } catch { files = []; } // no dir yet
  files.sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  if (args.includes("--clear")) {
    let removed = 0;
    for (const f of files) { try { rmSync(join(dir, f)); removed++; } catch { /* already gone */ } }
    log(`Removed ${removed} capture(s) from ${dir}.`);
    return 0;
  }
  if (!files.length) {
    log(`No captures yet (${dir}).`);
    log("Wire `cagis hook capture --agent <id> --event <event>` as a hook in the agent's config, use the agent, then run `cagis captures`.");
    for (const a of Object.values(ADAPTERS)) if (a.docs?.capture) log(`  ${a.id}: ${a.docs.capture}`);
    return 0;
  }
  for (const f of files) {
    let size = "?";
    try { size = String(statSync(join(dir, f)).size); } catch { /* raced with --clear */ }
    log(`  ${f.padEnd(44)}  ${size} B`);
  }
  log(`\n${files.length} capture(s) in ${dir} — redacted, but review one before committing it as a fixture (plugin/hooks/fixtures/agents/<id>/).`);
  return 0;
}

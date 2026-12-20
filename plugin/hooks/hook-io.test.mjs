// hook-io.mjs — the stdin/stdout/exit + argv + shell-quoting primitives every hook shares.
// The writeAndExit tests pin the macOS async-pipe fix: a hook that writes then exits immediately loses
// everything past the first 64 KB of a piped stdout, which turns a large decision into unparseable output.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readStdin, writeAndExit, shellQuote, parseArgs, hookCommandLine } from "./hook-io.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

// A fake stream whose write() callbacks fire only when the test says so (simulates an async pipe).
function deferredStream() {
  const s = { chunks: [], cbs: [], write(chunk, cb) { s.chunks.push(String(chunk)); s.cbs.push(cb); return false; } };
  s.flush = (err) => { const cbs = s.cbs.splice(0); for (const cb of cbs) cb(err); };
  return s;
}

// ---- writeAndExit ----------------------------------------------------------------------------------

test("writeAndExit: exits only after BOTH stdout and stderr have flushed, with the given code", async () => {
  const out = deferredStream(); const err = deferredStream();
  const exits = [];
  const p = writeAndExit({ stdout: "OUT", stderr: "ERR", exitCode: 2 }, { stdout: out, stderr: err, exit: (c) => exits.push(c) });
  assert.deepEqual(out.chunks, ["OUT"]);
  assert.deepEqual(err.chunks, ["ERR"]);
  assert.deepEqual(exits, [], "must not exit before any flush");
  out.flush();
  assert.deepEqual(exits, [], "must not exit while stderr is still pending");
  err.flush();
  await p;
  assert.deepEqual(exits, [2], "exits exactly once, after both flushed");
});

test("writeAndExit: stderr flushing first still waits for stdout", async () => {
  const out = deferredStream(); const err = deferredStream();
  const exits = [];
  const p = writeAndExit({ stdout: "A", stderr: "B", exitCode: 0 }, { stdout: out, stderr: err, exit: (c) => exits.push(c) });
  err.flush();
  assert.deepEqual(exits, []);
  out.flush();
  await p;
  assert.deepEqual(exits, [0]);
});

test("writeAndExit: empty streams are not written and do not block the exit", async () => {
  const out = deferredStream(); const err = deferredStream();
  const exits = [];
  await writeAndExit({ stdout: "", exitCode: 0 }, { stdout: out, stderr: err, exit: (c) => exits.push(c) });
  assert.deepEqual(out.chunks, []);
  assert.deepEqual(err.chunks, []);
  assert.deepEqual(exits, [0]);
});

test("writeAndExit: a missing/garbled exitCode defaults to 0; a numeric string is honoured", async () => {
  const exits = [];
  const io = { stdout: deferredStream(), stderr: deferredStream(), exit: (c) => exits.push(c) };
  await writeAndExit({}, io);
  await writeAndExit({ exitCode: "nope" }, io);
  await writeAndExit({ exitCode: "2" }, io);
  await writeAndExit(undefined, io);
  assert.deepEqual(exits, [0, 0, 2, 0]);
});

test("writeAndExit: a write error (EPIPE callback) or a throwing stream still exits — the decision code survives", async () => {
  const exits = [];
  const out = deferredStream();
  const throwing = { write() { throw new Error("EPIPE"); } };
  const p = writeAndExit({ stdout: "x", stderr: "y", exitCode: 2 }, { stdout: out, stderr: throwing, exit: (c) => exits.push(c) });
  out.flush(new Error("EPIPE"));
  await p;
  assert.deepEqual(exits, [2]);
});

test("writeAndExit (process): a multi-MB stdout and a large stderr arrive COMPLETE through real pipes", async () => {
  const mod = pathToFileURL(join(HERE, "hook-io.mjs")).href;
  const script = `import { writeAndExit } from ${JSON.stringify(mod)};
    await writeAndExit({ stdout: "o".repeat(3_000_000) + "END", stderr: "e".repeat(300_000) + "END", exitCode: 3 });`;
  const r = await new Promise((resolve) => {
    const ch = spawn(process.execPath, ["--input-type=module", "-e", script]);
    let o = 0, e = 0, oTail = "", eTail = "";
    ch.stdout.on("data", (d) => { o += d.length; oTail = (oTail + d).slice(-3); });
    ch.stderr.on("data", (d) => { e += d.length; eTail = (eTail + d).slice(-3); });
    ch.on("close", (code) => resolve({ code, o, e, oTail, eTail }));
  });
  assert.equal(r.code, 3);
  assert.equal(r.o, 3_000_003, "stdout must not be truncated at the pipe buffer size");
  assert.equal(r.oTail, "END");
  assert.equal(r.e, 300_003);
  assert.equal(r.eTail, "END");
});

// ---- readStdin -------------------------------------------------------------------------------------

test("readStdin: concatenates chunks as UTF-8, including a multi-byte char split across chunks", async () => {
  const bytes = Buffer.from('{"p":"héllo"}', "utf8");
  const split = bytes.indexOf(0xc3) + 1; // cut INSIDE the 2-byte "é"
  const s = await readStdin(Readable.from([bytes.subarray(0, split), bytes.subarray(split)]));
  assert.equal(s, '{"p":"héllo"}');
});

test("readStdin: an empty stream yields the empty string", async () => {
  assert.equal(await readStdin(Readable.from([])), "");
});

// ---- shellQuote ------------------------------------------------------------------------------------

test("shellQuote (POSIX): single-quotes, so spaces, quotes and $ survive a real shell verbatim", () => {
  const nasty = ["/plain/path", "/Users/a b/My Apps/node", "/x/it's/node", '/x/"dq"/node', "/x/$HOME/`id`/node", "/x/a\\b/!c/*"];
  for (const p of nasty) {
    const q = shellQuote(p, "darwin");
    assert.ok(q.startsWith("'") && q.endsWith("'"), q);
    const r = spawnSync("/bin/sh", ["-c", `printf %s ${q}`], { encoding: "utf8" });
    assert.equal(r.stdout, p, `round-trip through sh for ${p}`);
  }
  assert.equal(shellQuote("it's", "linux"), `'it'\\''s'`);
});

test("shellQuote (Windows): double-quotes; a path that cannot be quoted safely is refused", () => {
  assert.equal(shellQuote("C:\\Program Files\\nodejs\\node.exe", "win32"), '"C:\\Program Files\\nodejs\\node.exe"');
  assert.throws(() => shellQuote('C:\\x"y\\node.exe', "win32"), /cannot be quoted/);
});

test("shellQuote: refuses empty / non-string / control-character input instead of emitting a broken command", () => {
  for (const bad of ["", undefined, null, 42, "/x/a\nb", "/x/a\rb", "/x/a\0b"]) {
    assert.throws(() => shellQuote(bad, "darwin"), /shellQuote/, `should refuse ${JSON.stringify(bad)}`);
    assert.throws(() => shellQuote(bad, "win32"), /shellQuote/);
  }
});

test("shellQuote: defaults to the running platform", () => {
  const q = shellQuote("/a b");
  assert.equal(q, process.platform === "win32" ? '"/a b"' : "'/a b'");
});

// ---- parseArgs -------------------------------------------------------------------------------------

test("parseArgs: no args → nothing explicit", () => {
  assert.deepEqual(parseArgs([]), { agent: undefined, event: undefined, flags: {}, positionals: [] });
  assert.deepEqual(parseArgs(undefined), { agent: undefined, event: undefined, flags: {}, positionals: [] });
  assert.deepEqual(parseArgs("--agent codex"), { agent: undefined, event: undefined, flags: {}, positionals: [] });
});

test("parseArgs: --agent <id>, --agent=<id>, --event <name>, boolean flags and positionals", () => {
  assert.equal(parseArgs(["--agent", "codex"]).agent, "codex");
  const a = parseArgs(["--agent=cursor", "--event", "beforeShellExecution", "--dry-run", "extra"]);
  assert.equal(a.agent, "cursor");
  assert.equal(a.event, "beforeShellExecution");
  assert.equal(a.flags["dry-run"], true);
  assert.deepEqual(a.positionals, ["extra"]);
  assert.equal(parseArgs(["--agent", "a", "--agent", "b"]).agent, "b", "last one wins");
});

test("parseArgs: an explicit --agent with no value is the EMPTY id (so the gate fails closed), never 'absent'", () => {
  assert.equal(parseArgs(["--agent"]).agent, "");
  assert.equal(parseArgs(["--agent="]).agent, "");
  const a = parseArgs(["--agent", "--event", "x"]);
  assert.equal(a.agent, "");
  assert.equal(a.event, "x");
});

// ---- hookCommandLine (shared by agent-registry.buildCommand and adapters that cannot import the registry) ----

test("hookCommandLine: node mode = quoted absolute runtime + quoted cagis-bin + `hook <name> --agent <id>`", () => {
  assert.equal(
    hookCommandLine({ hook: "output", agentId: "codex", cliDir: "/Users/u/.cagis/cli", nodePath: "/usr/bin/node", platform: "linux" }),
    "'/usr/bin/node' '/Users/u/.cagis/cli/cagis-bin.mjs' hook output --agent codex",
  );
  assert.equal(
    hookCommandLine({ hook: "approval", agentId: "codex", cliDir: "C:\\c", nodePath: "C:\\n\\node.exe", platform: "win32" }),
    '"C:\\n\\node.exe" "C:\\c\\cagis-bin.mjs" hook approval --agent codex',
  );
});

test("hookCommandLine: binary mode ignores cliDir; defaults are process.execPath and the running platform", () => {
  assert.equal(hookCommandLine({ hook: "prompt", agentId: "codex", binaryPath: "/usr/local/bin/cagis", platform: "darwin" }), "'/usr/local/bin/cagis' hook prompt --agent codex");
  assert.ok(hookCommandLine({ hook: "prompt", agentId: "x", cliDir: "/c" }).includes(process.execPath));
});

test("hookCommandLine: refuses a malformed hook name or agent id, and node mode without cliDir", () => {
  assert.throws(() => hookCommandLine({ hook: "Approval; rm -rf /", agentId: "codex", cliDir: "/c" }), /invalid hook name/);
  assert.throws(() => hookCommandLine({ hook: "approval", agentId: "codex; id", cliDir: "/c" }), /invalid agent id/);
  assert.throws(() => hookCommandLine({ hook: "approval", agentId: "", cliDir: "/c" }), /invalid agent id/);
  assert.throws(() => hookCommandLine({ hook: "approval", agentId: "codex" }), /cliDir is required/);
  assert.throws(() => hookCommandLine(), /invalid hook name/);
});

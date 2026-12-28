// hook-io.mjs — the stdin/stdout/exit + argv + shell-quoting primitives every hook shares.
// The writeAndExit tests pin the macOS async-pipe fix: a hook that writes then exits immediately loses
// everything past the first 64 KB of a piped stdout, which turns a large decision into unparseable output.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readStdin, writeAndExit, isRendered, noOpAnswer, exitNoOp, shellQuote, parseArgs, hookCommandLine, splitCommandLine, hookCommandPaths, stableNodePath, settleWithin } from "./hook-io.mjs";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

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

// ---- the best-effort hooks' "nothing to say" answer ------------------------------------------------

const answer = (stdout, stderr = "", exitCode = 0) => ({ stdout, stderr, exitCode });

test("isRendered: exactly {stdout: string, stderr: string, exitCode: integer}", () => {
  assert.equal(isRendered(answer("", "", 0)), true);
  assert.equal(isRendered(answer("{}", "x", 2)), true);
  for (const bad of [null, undefined, "x", 0, [], {}, { stdout: "", stderr: "" }, { stdout: 1, stderr: "", exitCode: 0 }, { stdout: "", stderr: null, exitCode: 0 }, { stdout: "", stderr: "", exitCode: 1.5 }, { stdout: "", stderr: "", exitCode: "0" }]) {
    assert.equal(isRendered(bad), false, JSON.stringify(bad));
  }
});

test("noOpAnswer: the agent's own render(hook, {}, ev) — Claude Code's empty answer, Antigravity's {} — and never a blocking exit", () => {
  const seen = [];
  const ag = { render: (hook, result, ev) => { seen.push([hook, result, ev]); return answer("{}"); } };
  assert.deepEqual(noOpAnswer(ag, "usage", { sessionId: "s" }), answer("{}"));
  assert.deepEqual(seen, [["usage", {}, { sessionId: "s" }]], "render gets the hook, an EMPTY result and the parsed event");
  assert.deepEqual(noOpAnswer({ render: () => answer("") }, "prompt"), answer(""));
  // A best-effort hook never blocks: whatever exit code the no-op carries, the hook exits 0.
  assert.deepEqual(noOpAnswer({ render: () => answer("x", "e", 2) }, "prompt"), answer("x", "e", 0));
});

test("noOpAnswer: no adapter, no render, a render that throws or returns garbage → null (the hook prints nothing)", () => {
  const throws = { render: () => { throw new Error("boom"); } };
  for (const a of [null, undefined, {}, { render: "x" }, throws, { render: () => null }, { render: () => "{}" }, { render: () => ({ stdout: "{}", stderr: "" }) }]) {
    assert.equal(noOpAnswer(a, "usage"), null);
  }
});

test("exitNoOp: a non-empty no-op is written whole, then exit 0; an empty or unusable one exits 0 writing nothing", async () => {
  for (const [adapter, want] of [
    [{ render: () => answer("{}") }, ["{}", null]],
    [{ render: () => answer('{"cancel":false}', "note", 2) }, ['{"cancel":false}', "note"]],
    [{ render: () => answer("") }, [null, null]],
    [{ render: () => { throw new Error("boom"); } }, [null, null]],
    [null, [null, null]],
  ]) {
    const out = deferredStream(); const err = deferredStream();
    const exits = [];
    const p = exitNoOp(adapter, "output", undefined, { stdout: out, stderr: err, exit: (c) => exits.push(c) });
    out.flush(); err.flush();
    await p;
    assert.deepEqual([out.chunks[0] ?? null, err.chunks[0] ?? null], want);
    assert.deepEqual(exits, [0]);
  }
});

test("readStdin: concatenates chunks as UTF-8, including a multi-byte char split across chunks", async () => {
  const bytes = Buffer.from('{"p":"héllo"}', "utf8");
  const split = bytes.indexOf(0xc3) + 1; // cut INSIDE the 2-byte "é"
  const s = await readStdin(Readable.from([bytes.subarray(0, split), bytes.subarray(split)]));
  assert.equal(s, '{"p":"héllo"}');
});

test("readStdin: an empty stream yields the empty string", async () => {
  assert.equal(await readStdin(Readable.from([])), "");
});

// Windows PowerShell pipes prefix a hook's stdin with a UTF-8 BOM (EF BB BF). JSON.parse rejects it, so an agent's
// payload would be "unparseable" — denied unevaluated by the gate, and skipped by every DLP hook.
test("readStdin: strips ONE leading UTF-8 BOM (U+FEFF) — also when its bytes are split across chunks", async () => {
  const body = Buffer.from('{"tool_name":"Bash"}', "utf8");
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  assert.equal(await readStdin(Readable.from([Buffer.concat([bom, body])])), '{"tool_name":"Bash"}');
  assert.equal(await readStdin(Readable.from([bom.subarray(0, 1), Buffer.concat([bom.subarray(1), body])])), '{"tool_name":"Bash"}');
  assert.equal(await readStdin(Readable.from(["\uFEFF" + '{"a":1}'])), '{"a":1}', "a string chunk too");
  assert.equal(await readStdin(Readable.from([bom])), "", "a BOM alone is empty input");
});

test("readStdin: only a LEADING BOM is removed — a second one, or one later in the text, is data", async () => {
  assert.equal(await readStdin(Readable.from(["\uFEFF\uFEFFx"])), "\uFEFFx");
  assert.equal(await readStdin(Readable.from(['{"p":"a\uFEFFb"}'])), '{"p":"a\uFEFFb"}');
  assert.equal(await readStdin(Readable.from([" \uFEFF{}"])), " \uFEFF{}");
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

// ---- splitCommandLine / hookCommandPaths: read back the paths of a command CAGIS wrote ----------------

test("splitCommandLine: POSIX '…' (with '\\'' escapes), \"…\" and bare words; Windows \"…\" and bare words", () => {
  const posixCmd = hookCommandLine({ hook: "approval", agentId: "codex", cliDir: "/Users/a b/it's/.cagis/cli", nodePath: "/opt/my node/bin/node", platform: "linux" });
  assert.deepEqual(splitCommandLine(posixCmd, "linux"), ["/opt/my node/bin/node", "/Users/a b/it's/.cagis/cli/cagis-bin.mjs", "hook", "approval", "--agent", "codex"]);
  assert.deepEqual(splitCommandLine('CAGIS_SOURCE=codex node "$HOME/.cagis/cli/cagis-bin.mjs" hook approval', "linux"), ["CAGIS_SOURCE=codex", "node", "$HOME/.cagis/cli/cagis-bin.mjs", "hook", "approval"]);
  assert.deepEqual(splitCommandLine("  a\\ b   'c'd\"e\"  ", "darwin"), ["a b", "cde"]);
  const winCmd = hookCommandLine({ hook: "approval", agentId: "codex", cliDir: "C:\\Users\\u\\.cagis\\cli", nodePath: "C:\\Program Files\\nodejs\\node.exe", platform: "win32" });
  assert.deepEqual(splitCommandLine(winCmd, "win32"), ["C:\\Program Files\\nodejs\\node.exe", "C:\\Users\\u\\.cagis\\cli\\cagis-bin.mjs", "hook", "approval", "--agent", "codex"]);
  for (const bad of [null, undefined, 42, ""]) assert.deepEqual(splitCommandLine(bad, "linux"), []);
});

test("hookCommandPaths: node form → {runtime, entry}; binary form → {runtime}; anything else → null", () => {
  const node = hookCommandLine({ hook: "approval", agentId: "codex", cliDir: "/h/.cagis/cli", nodePath: "/opt/homebrew/bin/node", platform: "linux" });
  assert.deepEqual(hookCommandPaths(node, "linux"), { runtime: "/opt/homebrew/bin/node", entry: "/h/.cagis/cli/cagis-bin.mjs" });
  const bin = hookCommandLine({ hook: "approval", agentId: "codex", binaryPath: "/usr/local/bin/cagis", platform: "linux" });
  assert.deepEqual(hookCommandPaths(bin, "linux"), { runtime: "/usr/local/bin/cagis", entry: null });
  assert.deepEqual(hookCommandPaths('CAGIS_SOURCE=codex node "$HOME/.cagis/cli/cagis-bin.mjs" hook approval', "linux"), null, "env-prefixed legacy form");
  for (const other of ["node /my/hook.mjs", "", null]) assert.equal(hookCommandPaths(other, "linux"), null, String(other));
});

// ---- stableNodePath: never pin a version-specific node that a package manager will delete -------------

function withTmp(fn) {
  const dir = mkdtempSync(join(tmpdir(), "cagis-hook-io-node-"));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
function exe(path) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "#!/bin/sh\n"); chmodSync(path, 0o755); return path; }

test("stableNodePath: a PATH entry that resolves to the running node (Homebrew / asdf / volta symlink) wins over the versioned path", { skip: process.platform === "win32" }, () => withTmp((t) => {
  const real = exe(join(t, "Cellar", "node", "22.1.0", "bin", "node"));
  mkdirSync(join(t, "bin"));
  symlinkSync(real, join(t, "bin", "node"));
  exe(join(t, "other", "node")); // a different node earlier on PATH is NOT the running one
  const env = { PATH: ["relative/dir", join(t, "missing"), join(t, "other"), join(t, "bin")].join(":") };
  assert.equal(stableNodePath({ execPath: real, env, platform: "linux" }), join(t, "bin", "node"));
  assert.equal(stableNodePath({ execPath: real, env: { PATH: "" }, platform: "linux" }), real, "nothing stable on PATH → the running node");
  assert.equal(stableNodePath({ execPath: real, env: {}, platform: "linux" }), real);
}));

test("stableNodePath: re-wiring keeps the runtime already wired while it still runs (the trusted declaration stays put)", { skip: process.platform === "win32" }, () => withTmp((t) => {
  const wired = exe(join(t, "old", "node"));
  const running = exe(join(t, "new", "node"));
  assert.equal(stableNodePath({ execPath: running, env: { PATH: "" }, platform: "linux", existing: wired }), wired);
  chmodSync(wired, 0o644);
  assert.equal(stableNodePath({ execPath: running, env: { PATH: "" }, platform: "linux", existing: wired }), running, "not executable any more → replaced");
  rmSync(wired);
  assert.equal(stableNodePath({ execPath: running, env: { PATH: "" }, platform: "linux", existing: wired }), running, "gone → replaced");
  for (const existing of ["node", "", null, 7, "rel/node"]) assert.equal(stableNodePath({ execPath: running, env: { PATH: "" }, platform: "linux", existing }), running, String(existing));
}));

test("stableNodePath (win32, injected fs): node.exe on Path (any case), ';'-separated, compared case-insensitively", () => {
  const real = "C:\\Program Files\\nodejs\\node.exe";
  const fs = {
    realpath: (p) => ({ "C:\\shims\\node.exe": "c:\\program files\\nodejs\\NODE.EXE", [real]: real }[p] ?? (() => { throw new Error("ENOENT"); })()),
    isExecutable: (p) => p === "C:\\shims\\node.exe" || p === real,
  };
  assert.equal(stableNodePath({ execPath: real, env: { Path: "C:\\none;C:\\shims" }, platform: "win32", fs }), "C:\\shims\\node.exe");
  assert.equal(stableNodePath({ execPath: real, env: { PATH: "C:\\none" }, platform: "win32", fs }), real);
  const throwing = { realpath: () => { throw new Error("boom"); }, isExecutable: () => { throw new Error("boom"); } };
  assert.equal(stableNodePath({ execPath: real, env: { Path: "C:\\shims" }, platform: "win32", fs: throwing, existing: "C:\\old\\node.exe" }), real, "never throws");
});

// settleWithin: a hook's best-effort reports, awaited together for at most a grace — never longer, never a throw.
test("settleWithin: resolves true once every promise settles (a rejection included), false at the grace, and never waits past it", async () => {
  assert.equal(await settleWithin([], 1000), true);
  assert.equal(await settleWithin([Promise.resolve(1), Promise.reject(new Error("down")), null, undefined], 1000), true);
  const t0 = Date.now();
  assert.equal(await settleWithin([new Promise(() => {}), Promise.resolve()], 50), false);
  const ms = Date.now() - t0;
  assert.ok(ms >= 40 && ms < 1000, `${ms} ms`);
  // Once everything settled the grace timer is cleared: it does not keep the process alive. (It is not unref'd: the hook
  // must still be alive to answer when the grace ends.)
  const child = spawnSync(process.execPath, ["--input-type=module", "-e",
    `import { settleWithin } from ${JSON.stringify(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "hook-io.mjs")).href)};
     const t0 = Date.now(); await settleWithin([Promise.resolve()], 60000); console.log(Date.now() - t0 < 5000 ? "done" : "slow");`], { encoding: "utf8", timeout: 20000 });
  assert.equal(child.stdout.trim(), "done", child.stderr);
});

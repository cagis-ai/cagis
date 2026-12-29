// adapter-kit.mjs — shared, pure helpers for the agent adapters and the gate core: degrading a decision
// to what an agent can enforce, the canonical renders, the session-id fallback, the Claude-shaped event
// normaliser, and the factory for "planned" (not-yet-supported) adapter stubs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  APPROVAL_DECISIONS, DENY_ONLY_SUFFIX, degradeApproval, claudeStyleApproval, dualFormDeny, passThrough,
  stableSessionId, claudeShapedEvent, toolNameProblem, plannedAdapter, detectPresence, isPlainObject, parseJsonSafe,
  isCagisCommand, isAnonSessionId, serverSessionId, shWord, deleteAsBash,
} from "./adapter-kit.mjs";
import { isCagisCommand as registryIsCagisCommand } from "./agent-registry.mjs";

const FULL = { ask: true, updatedInput: true };
const DENY_ONLY = { ask: false, updatedInput: false };

// ---- degradeApproval -------------------------------------------------------------------------------

test("degradeApproval: an ask-capable agent keeps ask; a deny-only agent turns ask into deny with today's suffix", () => {
  assert.deepEqual(degradeApproval({ decision: "ask", reason: "r" }, FULL), { decision: "ask", reason: "r" });
  assert.deepEqual(degradeApproval({ decision: "ask", reason: "r" }, DENY_ONLY), { decision: "deny", reason: "r" + DENY_ONLY_SUFFIX });
  assert.equal(DENY_ONLY_SUFFIX, " (blocked — this agent cannot prompt for approval)");
});

test("degradeApproval: allow and deny pass through unchanged for every capability set", () => {
  for (const caps of [FULL, DENY_ONLY]) {
    assert.deepEqual(degradeApproval({ decision: "allow", reason: "a" }, caps), { decision: "allow", reason: "a" });
    assert.deepEqual(degradeApproval({ decision: "deny", reason: "d" }, caps), { decision: "deny", reason: "d" });
  }
});

test("degradeApproval: updatedInput survives ONLY on allow for an agent that supports it", () => {
  const ui = { command: "real" };
  assert.deepEqual(degradeApproval({ decision: "allow", reason: "a", updatedInput: ui }, FULL), { decision: "allow", reason: "a", updatedInput: ui });
  assert.deepEqual(degradeApproval({ decision: "allow", reason: "a", updatedInput: ui }, DENY_ONLY), { decision: "allow", reason: "a" });
  assert.deepEqual(degradeApproval({ decision: "deny", reason: "d", updatedInput: ui }, FULL), { decision: "deny", reason: "d" });
  assert.deepEqual(degradeApproval({ decision: "ask", reason: "q", updatedInput: ui }, FULL), { decision: "ask", reason: "q" });
  assert.deepEqual(degradeApproval({ decision: "allow", reason: "a", updatedInput: "not-an-object" }, FULL), { decision: "allow", reason: "a" });
  assert.deepEqual(degradeApproval({ decision: "allow", reason: "a", updatedInput: [1] }, FULL), { decision: "allow", reason: "a" });
});

test("degradeApproval: missing caps (planned/unknown agent) is the most restrictive set — never an unsupported ask/updatedInput", () => {
  assert.equal(degradeApproval({ decision: "ask", reason: "r" }, null).decision, "deny");
  assert.equal(degradeApproval({ decision: "ask", reason: "r" }, undefined).decision, "deny");
  assert.equal(degradeApproval({ decision: "allow", reason: "r", updatedInput: { a: 1 } }, null).updatedInput, undefined);
});

test("degradeApproval: an invalid/missing decision fails CLOSED to deny", () => {
  for (const bad of [undefined, null, "", "yes", "ALLOW", 1, {}]) {
    const r = degradeApproval({ decision: bad, reason: "x" }, FULL);
    assert.equal(r.decision, "deny", `decision ${JSON.stringify(bad)}`);
    assert.match(r.reason, /invalid decision/);
  }
  assert.equal(degradeApproval(undefined, FULL).decision, "deny");
});

test("degradeApproval: an empty / whitespace reason is replaced (Codex/Devin treat an empty deny reason as a failed run)", () => {
  assert.match(degradeApproval({ decision: "deny", reason: "  " }, FULL).reason, /\S/);
  assert.match(degradeApproval({ decision: "deny" }, FULL).reason, /\S/);
  assert.match(degradeApproval({ decision: "ask", reason: "" }, DENY_ONLY).reason, /^CAGIS.*cannot prompt/);
  assert.match(degradeApproval({ decision: "allow", reason: null }, FULL).reason, /\S/);
  assert.match(degradeApproval({ decision: "ask", reason: null }, FULL).reason, /\S/);
  assert.equal(degradeApproval({ decision: "deny", reason: 42 }, FULL).reason, "42");
});

test("APPROVAL_DECISIONS is the closed vocabulary", () => {
  assert.deepEqual([...APPROVAL_DECISIONS], ["allow", "deny", "ask"]);
  assert.ok(Object.isFrozen(APPROVAL_DECISIONS));
});

// ---- renders ---------------------------------------------------------------------------------------

test("claudeStyleApproval: byte-for-byte today's PreToolUse JSON (key order, no newline, exit 0, no stderr)", () => {
  assert.deepEqual(claudeStyleApproval({ decision: "deny", reason: "nope" }), {
    stdout: '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"nope"}}',
    stderr: "", exitCode: 0,
  });
  assert.equal(
    claudeStyleApproval({ decision: "allow", reason: "ok", updatedInput: { command: "x" } }).stdout,
    '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","permissionDecisionReason":"ok","updatedInput":{"command":"x"}}}',
  );
});

test("dualFormDeny: valid for BOTH Claude-style JSON agents and exit-2 agents", () => {
  const r = dualFormDeny("CAGIS: unknown agent");
  assert.equal(r.exitCode, 2);
  assert.equal(r.stderr, "CAGIS: unknown agent\n");
  const o = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(o.hookEventName, "PreToolUse");
  assert.equal(o.permissionDecision, "deny");
  assert.equal(o.permissionDecisionReason, "CAGIS: unknown agent");
  assert.match(dualFormDeny("").stderr, /^CAGIS: .*\S/, "an empty reason is replaced, never an empty stderr");
  assert.match(dualFormDeny(undefined).stderr, /\S/);
});

// JSON-first agents read stdout before (or instead of) the exit code — Gemini CLI parses the JSON whatever the
// exit code and blocks only on a top-level decision of deny/block, so a Claude-only JSON deny was an ALLOW there.
// The top-level pair is Claude Code's own (deprecated) PreToolUse spelling of a deny ("block" → deny), and every
// exit-code agent (Claude Code, Codex, Cursor, Copilot, Devin, Droid, Junie, Auggie, Kiro, Windsurf) blocks on
// exit 2 + stderr whatever stdout says.
test("dualFormDeny: the JSON also carries a top-level decision:block + reason (read by JSON-first agents)", () => {
  const r = dualFormDeny("CAGIS: unknown agent");
  assert.equal(r.stdout, '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"CAGIS: unknown agent"},"decision":"block","reason":"CAGIS: unknown agent"}');
  const fallback = JSON.parse(dualFormDeny("  ").stdout);
  assert.equal(fallback.decision, "block");
  assert.equal(fallback.reason, fallback.hookSpecificOutput.permissionDecisionReason);
  assert.match(fallback.reason, /^CAGIS: \S/);
});

test("passThrough: the 'no objection' result, a fresh object each time", () => {
  const a = passThrough();
  assert.deepEqual(a, { stdout: "", stderr: "", exitCode: 0 });
  a.stdout = "mutated";
  assert.equal(passThrough().stdout, "");
});

// ---- stableSessionId -------------------------------------------------------------------------------

// A hook started in a directory that was since deleted: process.cwd() throws (ENOENT uv_cwd). Every parse derives
// its session key here, so a throw would make every hook of that session fail (the gate deny, the rest go silent).
test("stableSessionId: a deleted hook cwd (process.cwd throws) never throws — the agent's id still wins, else a stable anon id", () => {
  const want = { own: stableSessionId({ sessionId: "abc" }), cwd: stableSessionId({ cwd: "/w1" }), none: stableSessionId({}, "") };
  const saved = process.cwd;
  process.cwd = () => { throw Object.assign(new Error("ENOENT: uv_cwd"), { code: "ENOENT" }); };
  let got;
  try { got = { own: stableSessionId({ sessionId: "abc" }), cwd: stableSessionId({ cwd: "/w1" }), none: stableSessionId({}) }; } finally { process.cwd = saved; }
  assert.deepEqual(got, want);
  assert.match(got.none, /^anon-[0-9a-f]{24}$/);
});

test("stableSessionId: the agent's own id wins; otherwise a stable hash of transcript path / cwd; NEVER 'default'", () => {
  assert.equal(stableSessionId({ sessionId: "abc" }), "abc");
  assert.equal(stableSessionId({ sessionId: 123 }), "123");
  // The agent's own id is used VERBATIM (not trimmed): the vault/trail files are keyed on it, and every hook
  // (gate, output, session-end) must derive the same key from the same payload.
  assert.equal(stableSessionId({ sessionId: " s1 " }), " s1 ");
  assert.match(stableSessionId({ sessionId: "   " }), /^anon-/);
  const a1 = stableSessionId({ transcriptPath: "/t/one.jsonl", cwd: "/w" });
  const a2 = stableSessionId({ transcriptPath: "/t/one.jsonl", cwd: "/elsewhere" });
  const b = stableSessionId({ transcriptPath: "/t/two.jsonl" });
  assert.equal(a1, a2, "same transcript → same id (transcript wins over cwd)");
  assert.notEqual(a1, b);
  assert.match(a1, /^anon-[0-9a-f]{24}$/);
  const c1 = stableSessionId({ cwd: "/w1" });
  assert.equal(c1, stableSessionId({ cwd: "/w1" }));
  assert.notEqual(c1, stableSessionId({ cwd: "/w2" }));
  const f = stableSessionId({}, "/fallback/cwd");
  assert.equal(f, stableSessionId({ cwd: "/fallback/cwd" }), "falls back to the process cwd");
  assert.match(stableSessionId({ sessionId: "" }), /^anon-/);
  assert.match(stableSessionId(undefined), /^anon-/);
  for (const v of [a1, b, c1, f]) assert.notEqual(v, "default");
});

test("isAnonSessionId: true ONLY for the synthesized fallback (the agent sent no session id of its own)", () => {
  assert.equal(isAnonSessionId(stableSessionId({ cwd: "/w" })), true);
  assert.equal(isAnonSessionId(stableSessionId({ transcriptPath: "/t.jsonl" })), true);
  assert.equal(isAnonSessionId(stableSessionId({}, "/somewhere")), true);
  assert.equal(isAnonSessionId(stableSessionId({ sessionId: "0199f3a2-7c41" })), false);
  for (const v of ["s1", "anon-", "anon-xyz", "anon-" + "0".repeat(23), "anon-" + "A".repeat(24), " anon-" + "a".repeat(24), "anon-" + "a".repeat(25), "", null, undefined, 42, {}]) {
    assert.equal(isAnonSessionId(v), false, JSON.stringify(v));
  }
});

test("serverSessionId: the agent's own id for server POSTs; undefined for a synthesized anon id or nothing usable", () => {
  assert.equal(serverSessionId("0199f3a2-7c41"), "0199f3a2-7c41");
  assert.equal(serverSessionId(stableSessionId({ sessionId: "s1" })), "s1");
  for (const v of [stableSessionId({ cwd: "/w" }), stableSessionId({}), "", null, undefined, 42, {}]) assert.equal(serverSessionId(v), undefined, JSON.stringify(v));
});

// ---- claudeShapedEvent -----------------------------------------------------------------------------

const identity = (n, i) => ({ toolName: n ? String(n) : "unknown", toolInput: i || {} });

test("claudeShapedEvent: maps the Claude-style payload fields into a NormalizedEvent", () => {
  const raw = { session_id: "s1", cwd: "/w", tool_name: "Bash", tool_input: { command: "ls" }, transcript_path: "/t.jsonl", prompt: "hi", tool_response: "out", is_error: true };
  const ev = claudeShapedEvent("claude-code", "approval", raw, identity);
  assert.deepEqual(ev, {
    agent: "claude-code", hook: "approval", sessionId: "s1", cwd: "/w",
    toolName: "Bash", toolInput: { command: "ls" }, rawToolName: "Bash", rawToolInput: { command: "ls" },
    prompt: "hi", toolResponse: "out", toolResponseText: "out", isError: true, transcriptPath: "/t.jsonl", raw,
  });
});

test("claudeShapedEvent: toolResponse keeps the STRUCTURED result (tool_response, else tool_output) for shape-preserving rewrites", () => {
  const resp = { stdout: "x", stderr: "", interrupted: false, isImage: false };
  assert.equal(claudeShapedEvent("claude-code", "output", { tool_response: resp }, identity).toolResponse, resp);
  assert.equal(claudeShapedEvent("claude-code", "output", { tool_response: resp, tool_output: "legacy" }, identity).toolResponse, resp, "the documented field wins");
  assert.equal(claudeShapedEvent("claude-code", "output", { tool_output: "legacy" }, identity).toolResponse, "legacy");
  assert.equal(claudeShapedEvent("claude-code", "output", { tool_response: null, tool_output: "legacy" }, identity).toolResponse, "legacy");
  assert.equal(claudeShapedEvent("claude-code", "output", {}, identity).toolResponse, null);
  assert.equal(claudeShapedEvent("claude-code", "output", { tool_response: "" }, identity).toolResponse, "", "an empty result is still a result");
});

test("claudeShapedEvent: cwd falls back to the first workspace root; tool_output and object responses become text", () => {
  const ev = claudeShapedEvent("codex", "output", { workspace_roots: ["/root1", "/root2"], tool_output: "legacy" }, identity);
  assert.equal(ev.cwd, "/root1");
  assert.equal(ev.toolResponseText, "legacy");
  assert.equal(claudeShapedEvent("codex", "output", { tool_response: { stdout: "x" } }, identity).toolResponseText, '{"stdout":"x"}');
  assert.equal(claudeShapedEvent("codex", "output", {}, identity).toolResponseText, null);
});

test("claudeShapedEvent: odd input never throws and never yields a 'default' session", () => {
  for (const raw of [undefined, null, 42, "str", [], {}, { tool_name: 5, tool_input: "x", session_id: {}, cwd: 7, prompt: 3, workspace_roots: "nope" }]) {
    const ev = claudeShapedEvent("claude-code", "approval", raw, identity);
    assert.equal(ev.agent, "claude-code");
    assert.equal(typeof ev.toolName, "string");
    assert.equal(typeof ev.sessionId, "string");
    assert.ok(ev.sessionId && ev.sessionId !== "default");
    assert.ok(ev.prompt === null || typeof ev.prompt === "string");
    assert.ok(ev.cwd === null || typeof ev.cwd === "string");
  }
});

test("claudeShapedEvent: a throwing toCanonical degrades to the raw 'unknown' tool instead of crashing the hook", () => {
  const ev = claudeShapedEvent("x", "approval", { tool_name: "Bash", tool_input: { command: "ls" } }, () => { throw new Error("boom"); });
  assert.equal(ev.toolName, "Bash");
  assert.deepEqual(ev.toolInput, { command: "ls" });
  assert.match(ev.parseProblem, /could not interpret/, "the gate must not treat an uninterpreted call as understood");
});

test("claudeShapedEvent: a canonical `problem` from the adapter becomes ev.parseProblem (absent when there is none)", () => {
  const flagging = (n, i) => ({ toolName: "MultiEdit", toolInput: { file_path: "" }, problem: "no file section" });
  assert.equal(claudeShapedEvent("codex", "approval", { tool_name: "apply_patch" }, flagging).parseProblem, "no file section");
  assert.equal("parseProblem" in claudeShapedEvent("codex", "approval", { tool_name: "Bash" }, identity), false);
  const blank = (n, i) => ({ toolName: "Bash", toolInput: {}, problem: "" });
  // (a payload WITH a tool name: one without is a problem of its own — next test)
  assert.equal("parseProblem" in claudeShapedEvent("codex", "approval", { tool_name: "Bash" }, blank), false, "an empty problem is no problem");
});

// Schema drift (a renamed / camel-cased field), an empty payload: the gate must not evaluate such a call as the
// generic "unknown" tool, which no Bash/Write/MCP rule matches and a permissive org policy would auto-allow.
test("claudeShapedEvent: an approval with no readable tool name is a parseProblem (never auto-allowed); other hooks are untouched", () => {
  for (const raw of [{}, { toolname: "Bash", tool_input: { command: "rm -rf /x" } }, { tool_name: "" }, { tool_name: "   " }, { tool_name: 42 }, { tool_name: { n: "Bash" } }, { tool_name: null }, null]) {
    const ev = claudeShapedEvent("codex", "approval", raw, identity);
    assert.equal(ev.parseProblem, "the tool call has no tool name", JSON.stringify(raw));
  }
  const own = (n, i) => ({ toolName: "unknown", toolInput: {}, problem: "the adapter's own reason" });
  assert.equal(claudeShapedEvent("codex", "approval", {}, own).parseProblem, "the adapter's own reason", "an adapter's own problem wins");
  for (const hook of ["prompt", "output", "usage", "session-end", "inventory", "forensic"]) {
    assert.equal("parseProblem" in claudeShapedEvent("codex", hook, {}, identity), false, hook);
  }
  assert.equal("parseProblem" in claudeShapedEvent("codex", "approval", { tool_name: "Bash" }, identity), false);
  assert.equal(toolNameProblem("approval", "Bash"), null);
  assert.equal(toolNameProblem("approval", undefined), "the tool call has no tool name");
  assert.equal(toolNameProblem("output", undefined), null);
});

// ---- planned adapters ------------------------------------------------------------------------------

const fakeFs = (present) => ({ exists: (p) => present.includes(p), readText: () => "" });

test("plannedAdapter: complete interface, status planned, no hook capabilities, wire refuses", () => {
  const a = plannedAdapter({ id: "zed", label: "Zed", paths: [".zed"], bins: ["zed"] });
  assert.equal(a.id, "zed");
  assert.equal(a.status, "planned");
  assert.deepEqual(a.caps, { approval: null, prompt: null, output: null });
  assert.throws(() => a.wire({ home: "/h" }), /not yet supported/);
  assert.deepEqual(a.unwire({ home: "/h" }), { changed: false });
  assert.deepEqual(a.wirePlan({ command: () => "c" }), { files: [], hooks: {} });
  assert.deepEqual(a.toCanonical("Shell", { command: "ls" }), { toolName: "Shell", toolInput: { command: "ls" } });
  assert.match(a.docs.coverage, /planned/i);
  assert.ok(Object.isFrozen(a));
});

test("plannedAdapter: render never lets an approval through (deny in the dual form), other hooks pass through", () => {
  const a = plannedAdapter({ id: "zed", label: "Zed", paths: [], bins: [] });
  for (const decision of ["allow", "ask", "deny"]) {
    const r = a.render("approval", { decision, reason: "r" });
    assert.equal(r.exitCode, 2);
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "deny");
    assert.match(r.stderr, /\S/);
  }
  assert.deepEqual(a.render("prompt", { block: true, reason: "x" }), passThrough());
  assert.equal(a.parse("approval", { tool_name: "Shell" }).agent, "zed");
});

test("plannedAdapter: requires an id and a label", () => {
  assert.throws(() => plannedAdapter({ label: "x" }), /id/);
  assert.throws(() => plannedAdapter({ id: "x" }), /label/);
});

test("detectPresence / planned detect: installed from a config path under home or a binary on PATH; never governed", () => {
  const a = plannedAdapter({ id: "zed", label: "Zed", paths: [".zed", ".config/zed"], bins: ["zed"] });
  const home = "/h";
  const none = a.detect({ home, ...fakeFs([]), env: { PATH: "/usr/bin:/bin" }, platform: "darwin" });
  assert.deepEqual(none, { installed: false, governed: false, via: null, problems: [] });

  const byDir = a.detect({ home, ...fakeFs([join(home, ".config/zed")]), env: {}, platform: "linux" });
  assert.equal(byDir.installed, true);
  assert.equal(byDir.governed, false);
  assert.equal(byDir.via, "~/.config/zed");
  assert.match(byDir.problems[0], /planned/);

  const byBin = a.detect({ home, ...fakeFs(["/opt/bin/zed"]), env: { PATH: "/usr/bin:/opt/bin" }, platform: "darwin" });
  assert.equal(byBin.installed, true);
  assert.equal(byBin.via, "zed on PATH");

  const win = detectPresence({ home: "C:\\Users\\u", ...fakeFs(["C:\\tools\\zed.exe"]), env: { PATH: "C:\\Windows;C:\\tools" }, platform: "win32" }, { paths: [], bins: ["zed"] });
  assert.deepEqual(win, { installed: true, via: "zed on PATH" });
});

test("detectPresence: a throwing exists() is treated as absent (detection is best-effort, never throws)", () => {
  const r = detectPresence({ home: "/h", exists: () => { throw new Error("EACCES"); }, env: { PATH: "/bin" }, platform: "linux" }, { paths: [".x"], bins: ["x"] });
  assert.deepEqual(r, { installed: false, via: null });
});

// ---- small helpers ---------------------------------------------------------------------------------

test("isPlainObject / parseJsonSafe", () => {
  assert.equal(isPlainObject({}), true);
  for (const v of [null, [], "s", 1, undefined]) assert.equal(isPlainObject(v), false);
  assert.deepEqual(parseJsonSafe('{"a":1}', {}), { a: 1 });
  assert.deepEqual(parseJsonSafe("{nope", { d: 1 }), { d: 1 });
  assert.deepEqual(parseJsonSafe("\uFEFF{\"a\":2}", {}), { a: 2 }, "tolerates a BOM");
  assert.deepEqual(parseJsonSafe("", []), []);
  assert.deepEqual(parseJsonSafe("null", { d: 1 }), { d: 1 }, "JSON null is the default, never null");
});

test("isCagisCommand lives in adapter-kit (adapters cannot import the registry) and the registry re-exports it", () => {
  assert.equal(registryIsCagisCommand, isCagisCommand);
  assert.equal(isCagisCommand("CAGIS_SOURCE=codex node \"$HOME/.cagis/cli/cagis-bin.mjs\" hook approval"), true);
  assert.equal(isCagisCommand("'/usr/bin/node' '/c/cagis-bin.mjs' hook output --agent codex"), true);
  assert.equal(isCagisCommand("node /my/own-hook.mjs"), false);
  assert.equal(isCagisCommand(null), false);
});

// ---- file deletes (DESIGN §1: a delete is gated as the shell command it amounts to) ---------------------

test("shWord: POSIX single-quoting, only when the word needs it", () => {
  assert.equal(shWord("/repo/.env"), "/repo/.env", "a plain path stays bare, so a rule written for `rm -f -- /repo/.env` matches");
  assert.equal(shWord("/repo/my file"), "'/repo/my file'");
  assert.equal(shWord("/repo/it's"), "'/repo/it'\\''s'");
  assert.equal(shWord("$(id)"), "'$(id)'", "nothing a shell would expand is left bare");
  assert.equal(shWord("C:\\x\\y.txt"), "'C:\\x\\y.txt'");
  assert.equal(shWord(""), "''", "an empty word is still one (quoted) operand");
  assert.equal(shWord("-rf"), "-rf", "a leading dash is safe after `--`");
});

test("deleteAsBash: every path becomes an rm operand of a Bash call (so Bash rm rules and the rm risk apply)", () => {
  assert.deepEqual(deleteAsBash(["/repo/.env"]), { toolName: "Bash", toolInput: { command: "rm -f -- /repo/.env" } });
  assert.deepEqual(deleteAsBash(["/a", "/b c"]), { toolName: "Bash", toolInput: { command: "rm -f -- /a '/b c'" } });
  assert.deepEqual(deleteAsBash("/one"), { toolName: "Bash", toolInput: { command: "rm -f -- /one" } }, "a single path may be passed bare");
  assert.deepEqual(deleteAsBash([]), { toolName: "Bash", toolInput: { command: "rm -f -- ''" } }, "no path is still a well-formed command (callers flag it)");
});

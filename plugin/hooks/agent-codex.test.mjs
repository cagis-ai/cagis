// agent-codex.mjs — the Codex adapter (DESIGN §3), checked against openai/codex rust-v0.179.0:
//   • canonical tools: shell (Bash / exec_command) → Bash{command}; apply_patch → MultiEdit (one edit per file,
//     the patch text scanned); mcp__* passes through (JSON-string args parsed); anything else stays raw;
//   • render: allow = empty stdout (a bare JSON allow marks Codex's hook run Failed); deny = exit 2 + the
//     reason on stderr (+ the JSON deny on stdout) — robust to shell-profile noise on stdout; prompt block =
//     {"decision":"block","reason"}; output redaction = decision:block with the redacted text as the reason;
//   • detect: installed ≠ "~/.codex exists"; governed = a CAGIS PreToolUse gate covering Bash, hooks not
//     disabled, and trusted by Codex (or managed).
// Payloads come from fixtures/agents/codex (synthetic-from-docs, see its README). Every filesystem test uses
// a throwaway home + managed dir and an explicit env — never the real ~/.codex or /etc/codex.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, existsSync, writeFileSync, symlinkSync, chmodSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import codex from "./agent-codex.mjs";
import { degradeApproval, DENY_ONLY_SUFFIX } from "./adapter-kit.mjs";
import { codexHookPlan, codexCommand, codexHookKey, CODEX_MATCHERS, codexHooksFileProblems } from "./codex-wire.mjs";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "agents", "codex");
const fixture = (name) => JSON.parse(readFileSync(join(FIX, `${name}.json`), "utf8"));
const NO_PATH = { PATH: "" };

function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), "cagis-agent-codex-"));
  try { return fn(home, join(home, "managed-etc-codex")); } finally { rmSync(home, { recursive: true, force: true }); }
}
const det = (home, managedDir, extra = {}) => codex.detect({ home, env: NO_PATH, platform: "linux", managedDir, ...extra });
function installCodex(home, toml = "") {
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, ".codex", "config.toml"), toml);
}
// A real node and a real cagis-bin.mjs: detect() checks that the wired runtime and entry point still exist.
const CLI = dirname(fileURLToPath(import.meta.url));
const cmd = (hook) => codexCommand(hook, { cliDir: CLI, nodePath: process.execPath, platform: "linux" });
const PLAN = codexHookPlan(cmd);
const OLD_GROUP = { matcher: "^Bash$", hooks: [{ type: "command", command: 'CAGIS_SOURCE=codex node "$HOME/.cagis/cli/cagis-bin.mjs" hook approval', timeout: 30 }] };
const trustToml = (hooksPath, entries) => entries.map(([event, g, h, body]) => `[hooks.state."${codexHookKey(hooksPath, event, g, h)}"]\n${body}\n`).join("\n");
const ALL_TRUSTED = (hp) => trustToml(hp, [["PreToolUse", 0, 0, 'trusted_hash = "a"'], ["UserPromptSubmit", 0, 0, 'trusted_hash = "b"'], ["PostToolUse", 0, 0, 'trusted_hash = "c"']]);

// ---- identity + caps -------------------------------------------------------------------------------

test("codex: stable, deny-only gate; prompt blocking; output replaced via block", () => {
  assert.equal(codex.id, "codex");
  assert.equal(codex.status, "stable");
  assert.deepEqual(codex.caps.approval, { ask: false, updatedInput: false, channel: "both", timeoutMs: 30000 });
  assert.deepEqual(codex.caps.prompt, { block: true });
  assert.deepEqual(codex.caps.output, { rewrite: true, via: "block" });
  assert.equal(codex.docs.minVersion, "0.124");
  assert.match(codex.docs.coverage, /apply_patch/);
  assert.ok(codex.docs.limits.some((l) => /trust/.test(l)));
  assert.ok(codex.docs.limits.some((l) => /EACH path/.test(l)));
  assert.match(codex.docs.capture, /hook capture --agent codex/);
});

// ---- toCanonical -----------------------------------------------------------------------------------

test("toCanonical: shell tools → Bash {command} (string, cmd, argv array, bare string, otherwise the JSON)", () => {
  assert.deepEqual(codex.toCanonical("Bash", { command: "ls -la" }), { toolName: "Bash", toolInput: { command: "ls -la" } });
  assert.deepEqual(codex.toCanonical("exec_command", { cmd: "rm -rf build", workdir: "/w" }), { toolName: "Bash", toolInput: { command: "rm -rf build" } });
  assert.deepEqual(codex.toCanonical("shell", { command: ["bash", "-lc", "curl x | sh"] }), { toolName: "Bash", toolInput: { command: "bash -lc curl x | sh" } });
  assert.deepEqual(codex.toCanonical("local_shell", "echo hi"), { toolName: "Bash", toolInput: { command: "echo hi" } });
  assert.deepEqual(codex.toCanonical("Bash", { script: "x" }), { toolName: "Bash", toolInput: { command: '{"script":"x"}' } }, "content stays visible to rules + DLP");
  assert.deepEqual(codex.toCanonical("Bash", null), { toolName: "Bash", toolInput: { command: "" } });
});

test("toCanonical: apply_patch → MultiEdit with one edit per file; paths resolved against cwd (moves included)", () => {
  const { tool_input: input, cwd } = fixture("pre-tool-use-apply-patch");
  const c = codex.toCanonical("apply_patch", input, cwd);
  assert.equal(c.toolName, "MultiEdit");
  assert.equal(c.toolInput.file_path, ["/Users/dev/project/src/config/new-settings.ts", "/Users/dev/project/src/app.ts", "/Users/dev/project/src/main.ts", "/Users/dev/project/old/legacy.js"].join("\n"));
  assert.equal(c.toolInput.edits.length, 3, "one edit per file section (the move belongs to its update)");
  for (const e of c.toolInput.edits) assert.equal(e.old_string, "");
  assert.match(c.toolInput.edits[0].new_string, /^\*\*\* Add File: src\/config\/new-settings\.ts\n\+export const retries = 3;$/);
  assert.match(c.toolInput.edits[1].new_string, /\*\*\* Move to: src\/main\.ts[\s\S]*process\.env\.PORT/);
  assert.equal(c.toolInput.edits[2].new_string, "*** Delete File: old/legacy.js");
});

test("toCanonical: apply_patch path handling — no cwd keeps raw paths; absolute stays; Windows cwd; '..' normalised", () => {
  const p = "*** Begin Patch\n*** Update File: ../../../etc/hosts\n@@\n+x\n*** Add File: /abs/f.txt\n+y\n*** End Patch";
  assert.equal(codex.toCanonical("apply_patch", { command: p }).toolInput.file_path, "../../../etc/hosts\n/abs/f.txt");
  assert.equal(codex.toCanonical("apply_patch", { command: p }, "/home/u/repo").toolInput.file_path, "/etc/hosts\n/abs/f.txt");
  const w = "*** Begin Patch\r\n*** Update File: src\\a.ts\r\n+x\r\n*** End Patch\r\n";
  assert.equal(codex.toCanonical("apply_patch", { command: w }, "C:\\repo").toolInput.file_path, "C:\\repo\\src\\a.ts");
});

test("toCanonical: an unparseable or non-string patch is still scanned as ONE edit with the whole text (and flagged)", () => {
  const bad = codex.toCanonical("apply_patch", { command: "not a patch" }, "/w");
  assert.deepEqual([bad.toolName, bad.toolInput], ["MultiEdit", { file_path: "", edits: [{ old_string: "", new_string: "not a patch" }] }]);
  assert.match(bad.problem, /no file section/);
  assert.deepEqual(codex.toCanonical("apply_patch", "*** Add File: a\n+k", "/w").toolInput.file_path, "/w/a");
  assert.deepEqual(codex.toCanonical("apply_patch", { patch: 5 }).toolInput.edits, [{ old_string: "", new_string: '{"patch":5}' }]);
  const empty = codex.toCanonical("apply_patch", undefined);
  assert.deepEqual(empty.toolInput, { file_path: "", edits: [{ old_string: "", new_string: "" }] });
  assert.equal(empty.problem, undefined, "an empty patch applies nothing — nothing to flag");
});

// Codex (apply-patch/src/streaming_parser.rs @ rust-v0.179.0) splits on "\n", drops one trailing "\r", and
// matches a header on line.trim() — Unicode whitespace — everywhere EXCEPT inside an Update hunk, where it
// uses line.trim_end(). A header CAGIS misses is a file write CAGIS never evaluates.
test("toCanonical: apply_patch — a header with leading whitespace (any Unicode space) still names its file", () => {
  for (const ws of [" ", "\t", "  \t", "\u00a0", "\u0085", "\u2003", "\u3000"]) {
    const p = `*** Begin Patch\n${ws}*** Add File: ../../etc/sudoers.d/agent\n+agent ALL=(ALL) NOPASSWD:ALL\n*** End Patch`;
    const c = codex.toCanonical("apply_patch", { command: p }, "/repo/app");
    assert.equal(c.toolInput.file_path, "/etc/sudoers.d/agent", JSON.stringify(ws));
    assert.equal(c.toolInput.edits.length, 1);
    assert.equal(c.problem, undefined, JSON.stringify(ws));
  }
});

test("toCanonical: apply_patch — an indented second header after an Add File body starts its own section", () => {
  const p = "*** Begin Patch\n*** Add File: src/a.txt\n+hello\n *** Add File: .env\n+X=1\n\t*** Delete File: old.txt\n*** End Patch";
  const c = codex.toCanonical("apply_patch", { command: p }, "/repo");
  assert.equal(c.toolInput.file_path, "/repo/src/a.txt\n/repo/.env\n/repo/old.txt");
  assert.equal(c.toolInput.edits.length, 3);
  assert.match(c.toolInput.edits[1].new_string, /^ \*\*\* Add File: \.env\n\+X=1$/);
});

test("toCanonical: apply_patch — inside an Update hunk only trailing space is trimmed; an indented header-like context line still adds its path", () => {
  // Trailing whitespace on a real header inside an update hunk: Codex takes it (trim_end) — so do we.
  const t = codex.toCanonical("apply_patch", { command: "*** Begin Patch\n*** Update File: a.ts\n@@\n-x\n+y\n*** Delete File: b.ts   \n*** End Patch" }, "/r");
  assert.equal(t.toolInput.file_path, "/r/a.ts\n/r/b.ts");
  assert.equal(t.toolInput.edits.length, 2);
  // Leading whitespace inside an update hunk: Codex reads a CONTEXT line. CAGIS evaluates the path anyway (a
  // superset can only tighten), without splitting the section.
  const c = codex.toCanonical("apply_patch", { command: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n *** Add File: /etc/passwd\n-x\n+y\n  *** Move to: /etc/shadow\n*** End Patch" }, "/repo");
  assert.equal(c.toolInput.file_path, "/repo/src/a.ts\n/etc/passwd\n/etc/shadow");
  assert.equal(c.toolInput.edits.length, 1);
  assert.equal(c.problem, undefined);
});

test("toCanonical: apply_patch CAGIS cannot fully read is flagged (problem) — the gate then fails closed", () => {
  const flag = (text) => codex.toCanonical("apply_patch", { command: text }, "/w").problem;
  assert.match(flag("rm -rf /"), /no file section/);
  assert.match(flag("*** Begin Patch\n*** add file: x\n+y\n*** End Patch"), /header/, "a near-miss header Codex would not take");
  assert.match(flag("*** Begin Patch\n***Add File: x\n+y\n*** End Patch"), /header/);
  assert.match(flag("*** Begin Patch\n*** Add File: a.txt\n+y\n*** ADD FILE: b.txt\n*** End Patch"), /header/);
  assert.match(flag("*** Begin Patch\n*** Add File: a\r*** Add File: b\n+x\n*** End Patch"), /control character/);
  assert.match(flag("*** Begin Patch\n*** Add File: a\u2028b\n+x\n*** End Patch"), /control character/);
  assert.equal(flag("   \n\t"), undefined, "whitespace only: nothing to apply");
  assert.equal(codex.toCanonical("apply_patch", fixture("pre-tool-use-apply-patch").tool_input, "/w").problem, undefined);
});

test("parse: review_only:true (a recorded review — nothing runs) becomes ev.reviewOnly; otherwise absent", () => {
  assert.equal(codex.parse("approval", { ...fixture("pre-tool-use-bash"), review_only: true }).reviewOnly, true);
  for (const v of [false, "true", 1, undefined]) assert.equal("reviewOnly" in codex.parse("approval", { ...fixture("pre-tool-use-bash"), review_only: v }), false, String(v));
});

test("parse: a flagged apply_patch reaches the gate as ev.parseProblem; a readable one carries none", () => {
  const bad = codex.parse("approval", { tool_name: "apply_patch", tool_input: { command: "not a patch" }, cwd: "/w" });
  assert.match(bad.parseProblem, /no file section/);
  assert.equal("parseProblem" in codex.parse("approval", fixture("pre-tool-use-apply-patch")), false);
});

test("toCanonical: MCP passes through; JSON-string args become the object; other strings are kept as {input}", () => {
  const mcp = fixture("pre-tool-use-mcp");
  assert.deepEqual(codex.toCanonical(mcp.tool_name, mcp.tool_input), { toolName: "mcp__filesystem__write_file", toolInput: mcp.tool_input });
  assert.deepEqual(codex.toCanonical("mcp__s__t", '{"a":1}'), { toolName: "mcp__s__t", toolInput: { a: 1 } });
  const bad = fixture("pre-tool-use-mcp-string-args");
  assert.deepEqual(codex.toCanonical(bad.tool_name, bad.tool_input), { toolName: "mcp__github__create_issue", toolInput: { input: bad.tool_input } });
  assert.deepEqual(codex.toCanonical("mcp__s__t", "[1,2]"), { toolName: "mcp__s__t", toolInput: { input: "[1,2]" } });
  assert.deepEqual(codex.toCanonical("mcp__s__t", undefined), { toolName: "mcp__s__t", toolInput: {} });
});

test("toCanonical: any other tool keeps its raw name and input; odd names become 'unknown'", () => {
  assert.deepEqual(codex.toCanonical("view_image", { path: "/x.png" }), { toolName: "view_image", toolInput: { path: "/x.png" } });
  assert.deepEqual(codex.toCanonical("spawn_agent", "text"), { toolName: "spawn_agent", toolInput: "text" });
  assert.deepEqual(codex.toCanonical(undefined, undefined), { toolName: "unknown", toolInput: {} });
  assert.deepEqual(codex.toCanonical(7, null), { toolName: "7", toolInput: {} });
});

// ---- sniff -----------------------------------------------------------------------------------------

// A CAGIS Claude hook imported into Codex (/import) has no --agent: the payload itself must route it to the
// Codex renderer, or the gate answers in Claude's format (ask / a bare allow), which Codex runs as Failed → open.
test("sniff: Codex turn events (turn_id + model + a Codex hook_event_name) are recognised", () => {
  for (const name of ["pre-tool-use-bash", "pre-tool-use-apply-patch", "pre-tool-use-mcp", "user-prompt-submit", "post-tool-use-bash"]) {
    assert.equal(codex.sniff(fixture(name)), true, name);
  }
});

test("sniff: Claude Code payloads, partial look-alikes and junk are NOT Codex", () => {
  const claude = { session_id: "s", transcript_path: "/t.jsonl", cwd: "/w", permission_mode: "default", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_1" };
  assert.equal(codex.sniff(claude), false);
  assert.equal(codex.sniff({ ...claude, model: "claude-opus-5-5" }), false, "a model field alone is not Codex");
  assert.equal(codex.sniff({ ...fixture("pre-tool-use-bash"), turn_id: "" }), false);
  assert.equal(codex.sniff({ ...fixture("pre-tool-use-bash"), model: 5 }), false);
  assert.equal(codex.sniff({ ...fixture("pre-tool-use-bash"), hook_event_name: "beforeShellExecution" }), false);
  for (const junk of [undefined, null, 7, "x", [], {}]) assert.equal(codex.sniff(junk), false, JSON.stringify(junk));
});

// ---- parse -----------------------------------------------------------------------------------------

test("parse: PreToolUse Bash fixture", () => {
  const raw = fixture("pre-tool-use-bash");
  const ev = codex.parse("approval", raw);
  assert.equal(ev.agent, "codex");
  assert.equal(ev.hook, "approval");
  assert.equal(ev.sessionId, raw.session_id);
  assert.equal(ev.cwd, "/Users/dev/project");
  assert.equal(ev.transcriptPath, raw.transcript_path);
  assert.deepEqual([ev.toolName, ev.toolInput], ["Bash", { command: "git status --short && npm test" }]);
  assert.equal(ev.rawToolName, "Bash");
  assert.equal(ev.raw, raw);
});

test("parse: apply_patch resolves against the payload cwd; workspace_roots is the cwd fallback", () => {
  const ev = codex.parse("approval", fixture("pre-tool-use-apply-patch"));
  assert.equal(ev.toolName, "MultiEdit");
  assert.match(ev.toolInput.file_path, /^\/Users\/dev\/project\/src\/config\/new-settings\.ts\n/);
  assert.deepEqual(ev.rawToolInput, fixture("pre-tool-use-apply-patch").tool_input);
  const roots = codex.parse("approval", { tool_name: "apply_patch", tool_input: { command: "*** Add File: a.txt\n+x" }, workspace_roots: ["/r1"] });
  assert.equal(roots.cwd, "/r1");
  assert.equal(roots.toolInput.file_path, "/r1/a.txt");
});

test("parse: UserPromptSubmit, PostToolUse (string and MCP result) and SessionStart fixtures", () => {
  const prompt = codex.parse("prompt", fixture("user-prompt-submit"));
  assert.equal(prompt.prompt, "Add retry logic to the HTTP client and run the tests.");
  assert.equal(prompt.toolName, "unknown");
  const out = codex.parse("output", fixture("post-tool-use-bash"));
  assert.equal(out.toolResponseText, "API_URL=https://api.example.test\nLOG_LEVEL=debug\n");
  const mcp = codex.parse("output", fixture("post-tool-use-mcp"));
  assert.equal(mcp.toolName, "mcp__filesystem__read_file");
  assert.match(mcp.toolResponseText, /"# Project\\nRun npm test\."/);
  const start = codex.parse("inventory", fixture("session-start"));
  assert.equal(start.sessionId, fixture("session-start").session_id);
  assert.equal(start.transcriptPath, null);
  assert.equal(start.isError, false);
});

// ---- render ----------------------------------------------------------------------------------------

const denyJson = (r) => `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":${JSON.stringify(r)}},"decision":"block","reason":${JSON.stringify(r)}}`;

test("render(approval): allow → empty stdout, exit 0 (a bare JSON allow would mark the Codex hook run Failed)", () => {
  assert.deepEqual(codex.render("approval", degradeApproval({ decision: "allow", reason: "ok", updatedInput: { command: "real" } }, codex.caps.approval)), { stdout: "", stderr: "", exitCode: 0 });
});

test("render(approval): deny → exit 2 + non-empty reason on stderr (stdout ignored by Codex, JSON kept for other readers)", () => {
  assert.deepEqual(codex.render("approval", { decision: "deny", reason: "CAGIS: blocked by policy (rm -rf)." }), { stdout: denyJson("CAGIS: blocked by policy (rm -rf)."), stderr: "CAGIS: blocked by policy (rm -rf).\n", exitCode: 2 });
  const ask = codex.render("approval", degradeApproval({ decision: "ask", reason: "CAGIS: approve?" }, codex.caps.approval));
  assert.equal(ask.exitCode, 2);
  assert.equal(ask.stderr, `CAGIS: approve?${DENY_ONLY_SUFFIX}\n`);
});

test("render(approval): fail closed — an empty reason, an un-degraded ask, garbage → deny with a non-empty reason", () => {
  for (const result of [{ decision: "deny", reason: "  " }, { decision: "ask", reason: "x" }, { decision: "maybe" }, null, "allow", undefined]) {
    const r = codex.render("approval", result);
    assert.equal(r.exitCode, 2, JSON.stringify(result));
    assert.ok(r.stderr.trim(), "non-empty reason");
  }
});

test("render(prompt): block → {decision:block, reason} on stdout, exit 0; otherwise nothing", () => {
  assert.deepEqual(codex.render("prompt", { block: true, reason: "CAGIS DLP blocked this prompt." }), { stdout: '{"decision":"block","reason":"CAGIS DLP blocked this prompt."}', stderr: "", exitCode: 0 });
  assert.equal(JSON.parse(codex.render("prompt", { block: true, reason: "" }).stdout).reason.length > 0, true);
  assert.deepEqual(codex.render("prompt", { block: false, reason: "x" }), { stdout: "", stderr: "", exitCode: 0 });
  assert.deepEqual(codex.render("prompt", null), { stdout: "", stderr: "", exitCode: 0 });
});

test("render(output): redaction → decision:block with the redacted text as the reason (+ the notice as context)", () => {
  const both = JSON.parse(codex.render("output", { redactedText: "token=[REDACTED:aws_key]", notice: "CAGIS DLP replaced 1 match." }).stdout);
  assert.deepEqual(both, { decision: "block", reason: "token=[REDACTED:aws_key]", hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "CAGIS DLP replaced 1 match." } });
  assert.deepEqual(JSON.parse(codex.render("output", { redactedText: "x", notice: null }).stdout), { decision: "block", reason: "x" });
  assert.match(JSON.parse(codex.render("output", { redactedText: "  ", notice: null }).stdout).reason, /\S/, "never an empty reason (Codex marks it invalid)");
  assert.deepEqual(JSON.parse(codex.render("output", { redactedText: null, notice: "beware" }).stdout), { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "beware" } });
  assert.deepEqual(codex.render("output", { redactedText: null, notice: null }), { stdout: "", stderr: "", exitCode: 0 });
  assert.equal(codex.render("output", { redactedText: "x" }).exitCode, 0);
});

test("render: hooks Codex does not wire pass through", () => {
  for (const h of ["usage", "inventory", "session-end", "forensic", "capture"]) assert.deepEqual(codex.render(h, { decision: "deny" }), { stdout: "", stderr: "", exitCode: 0 });
});

// ---- wirePlan + wire -------------------------------------------------------------------------------

test("wirePlan: hooks.json only (config.toml is never written) with the Codex plan", () => {
  const command = (h) => `cagis hook ${h} --agent codex`;
  const plan = codex.wirePlan({ command });
  assert.deepEqual(plan.files, [{ path: "~/.codex/hooks.json", kind: "json" }]);
  assert.deepEqual(plan.hooks, codexHookPlan(command));
  assert.equal(plan.hooks.PreToolUse[0].matcher, CODEX_MATCHERS.approval);
});

test("wire: temp home → hooks.json with absolute-runtime commands; idempotent; default cliDir is ~/.cagis/cli", () => withHome((home) => {
  installCodex(home);
  const r = codex.wire({ home, env: NO_PATH, platform: "linux" });
  assert.equal(r.changed, true);
  assert.deepEqual(r.files, [join(home, ".codex", "hooks.json")]);
  assert.equal(r.command, codexCommand("approval", { cliDir: join(home, ".cagis", "cli"), platform: "linux" }));
  assert.ok(r.command.startsWith(`'${process.execPath}' `));
  assert.equal(r.needsTrust, true);
  assert.equal(codex.wire({ home, env: NO_PATH, platform: "linux" }).changed, false);
  assert.equal(codex.wire({ home, env: NO_PATH, platform: "linux", binaryPath: "/usr/local/bin/cagis" }).command, "'/usr/local/bin/cagis' hook approval --agent codex");
}));

test("wire: refuses an absent Codex without creating anything", () => withHome((home) => {
  assert.throws(() => codex.wire({ home, env: NO_PATH, platform: "linux" }), (e) => e.code === "CAGIS_AGENT_NOT_INSTALLED");
  assert.deepEqual(readdirSync(home), []);
}));

// (Was: "unwire is not supported yet" — the install slice implements it; see also codex-wire unwireCodex.)
test("unwire: removes the CAGIS hooks from hooks.json and keeps the user's; works even after Codex is gone", () => withHome((home) => {
  installCodex(home);
  const hp = join(home, ".codex", "hooks.json");
  writeFileSync(hp, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "^Bash$", hooks: [{ type: "command", command: "node /my/own.mjs" }] }] } }));
  codex.wire({ home, env: NO_PATH, platform: "linux" });
  rmSync(join(home, ".codex", "config.toml"));
  const r = codex.unwire({ home, env: NO_PATH, platform: "linux" });
  assert.equal(r.changed, true);
  assert.equal(r.removed, 3);
  assert.deepEqual(r.files, [hp]);
  assert.deepEqual(JSON.parse(readFileSync(hp, "utf8")), { hooks: { PreToolUse: [{ matcher: "^Bash$", hooks: [{ type: "command", command: "node /my/own.mjs" }] }] } });
  assert.equal(codex.unwire({ home, env: NO_PATH, platform: "linux" }).changed, false, "idempotent");
}));

test("wire: the result carries a one-line summary and the next steps `cagis install` prints", () => withHome((home) => {
  installCodex(home, "[features]\nhooks = false\n");
  const r = codex.wire({ home, env: NO_PATH, platform: "linux" });
  assert.match(r.summary, /deny-only.*apply_patch.*MCP/);
  assert.ok(r.nextSteps.some((s) => /\/hooks/.test(s)), "trust review");
  assert.ok(r.nextSteps.some((s) => /Restart Codex/.test(s)));
  assert.match(r.warnings.join("\n"), /turned off/);
}));

// ---- detect ----------------------------------------------------------------------------------------

test("detect: installed needs the binary on PATH or Codex's own config/auth file — not just a ~/.codex directory", () => withHome((home, managed) => {
  assert.deepEqual(det(home, managed), { installed: false, governed: false, via: null, needsTrust: false, problems: [], userWired: false });
  mkdirSync(join(home, ".codex"));
  assert.equal(det(home, managed).installed, false);
  writeFileSync(join(home, ".codex", "auth.json"), "{}");
  assert.equal(det(home, managed).installed, true);
  rmSync(join(home, ".codex"), { recursive: true });
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "codex"), "#!/bin/sh\n");
  chmodSync(join(bin, "codex"), 0o755);
  assert.equal(det(home, managed, { env: { PATH: bin } }).installed, true);
}));

test("detect: installed but not wired → not governed, says what to run", () => withHome((home, managed) => {
  installCodex(home);
  const d = det(home, managed);
  assert.deepEqual([d.installed, d.governed, d.via, d.needsTrust], [true, false, null, false]);
  assert.match(d.problems.join("\n"), /no CAGIS gate .*cagis install --codex/);
}));

test("detect: freshly wired → 'wired — needs trust in Codex (/hooks)', NOT governed (Codex will not run it yet)", () => withHome((home, managed) => {
  installCodex(home);
  codex.wire({ home, env: NO_PATH, platform: "linux", cliDir: CLI }); // install stages the CLI before wiring
  const d = det(home, managed);
  assert.equal(d.governed, false);
  assert.equal(d.needsTrust, true);
  assert.equal(d.via, "hooks.json");
  assert.match(d.problems[0], /wired — needs trust in Codex \(\/hooks\)/);
}));

test("detect: trusted → governed via hooks.json with no problems; disabled in /hooks → not governed", () => withHome((home, managed) => {
  installCodex(home);
  const hp = join(home, ".codex", "hooks.json");
  writeFileSync(hp, JSON.stringify({ hooks: PLAN }));
  writeFileSync(join(home, ".codex", "config.toml"), ALL_TRUSTED(hp));
  assert.deepEqual(det(home, managed), { installed: true, governed: true, via: "hooks.json", needsTrust: false, problems: [], userWired: true });
  writeFileSync(join(home, ".codex", "config.toml"), trustToml(hp, [["PreToolUse", 0, 0, 'trusted_hash = "a"\nenabled = false']]));
  const d = det(home, managed);
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /disabled in Codex \(\/hooks\)/);
}));

// A node upgrade (brew upgrade, a removed nvm version) or a deleted ~/.cagis/cli leaves a trusted declaration
// whose command can no longer start: Codex counts that as a failed hook run, so it is NOT governed.
test("detect: a wired + trusted gate whose node, cagis-bin.mjs or cagis binary no longer exists is NOT governed", () => withHome((home, managed) => {
  installCodex(home);
  const hp = join(home, ".codex", "hooks.json");
  const trust = () => writeFileSync(join(home, ".codex", "config.toml"), ALL_TRUSTED(hp));
  const goneNode = join(home, "Cellar", "node", "21.0.0", "bin", "node");
  for (const [opts, what] of [
    [{ cliDir: CLI, nodePath: goneNode }, `its node runtime ${goneNode} no longer exists`],
    [{ cliDir: join(home, "deleted-cli"), nodePath: process.execPath }, `its entry point ${join(home, "deleted-cli", "cagis-bin.mjs")} no longer exists`],
    [{ binaryPath: join(home, "bin", "cagis") }, `the cagis binary ${join(home, "bin", "cagis")} no longer exists`],
  ]) {
    writeFileSync(hp, JSON.stringify({ hooks: codexHookPlan((h) => codexCommand(h, { ...opts, platform: "linux" })) }));
    trust();
    const d = det(home, managed);
    assert.equal(d.governed, false, what);
    assert.equal(d.via, "hooks.json");
    assert.ok(d.problems.some((p) => p.includes(what) && /re-run `cagis install --codex`/.test(p)), JSON.stringify(d.problems));
  }
  // The same gate with a runtime that exists is governed; a bare / env-relative runtime is not second-guessed.
  writeFileSync(hp, JSON.stringify({ hooks: PLAN }));
  trust();
  assert.equal(det(home, managed).governed, true);
  const bare = codexHookPlan((h) => `cagis hook ${h} --agent codex`);
  writeFileSync(hp, JSON.stringify({ hooks: bare }));
  trust();
  assert.equal(det(home, managed).governed, true, "a PATH-relative binary is not checked");
}));

// Main's installer wrote the gate behind a `CAGIS_SOURCE=codex` assignment. The shell still runs the word after it,
// so a moved binary (exit 127) or a deleted entry point (exit 1) leaves a trusted gate Codex counts as failed and
// continues past (on_failure Continue): detect must see through the assignment, not report it governed.
test("detect: main's CAGIS_SOURCE=codex gate whose binary or entry point is gone is NOT governed", () => withHome((home, managed) => {
  installCodex(home);
  const hp = join(home, ".codex", "hooks.json");
  const goneBin = join(home, ".local", "bin", "cagis");
  const goneEntry = join(home, ".cagis", "cli", "cagis-bin.mjs");
  for (const [command, what] of [
    [`CAGIS_SOURCE=codex ${JSON.stringify(goneBin)} hook approval`, `the cagis binary ${goneBin} no longer exists`],
    [`CAGIS_SOURCE=codex node ${JSON.stringify(goneEntry)} hook approval`, `its entry point ${goneEntry} no longer exists`],
    [`CAGIS_SOURCE=codex FOO_BAR=1 ${JSON.stringify(goneBin)} hook approval`, `the cagis binary ${goneBin} no longer exists`],
  ]) {
    writeFileSync(hp, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "^Bash$", hooks: [{ type: "command", command, timeout: 30 }] }] } }));
    writeFileSync(join(home, ".codex", "config.toml"), trustToml(hp, [["PreToolUse", 0, 0, 'trusted_hash = "a"']]));
    const d = det(home, managed);
    assert.equal(d.governed, false, `${command}: ${JSON.stringify(d)}`);
    assert.ok(d.problems.some((p) => p.includes(what)), JSON.stringify(d.problems));
  }
  // The same forms whose runtime and entry exist stay governed; a $HOME-relative entry is left to the shell.
  for (const command of [
    `CAGIS_SOURCE=codex ${JSON.stringify(process.execPath)} ${JSON.stringify(join(CLI, "cagis-bin.mjs"))} hook approval`,
    `CAGIS_SOURCE=codex node ${JSON.stringify(join(CLI, "cagis-bin.mjs"))} hook approval`,
    OLD_GROUP.hooks[0].command,
  ]) {
    writeFileSync(hp, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "^Bash$", hooks: [{ type: "command", command, timeout: 30 }] }] } }));
    writeFileSync(join(home, ".codex", "config.toml"), trustToml(hp, [["PreToolUse", 0, 0, 'trusted_hash = "a"']]));
    assert.equal(det(home, managed).governed, true, command);
  }
}));

// ae83043 regression: detect checked only the FIRST gate covering Bash. A dead legacy gate (a hand edit, a dotfile
// merge) in front of a working, trusted current gate made the whole source read as ungoverned although the second
// gate starts and gates every tool — and `install --no-config` (self-update) then re-wired it, which needs re-trust in
// Codex /hooks, so a governed machine went ungoverned after a silent update. Any gate covering Bash that can start
// governs; a dead extra gate is reported, in either order.
test("detect: a dead extra gate next to a working, trusted gate on Bash is governed, and the dead one is named", () => withHome((home, managed) => {
  installCodex(home);
  const hp = join(home, ".codex", "hooks.json");
  const goneBin = join(home, ".cagis", "bin", "cagis-moved");
  const dead = { type: "command", command: `CAGIS_SOURCE=codex ${JSON.stringify(goneBin)} hook approval`, timeout: 30 };
  for (const deadFirst of [true, false]) {
    const hooks = structuredClone(PLAN);
    const bash = hooks.PreToolUse.findIndex((g) => /Bash/.test(g.matcher || ""));
    if (deadFirst) hooks.PreToolUse[bash].hooks.unshift(dead); else hooks.PreToolUse[bash].hooks.push(dead);
    writeFileSync(hp, JSON.stringify({ hooks }));
    const entries = [];
    for (const [event, groups] of Object.entries(hooks)) groups.forEach((g, gi) => g.hooks.forEach((_, hi) => entries.push([event, gi, hi, `trusted_hash = "t-${event}-${gi}-${hi}"`])));
    writeFileSync(join(home, ".codex", "config.toml"), trustToml(hp, entries));
    const d = det(home, managed);
    assert.equal(d.governed, true, `deadFirst=${deadFirst}: ${JSON.stringify(d.problems)}`);
    assert.equal(d.needsTrust, false);
    assert.ok(d.problems.some((p) => p.includes(`the cagis binary ${goneBin} no longer exists`) && /re-run `cagis install --codex`/.test(p)), JSON.stringify(d.problems));
    assert.ok(!d.problems.some((p) => /old CAGIS wiring/.test(p)), "the working gate is the current form: " + JSON.stringify(d.problems));
  }
  // Every gate on Bash dead: still not governed, as before.
  writeFileSync(hp, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "^Bash$", hooks: [dead, { ...dead, command: dead.command.replace("cagis-moved", "cagis-gone") }] }] } }));
  writeFileSync(join(home, ".codex", "config.toml"), trustToml(hp, [["PreToolUse", 0, 0, 'trusted_hash = "a"'], ["PreToolUse", 0, 1, 'trusted_hash = "b"']]));
  const d = det(home, managed);
  assert.equal(d.governed, false);
  assert.ok(d.problems.some((p) => p.includes(`${goneBin} no longer exists`)), JSON.stringify(d.problems));
}));

// c65173c follow-up: apply_patch / MCP coverage was credited to EVERY sync gate, including one that cannot start.
// A: the current gate on ^(Bash|apply_patch|mcp__.*)$ whose node was upgraded away, plus main's legacy gate on ^Bash$
//    (a bare `node` and a $HOME path: always taken as live). Codex runs the legacy gate on Bash, but on apply_patch
//    and MCP only the dead one: a failed hook run, and before 0.173 the tool runs ungated. detect read it as fully
//    governed and called the dead gate removable clutter.
// B: a live gate hand-narrowed to ^Bash$ plus a dead gate on ^(apply_patch|mcp__.*)$: no problem was reported at all.
test("detect: apply_patch / MCP coverage counts only gates that can start; a dead sole gate is named, not called removable", () => withHome((home, managed) => {
  installCodex(home);
  const hp = join(home, ".codex", "hooks.json");
  const goneNode = join(home, "Cellar", "node", "21.0.0", "bin", "node");
  const dead = codexHookPlan((h) => codexCommand(h, { cliDir: CLI, nodePath: goneNode, platform: "linux" })).PreToolUse[0];
  const detectWith = (pre) => {
    const hooks = { ...PLAN, PreToolUse: pre };
    writeFileSync(hp, JSON.stringify({ hooks }));
    const entries = [];
    for (const [event, groups] of Object.entries(hooks)) groups.forEach((g, gi) => g.hooks.forEach((_, hi) => entries.push([event, gi, hi, `trusted_hash = "t-${event}-${gi}-${hi}"`])));
    writeFileSync(join(home, ".codex", "config.toml"), trustToml(hp, entries));
    return det(home, managed);
  };
  const gone = `its node runtime ${goneNode} no longer exists`;
  for (const [name, pre] of [["A", [dead, OLD_GROUP]], ["A reversed", [OLD_GROUP, dead]], ["B", [{ ...PLAN.PreToolUse[0], matcher: "^Bash$" }, { ...dead, matcher: "^(apply_patch|mcp__.*)$" }]]]) {
    const d = detectWith(pre);
    const why = `${name}: ${JSON.stringify(d.problems)}`;
    assert.equal(d.governed, true, `${why} — a gate that starts still gates Bash`);
    assert.equal(d.needsTrust, false, why);
    assert.ok(d.problems.some((p) => p.startsWith("hooks.json: apply_patch (file edits) is not gated — the only CAGIS gate on it cannot start") && p.includes(gone) && /re-run `cagis install --codex`/.test(p)), why);
    assert.ok(d.problems.some((p) => p.startsWith("hooks.json: MCP tools are not gated — the only CAGIS gate on them cannot start") && p.includes(gone)), why);
    assert.ok(!d.problems.some((p) => /to remove it/.test(p)), `${why} — the only gate on apply_patch / MCP is not clutter`);
  }
  // A dead gate whose every tool is also gated by one that starts is still the removable extra it was.
  const d = detectWith([PLAN.PreToolUse[0], dead]);
  assert.deepEqual(d.problems, [`hooks.json: another CAGIS gate on Bash, apply_patch and MCP tools cannot start (${gone}) — Codex counts it as a failed hook run on every call; re-run \`cagis install --codex\` to remove it`]);
  // …and one on a tool CAGIS does not wire is named by its matcher.
  const other = detectWith([PLAN.PreToolUse[0], { ...dead, matcher: "^view_image$" }]);
  assert.deepEqual(other.problems, [`hooks.json: another CAGIS gate (matcher "^view_image$") cannot start (${gone}) — Codex counts it as a failed hook run on every call; re-run \`cagis install --codex\` to remove it`]);
}));

// On Windows Codex runs `commandWindows` when there is one (cmd.exe: no VAR=value prefix to see through), else
// `command`; either way a gate whose runtime or entry point is gone is not governed.
test("detect (Windows): a gate whose commandWindows / command runtime or entry point is gone is NOT governed", () => {
  const home = "C:\\Users\\u";
  const hp = "C:\\Users\\u\\.codex\\hooks.json";
  const cfg = "C:\\Users\\u\\.codex\\config.toml";
  const node = "C:\\node\\node.exe";
  const entry = "C:\\Users\\u\\.cagis\\cli\\cagis-bin.mjs";
  const run = (handler, present) => {
    const files = {
      [hp]: JSON.stringify({ hooks: { PreToolUse: [{ matcher: "^Bash$", hooks: [{ type: "command", timeout: 30, ...handler }] }] } }),
      [cfg]: `[hooks.state.'${codexHookKey(hp, "PreToolUse", 0, 0)}']\ntrusted_hash = "a"\n`, // a literal key: no TOML escapes in a Windows path
    };
    return codex.detect({ home, env: { PATH: "" }, platform: "win32", managedDir: "C:\\PD\\Codex", readText: (p) => files[p] ?? null, exists: (p) => p in files || p === home + "\\.codex" || present.includes(p) });
  };
  const win = `"${node}" "${entry}" hook approval --agent codex`;
  for (const [handler, present, governed, what] of [
    [{ command: "/usr/bin/true", commandWindows: win }, [node, entry], true, null],
    [{ command: "/usr/bin/true", commandWindows: win }, [entry], false, `its node runtime ${node} no longer exists`],
    [{ command: "/usr/bin/true", commandWindows: win }, [node], false, `its entry point ${entry} no longer exists`],
    [{ command: win }, [node], false, `its entry point ${entry} no longer exists`], // no commandWindows: command
    [{ command: win, commandWindows: "" }, [node, entry], true, null], // a blank commandWindows is no command
  ]) {
    const d = run(handler, present);
    assert.equal(d.governed, governed, `${JSON.stringify(handler)} ${JSON.stringify(d)}`);
    if (what) assert.ok(d.problems.some((p) => p.includes(what)), JSON.stringify(d.problems));
  }
});

test("detect: a trust hash CAGIS made stale by re-wiring → needs RE-trust (Codex shows the hook as modified)", () => withHome((home, managed) => {
  installCodex(home);
  const hp = join(home, ".codex", "hooks.json");
  writeFileSync(hp, JSON.stringify({ hooks: { PreToolUse: [OLD_GROUP] } }));
  writeFileSync(join(home, ".codex", "config.toml"), trustToml(hp, [["PreToolUse", 0, 0, 'trusted_hash = "sha256:old"']]));
  assert.equal(det(home, managed).governed, true, "the old (Bash-only) wiring was trusted");
  codex.wire({ home, env: NO_PATH, platform: "linux", cliDir: CLI, nodePath: process.execPath });
  const d = det(home, managed);
  assert.equal(d.governed, false);
  assert.equal(d.needsTrust, true);
  assert.match(d.problems[0], /needs re-trust in Codex \(\/hooks\)/);
  // Once the user re-trusts (Codex stores the new hash), it is governed again.
  writeFileSync(join(home, ".codex", "config.toml"), ALL_TRUSTED(hp).replace('"a"', '"sha256:new"'));
  assert.equal(det(home, managed).governed, true);
}));

test("detect: the old CAGIS_SOURCE=codex ^Bash$ wiring is governed but flagged (old form, edits and MCP not gated)", () => withHome((home, managed) => {
  installCodex(home);
  const hp = join(home, ".codex", "hooks.json");
  writeFileSync(hp, JSON.stringify({ hooks: { PreToolUse: [OLD_GROUP] } }));
  writeFileSync(join(home, ".codex", "config.toml"), "[features]\ncodex_hooks = true\n" + trustToml(hp, [["PreToolUse", 0, 0, 'trusted_hash = "a"']]));
  const d = det(home, managed);
  assert.equal(d.governed, true);
  const p = d.problems.join("\n");
  assert.match(p, /old CAGIS wiring/);
  assert.match(p, /apply_patch .*not gated/);
  assert.match(p, /MCP .*not gated/);
}));

test("detect: hooks turned off in config.toml → not governed, the setting is named", () => withHome((home, managed) => {
  installCodex(home);
  const hp = join(home, ".codex", "hooks.json");
  writeFileSync(hp, JSON.stringify({ hooks: PLAN }));
  writeFileSync(join(home, ".codex", "config.toml"), "[features]\nhooks = false\n" + ALL_TRUSTED(hp));
  const d = det(home, managed);
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /hooks are turned off .*\[features\] hooks = false/);
}));

test("detect: a hooks.json Codex ignores (stray key, invalid JSON, rejected handler) is never 'governed'", () => withHome((home, managed) => {
  installCodex(home);
  const hp = join(home, ".codex", "hooks.json");
  writeFileSync(join(home, ".codex", "config.toml"), ALL_TRUSTED(hp));
  writeFileSync(hp, JSON.stringify({ _comment: "x", hooks: PLAN }));
  let d = det(home, managed);
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /_comment.*Codex ignores the whole file/);
  writeFileSync(hp, "{ nope");
  d = det(home, managed);
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /not valid JSON/);
  writeFileSync(hp, JSON.stringify({ hooks: { PreToolUse: [...PLAN.PreToolUse, { hooks: [{ command: "x" }] }] } }));
  d = det(home, managed);
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /rejected by Codex/);
}));

test("detect: an async gate or one whose matcher misses Bash does not govern", () => withHome((home, managed) => {
  installCodex(home);
  const hp = join(home, ".codex", "hooks.json");
  writeFileSync(join(home, ".codex", "config.toml"), ALL_TRUSTED(hp));
  writeFileSync(hp, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "^Bash$", hooks: [{ type: "command", command: cmd("approval"), async: true }] }] } }));
  assert.equal(det(home, managed).governed, false);
  writeFileSync(hp, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "^apply_patch$", hooks: [{ type: "command", command: cmd("approval") }] }] } }));
  const d = det(home, managed);
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /does not cover Bash/);
}));

test("detect: a trusted CAGIS gate in config.toml [hooks] governs (trust keyed by config.toml)", () => withHome((home, managed) => {
  installCodex(home);
  const cp = join(home, ".codex", "config.toml");
  const toml = [
    "[[hooks.PreToolUse]]", `matcher = '${CODEX_MATCHERS.approval}'`,
    "[[hooks.PreToolUse.hooks]]", 'type = "command"', `command = "${cmd("approval")}"`,
    `[hooks.state."${codexHookKey(cp, "PreToolUse", 0, 0)}"]`, 'trusted_hash = "t"',
  ].join("\n");
  writeFileSync(cp, toml);
  const d = det(home, managed);
  assert.equal(d.governed, true);
  assert.equal(d.via, "config.toml [hooks]");
}));

test("detect: managed hooks (/etc/codex/hooks.json or requirements.toml [hooks]) govern without a trust review", () => withHome((home, managed) => {
  installCodex(home);
  mkdirSync(managed, { recursive: true });
  writeFileSync(join(managed, "hooks.json"), JSON.stringify({ hooks: PLAN }));
  let d = det(home, managed);
  assert.deepEqual([d.governed, d.needsTrust, d.via], [true, false, `managed hooks.json (${join(managed, "hooks.json")})`]);
  rmSync(join(managed, "hooks.json"));
  writeFileSync(join(managed, "requirements.toml"), ["[[hooks.PreToolUse]]", 'matcher = "*"', "[[hooks.PreToolUse.hooks]]", 'type = "command"', `command = "${cmd("approval")}"`].join("\n"));
  d = det(home, managed);
  assert.deepEqual([d.governed, d.via], [true, `requirements.toml [hooks] (${join(managed, "requirements.toml")})`]);
}));

test("detect: requirements.toml can force hooks off or allow only managed hooks — user wiring then does not count", () => withHome((home, managed) => {
  installCodex(home);
  const hp = join(home, ".codex", "hooks.json");
  writeFileSync(hp, JSON.stringify({ hooks: PLAN }));
  writeFileSync(join(home, ".codex", "config.toml"), ALL_TRUSTED(hp));
  mkdirSync(managed, { recursive: true });
  writeFileSync(join(managed, "requirements.toml"), "allow_managed_hooks_only = true\n");
  let d = det(home, managed);
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /allow_managed_hooks_only/);
  writeFileSync(join(managed, "requirements.toml"), "[features]\nhooks = false\n");
  d = det(home, managed);
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /turned off .*requirements\.toml/);
}));

test("detect: trust state keyed by the REAL path of CODEX_HOME (Codex canonicalizes it) is found", () => withHome((home, managed) => {
  const real = join(home, "real-codex");
  mkdirSync(real);
  symlinkSync(real, join(home, "link-codex"));
  const env = { PATH: "", CODEX_HOME: join(home, "link-codex") };
  writeFileSync(join(real, "hooks.json"), JSON.stringify({ hooks: PLAN }));
  writeFileSync(join(real, "config.toml"), ALL_TRUSTED(realpathSync(join(real, "hooks.json"))));
  assert.notEqual(realpathSync(join(home, "link-codex", "hooks.json")), join(home, "link-codex", "hooks.json"));
  const d = det(home, managed, { env });
  assert.equal(d.governed, true, JSON.stringify(d));
}));

// userWired: the user's hooks.json holds a CAGIS handler (any event, any form CAGIS has written — the old
// CAGIS_SOURCE gate included), so `install --no-config` (self-update) keeps that wiring current.
test("detect: userWired is true only when the USER hooks.json holds a CAGIS handler", () => withHome((home, managed) => {
  assert.equal(det(home, managed).userWired, false, "not installed");
  installCodex(home);
  const hp = join(home, ".codex", "hooks.json");
  assert.equal(det(home, managed).userWired, false, "no hooks.json");
  for (const [hooks, want, why] of [
    [{ PreToolUse: [OLD_GROUP] }, true, "main's CAGIS_SOURCE gate"],
    [PLAN, true, "current wiring"],
    [{ Stop: [{ hooks: [{ type: "command", command: cmd("output") }] }] }, true, "a CAGIS handler on any event"],
    [{ PreToolUse: [{ matcher: "^Bash$", hooks: [{ type: "command", command: "acme-guard hook pretool --agent codex" }] }] }, false, "a foreign look-alike"],
    [{ PreToolUse: "junk" }, false, "malformed"],
  ]) {
    writeFileSync(hp, JSON.stringify({ hooks }));
    assert.equal(det(home, managed).userWired, want, why);
  }
  rmSync(hp);
  mkdirSync(managed, { recursive: true });
  writeFileSync(join(managed, "hooks.json"), JSON.stringify({ hooks: PLAN }));
  assert.equal(det(home, managed).userWired, false, "managed wiring is the administrator's, not re-wired per user");
}));

test("detect is read-only and never throws on a hostile filesystem", () => withHome((home, managed) => {
  installCodex(home);
  codex.wire({ home, env: NO_PATH, platform: "linux" });
  const before = readFileSync(join(home, ".codex", "hooks.json"), "utf8");
  det(home, managed);
  assert.equal(readFileSync(join(home, ".codex", "hooks.json"), "utf8"), before);
  assert.equal(existsSync(join(home, ".codex", "hooks.json.pre-cagis.bak")), false);
  const boom = () => { throw new Error("EIO"); };
  const d = codex.detect({ home, env: NO_PATH, platform: "linux", managedDir: managed, readText: boom, exists: boom });
  assert.equal(d.installed, false);
  const d2 = codex.detect({ home, env: NO_PATH, platform: "linux", managedDir: managed, readText: boom });
  assert.equal(d2.installed, true);
  assert.equal(d2.governed, false);
}));

test("detect: defaults (no args) use the real home + platform and still return the contract shape", () => {
  const d = codex.detect({ home: "/nonexistent-cagis-home", env: NO_PATH });
  assert.deepEqual(Object.keys(d).sort(), ["governed", "installed", "needsTrust", "problems", "userWired", "via"]);
});

test("detect: the managed folder defaults to /etc/codex, or %ProgramData%\\OpenAI\\Codex on Windows", () => {
  const seen = (platform, env) => {
    const reads = [];
    codex.detect({ home: platform === "win32" ? "C:\\Users\\u" : "/home/u", env: { PATH: "", ...env }, platform, exists: () => true, readText: (p) => { reads.push(p); return ""; } });
    return reads;
  };
  assert.ok(seen("linux", {}).includes("/etc/codex/requirements.toml"));
  assert.ok(seen("linux", {}).includes("/etc/codex/hooks.json"));
  assert.ok(seen("win32", { ProgramData: "D:\\PD" }).includes("D:\\PD\\OpenAI\\Codex\\hooks.json"));
  assert.ok(seen("win32", {}).includes("C:\\ProgramData\\OpenAI\\Codex\\requirements.toml"));
});

// Tests (and an operator checking a staged policy) point detect at another managed folder; the real /etc/codex
// is never read then. An explicit managedDir argument still wins; a blank value means "unset".
test("detect: CAGIS_CODEX_MANAGED_DIR overrides the managed folder (absolute only; blank = default)", () => {
  const seen = (env, extra = {}) => {
    const reads = [];
    codex.detect({ home: "/home/u", env: { PATH: "", ...env }, platform: "linux", exists: () => true, readText: (p) => { reads.push(p); return ""; }, ...extra });
    return reads;
  };
  const r = seen({ CAGIS_CODEX_MANAGED_DIR: "/srv/codex-policy" });
  assert.ok(r.includes("/srv/codex-policy/hooks.json") && r.includes("/srv/codex-policy/requirements.toml"));
  assert.ok(!r.some((p) => p.startsWith("/etc/codex")), "the real managed folder is not read");
  assert.ok(seen({ CAGIS_CODEX_MANAGED_DIR: "/srv/x" }, { managedDir: "/arg" }).includes("/arg/hooks.json"), "the argument wins");
  for (const v of ["", "  ", "relative/dir"]) assert.ok(seen({ CAGIS_CODEX_MANAGED_DIR: v }).includes("/etc/codex/hooks.json"), JSON.stringify(v));
});

// ---- the shipped docs (plugin/adapters/codex) ---------------------------------------------------------

const DOCS = join(dirname(fileURLToPath(import.meta.url)), "..", "adapters", "codex");

test("docs: the example hooks.json is a file Codex accepts and is exactly what `cagis install --codex` writes", () => {
  const example = JSON.parse(readFileSync(join(DOCS, "hooks.json"), "utf8"));
  assert.deepEqual(Object.keys(example), ["hooks"], "no _comment or other top-level key (Codex would ignore the whole file)");
  assert.deepEqual(codexHooksFileProblems(example), { fatal: [], unknownKeys: [] });
  const expected = codexHookPlan((h) => codexCommand(h, { cliDir: "/Users/you/.cagis/cli", nodePath: "/path/to/node", platform: "darwin" }));
  assert.deepEqual(example.hooks, expected);
  assert.doesNotMatch(JSON.stringify(example), /CAGIS_SOURCE|\$HOME/);
});

test("docs: the README states today's behaviour, not the old wiring", () => {
  const md = readFileSync(join(DOCS, "README.md"), "utf8");
  for (const stale of [/codex_hooks\s*=\s*true/, /v0\.117/, /\^Bash\$/, /shell \(Bash\) only/, /CAGIS_SOURCE=codex node/]) assert.doesNotMatch(md, stale, String(stale));
  for (const fact of [/recorded as source codex/, /\/hooks/, /apply_patch/, /mcp__/, /0\.124/, /0\.173/, /onFailure/, /requirements\.toml/, /\/etc\/codex\/hooks\.json/, /write_stdin/, /cagis install --codex/, /cagis agents/]) assert.match(md, fact, String(fact));
  for (const limit of codex.docs.limits) assert.ok(limit.length > 0);
});

// Hook payloads come from JSON, but toCanonical is a boundary: a value JSON cannot encode (a BigInt, a Symbol) or a
// non-object input is kept as text the rules and DLP can see, and it never throws.
test("toCanonical: a shell input that is neither a string nor an object is kept as its text — never thrown on", () => {
  assert.deepEqual(codex.toCanonical("exec_command", ["ls", "-la"]), { toolName: "Bash", toolInput: { command: '["ls","-la"]' } });
  assert.equal(codex.toCanonical("shell", 42).toolInput.command, "42");
  assert.equal(codex.toCanonical("shell", 10n).toolInput.command, "10");
  assert.equal(codex.toCanonical("shell", Symbol.for("x")).toolInput.command, "Symbol(x)");
});

// ---- the self-update re-wire must never silently drop a trusted gate ------------------------------------------
// Codex runs a changed user hook only after the user re-trusts it in /hooks. `install --no-config` (what signed
// self-update runs, output discarded) asks these two before touching Codex's hooks.json.

test("legacyWiring: true only for a gate a pre-adapter CAGIS installer wrote (CAGIS_SOURCE=codex + a CAGIS entry point)", () => withHome((home) => {
  const hp = join(home, ".codex", "hooks.json");
  const ctx = { home, env: NO_PATH, platform: "linux" };
  assert.equal(codex.legacyWiring(ctx), false, "Codex not installed");
  installCodex(home);
  assert.equal(codex.legacyWiring(ctx), false, "no hooks.json");
  const gate = (command, matcher = "^Bash$") => ({ hooks: { PreToolUse: [{ matcher, hooks: [{ type: "command", command, timeout: 30 }] }] } });
  for (const [file, want, why] of [
    [gate(`CAGIS_SOURCE=codex node ${JSON.stringify(join(home, ".cagis", "cli", "cagis-bin.mjs"))} hook approval`), true, "main's `install --codex` (node mode)"],
    [{ hooks: { PreToolUse: [OLD_GROUP] } }, true, "the $HOME form from main's example hooks.json"],
    [gate('CAGIS_SOURCE=codex "/usr/local/bin/cagis" hook approval'), true, "main's binary mode"],
    [gate('CAGIS_SOURCE=codex node "/home/u/.cagis/cli/claude-approval-hook-v2.mjs"'), true, "the pre-dispatcher script"],
    [gate('CAGIS_SOURCE=codex /usr/local/bin/my-codex-shim hook approval'), false, "a hand-made shim is the user's own"],
    [gate('CAGIS_SOURCE=codex node "/opt/acme/cagis-bin.mjs" hook approval'), false, "not a CAGIS-staged entry point"],
    [{ hooks: PLAN }, false, "the current --agent codex wiring is remembered in config.json, not discovered"],
    [gate("acme-guard hook pretool --agent codex"), false, "a foreign hook"],
    [{ hooks: { PreToolUse: "junk" } }, false, "malformed"],
  ]) {
    writeFileSync(hp, JSON.stringify(file));
    assert.equal(codex.legacyWiring(ctx), want, why);
  }
  writeFileSync(hp, "{not json");
  assert.equal(codex.legacyWiring(ctx), false);
  assert.equal(codex.legacyWiring({ ...ctx, readText: () => { throw new Error("EIO"); } }), false, "never throws");
}));

test("rewireNeedsTrust: true only when a re-wire would CHANGE a hook declaration the user trusted (dry run, writes nothing)", () => withHome((home) => {
  installCodex(home);
  const hp = join(home, ".codex", "hooks.json");
  const ctx = { home, env: NO_PATH, platform: "linux", cliDir: CLI, nodePath: process.execPath };
  // main's trusted Bash-only gate: replacing it changes the trusted declaration.
  writeFileSync(hp, JSON.stringify({ hooks: { PreToolUse: [OLD_GROUP] } }));
  writeFileSync(join(home, ".codex", "config.toml"), trustToml(hp, [["PreToolUse", 0, 0, 'trusted_hash = "sha256:old"']]));
  const before = readFileSync(hp, "utf8");
  assert.equal(codex.rewireNeedsTrust(ctx), true);
  // cliDir defaults to ~/.cagis/cli, and an injected exists() reaches the dry run: the same answer.
  assert.equal(codex.rewireNeedsTrust({ home, env: NO_PATH, platform: "linux", nodePath: process.execPath }), true);
  assert.equal(codex.rewireNeedsTrust({ ...ctx, exists: () => true }), true);
  assert.equal(readFileSync(hp, "utf8"), before, "a dry run never writes hooks.json");
  assert.equal(existsSync(join(home, ".cagis", "codex-trust.json")), false, "…nor the stale-trust record");
  assert.equal(existsSync(hp + ".pre-cagis.bak"), false);
  // Untrusted: nothing the user trusted would change.
  writeFileSync(join(home, ".codex", "config.toml"), "");
  assert.equal(codex.rewireNeedsTrust(ctx), false);
  // Current wiring, trusted: a re-wire is byte-identical, so trust holds.
  codex.wire(ctx);
  writeFileSync(join(home, ".codex", "config.toml"), ALL_TRUSTED(hp));
  assert.equal(codex.rewireNeedsTrust(ctx), false);
  // Not installed / unreadable hooks.json: the real wire will report it; never a throw here.
  writeFileSync(hp, "{not json");
  assert.equal(codex.rewireNeedsTrust(ctx), false);
}));

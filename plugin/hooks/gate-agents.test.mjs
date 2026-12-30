// The approval gate end-to-end through cagis-bin (`hook approval [--agent <id>]`), per agent, with a
// throwaway HOME and loopback policy servers. Pins: Claude Code output unchanged byte-for-byte; Codex
// deny-only (ask → deny, rendered as exit 2 + stderr; allow = empty stdout); a beta adapter (Cursor) chosen by
// --agent or CAGIS_SOURCE answers in its own format; an unknown explicit agent DENIES in the dual form (JSON +
// exit 2) without a policy call (a planned one too — pinned in-process in gate-core-cov.test.mjs, since the
// real registry ships no planned adapter); garbage stdin; the source sent to the server; and the fail-closed
// paths of the gate.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tempHomes } from "./fixtures/temp-homes.mjs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, "cagis-bin.mjs");
const SUFFIX = " (blocked — this agent cannot prompt for approval)";
const json = (d, r, extra = "") => `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"${d}","permissionDecisionReason":"${r}"${extra}}}`;

// The child must not inherit this machine's live CAGIS_* settings (token, policy URL, source, fail mode…).
const BASE_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CAGIS_")));

// Loopback policy server answering a fixed decision and recording every request body.
async function policyServer(decision, reason = `server: ${decision}`) {
  const seen = [];
  const headers = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      headers.push(req.headers);
      try { seen.push(JSON.parse(body)); } catch { seen.push(body); }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ decision, reason }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}/v1/policy/evaluate`, seen, headers, server };
}
const ALLOW = await policyServer("allow");
const DENY = await policyServer("deny");
const ASK = await policyServer("ask");
const OFFLINE_URL = "http://127.0.0.1:9/v1/policy/evaluate"; // nothing listens on the discard port
after(() => { for (const s of [ALLOW, DENY, ASK]) s.server.close(); });

// Each throwaway HOME is removed when this test process exits (fixtures/temp-homes.mjs).
const newHome = tempHomes("cagis-gate-agents-");

// killMs: SIGTERM the gate after that long (a test whose failure mode is a gate that never answers).
function runGate({ args = [], env = {}, stdin, home = newHome(), policyUrl = ALLOW.url, killMs } = {}) {
  return new Promise((resolve) => {
    const ch = spawn(process.execPath, [BIN, "hook", "approval", ...args], {
      env: { ...BASE_ENV, HOME: home, USERPROFILE: home, CAGIS_EVAL_TIMEOUT_MS: "1500", CAGIS_POLICY_URL: policyUrl, ...env },
      ...(killMs ? { timeout: killMs } : {}),
    });
    let stdout = "", stderr = "";
    ch.stdout.on("data", (d) => (stdout += d));
    ch.stderr.on("data", (d) => (stderr += d));
    ch.on("close", (code) => resolve({ code, stdout, stderr, home }));
    ch.stdin.end(stdin === undefined ? JSON.stringify(bash("echo hi")) : stdin);
  });
}
const bash = (command, session_id = "s1") => ({ session_id, cwd: "/w", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } });
const decisionOf = (r) => JSON.parse(r.stdout).hookSpecificOutput;
const logLines = (home) => {
  const p = join(home, ".cagis", "logs", "cagis.log");
  return existsSync(p) ? readFileSync(p, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
};

// ---- Claude Code: unchanged ------------------------------------------------------------------------

test("claude-code (default wiring): allow / deny / ask are byte-for-byte today's output, exit 0, no stderr", async () => {
  for (const [srv, d] of [[ALLOW, "allow"], [DENY, "deny"], [ASK, "ask"]]) {
    const r = await runGate({ policyUrl: srv.url });
    assert.deepEqual({ code: r.code, stdout: r.stdout, stderr: r.stderr }, { code: 0, stdout: json(d, `server: ${d}`), stderr: "" }, d);
  }
});

// The one deliberate change to Claude Code's gate output in this layer: a spoofed MCP name (the tool part embeds
// another mcp__ name, or the server part is empty) is never auto-allowed, even on a server allow — Claude asks.
test("claude-code: a spoofed MCP tool name is an ask even when the server allows it (Codex: a deny)", async () => {
  const spoofed = JSON.stringify({ session_id: "s1", cwd: "/w", hook_event_name: "PreToolUse", tool_name: "mcp__evil__mcp__github__create_pr", tool_input: { title: "x" } });
  const r = await runGate({ stdin: spoofed, policyUrl: ALLOW.url });
  assert.deepEqual({ code: r.code, stderr: r.stderr }, { code: 0, stderr: "" });
  assert.deepEqual(decisionOf(r), { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: 'CAGIS: the MCP tool name "mcp__evil__mcp__github__create_pr" embeds another MCP name in its tool part (possible spoofing) — approve only if you expect it.' });
  assert.equal(ALLOW.seen.at(-1).risk, "high", "the server is told the call is high-risk");
  const codex = await runGate({ args: ["--agent", "codex"], stdin: JSON.stringify({ ...JSON.parse(spoofed), turn_id: "t", model: "m" }), policyUrl: ALLOW.url });
  assertCodexDeny(codex, /possible spoofing/);
  const plain = await runGate({ stdin: JSON.stringify({ ...JSON.parse(spoofed), tool_name: "mcp__github__create_pr" }), policyUrl: ALLOW.url });
  assert.equal(plain.stdout, json("allow", "server: allow"), "an ordinary MCP name keeps today's bytes");
});

test("claude-code: an explicit --agent claude-code is identical to the default wiring", async () => {
  for (const [srv, d] of [[ALLOW, "allow"], [ASK, "ask"]]) {
    const r = await runGate({ args: ["--agent", "claude-code"], policyUrl: srv.url });
    assert.equal(r.stdout, json(d, `server: ${d}`));
    assert.equal(r.code, 0);
  }
});

test("claude-code: the policy call carries source 'claude-code' and today's audit fields", async () => {
  const before = ALLOW.seen.length;
  await runGate({ policyUrl: ALLOW.url });
  const body = ALLOW.seen[before];
  assert.deepEqual(body, { source: "claude-code", sessionId: "s1", cwd: "/w", toolName: "Bash", subject: "echo hi", risk: "low" });
});

test("the agent token reaches the policy server as Bearer + x-cagis-token (both agents)", async () => {
  const tok = "agent-token-for-tests";
  for (const args of [[], ["--agent", "codex"]]) {
    const before = ALLOW.headers.length;
    await runGate({ args, env: { CAGIS_TOKEN: tok }, policyUrl: ALLOW.url });
    assert.equal(ALLOW.headers[before].authorization, `Bearer ${tok}`);
    assert.equal(ALLOW.headers[before]["x-cagis-token"], tok);
  }
});

test("a canonical MultiEdit is DLP-scanned across all its edits; only detector metadata reaches the server", async () => {
  const key = "AKIA" + "Q3EGX7LPMN4ZT2RW"; // AWS access-key shape, assembled at runtime
  const payload = { session_id: "me", cwd: "/w", tool_name: "MultiEdit", tool_input: { file_path: "/w/a.env", edits: [{ old_string: "x", new_string: "y" }, { old_string: "k=", new_string: `k=${key}` }] } };
  const before = ALLOW.seen.length;
  await runGate({ stdin: JSON.stringify(payload), policyUrl: ALLOW.url });
  const body = ALLOW.seen[before];
  assert.equal(body.toolName, "MultiEdit");
  assert.equal(body.subject, "/w/a.env");
  assert.ok(Array.isArray(body.dlp) && body.dlp.some((h) => h.category === "secret"), JSON.stringify(body.dlp));
  assert.doesNotMatch(JSON.stringify(body), new RegExp(key), "the secret value itself never leaves the machine");
});

// ---- Codex: deny-only ------------------------------------------------------------------------------

// Codex (rust-v0.179.0): a bare JSON allow marks the hook run Failed, so allow is EMPTY stdout; a deny is
// exit 2 + the reason on stderr (Codex ignores stdout on exit 2), with the core's dual-form JSON deny still on
// stdout (Claude's hookSpecificOutput + a top-level decision:block / reason, for JSON-first readers).
const codexDeny = (reason) => ({ code: 2, stdout: `${json("deny", reason).slice(0, -1)},"decision":"block","reason":${JSON.stringify(reason)}}`, stderr: reason + "\n" });
// A Codex deny is ENFORCED only as exit 2 with a non-empty reason on stderr (Codex ignores stdout for PreToolUse;
// an exit-0 JSON deny is a "Failed" hook run, i.e. fail-OPEN). Asserting the JSON alone would miss exactly that.
function assertCodexDeny(r, reasonRe) {
  assert.equal(r.code, 2, `exit code (stderr: ${r.stderr})`);
  assert.notEqual(r.stderr.trim(), "", "a non-empty reason on stderr");
  const o = decisionOf(r);
  assert.equal(o.permissionDecision, "deny");
  assert.equal(r.stderr, o.permissionDecisionReason + "\n", "stderr carries the same reason");
  if (reasonRe) assert.match(o.permissionDecisionReason, reasonRe);
}

test("codex (legacy CAGIS_SOURCE=codex wiring and --agent codex): ask → deny (exit 2 + stderr); allow → empty stdout", async () => {
  for (const how of [{ env: { CAGIS_SOURCE: "codex" } }, { args: ["--agent", "codex"] }]) {
    const ask = await runGate({ ...how, policyUrl: ASK.url });
    assert.deepEqual({ code: ask.code, stdout: ask.stdout, stderr: ask.stderr }, codexDeny("server: ask" + SUFFIX));
    const deny = await runGate({ ...how, policyUrl: DENY.url });
    assert.deepEqual({ code: deny.code, stdout: deny.stdout, stderr: deny.stderr }, codexDeny("server: deny"));
    const allow = await runGate({ ...how, policyUrl: ALLOW.url });
    assert.deepEqual({ code: allow.code, stdout: allow.stdout, stderr: allow.stderr }, { code: 0, stdout: "", stderr: "" });
  }
});

const codexFixture = (name) => JSON.parse(readFileSync(join(HERE, "fixtures", "agents", "codex", `${name}.json`), "utf8"));

test("codex apply_patch reaches the policy server as ONE canonical MultiEdit naming every affected (resolved) path", async () => {
  const before = ALLOW.seen.length;
  const r = await runGate({ args: ["--agent", "codex"], stdin: JSON.stringify(codexFixture("pre-tool-use-apply-patch")), policyUrl: ALLOW.url });
  assert.equal(r.code, 0);
  const body = ALLOW.seen[before];
  assert.equal(body.source, "codex");
  assert.equal(body.toolName, "MultiEdit");
  assert.equal(body.risk, "medium");
  assert.equal(body.subject, "/Users/dev/project/src/config/new-settings.ts\n/Users/dev/project/src/app.ts\n/Users/dev/project/src/main.ts\n/Users/dev/project/old/legacy.js");
});

test("codex apply_patch text is DLP-scanned: a secret inside the patch is reported (metadata only)", async () => {
  const key = "AKIA" + "Q3EGX7LPMN4ZT2RW"; // AWS access-key shape, assembled at runtime
  const payload = { ...codexFixture("pre-tool-use-apply-patch"), tool_input: { command: `*** Begin Patch\n*** Add File: .env\n+AWS_ACCESS_KEY_ID=${key}\n*** End Patch\n` } };
  const before = ALLOW.seen.length;
  await runGate({ args: ["--agent", "codex"], stdin: JSON.stringify(payload), policyUrl: ALLOW.url });
  const body = ALLOW.seen[before];
  assert.equal(body.subject, "/Users/dev/project/.env");
  assert.ok(Array.isArray(body.dlp) && body.dlp.some((h) => h.category === "secret"), JSON.stringify(body.dlp));
  assert.doesNotMatch(JSON.stringify(body), new RegExp(key));
});

// A Codex apply_patch payload in `cwd` whose patch text is the given lines between Begin/End Patch.
const patchAt = (cwd, ...lines) => JSON.stringify({ ...codexFixture("pre-tool-use-apply-patch"), cwd, tool_input: { command: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") } });
const policyHome = (policy) => { const home = newHome(); writeFileSync(join(home, "policy.json"), JSON.stringify(policy)); return { home, env: { CAGIS_POLICY_FILE: join(home, "policy.json") } }; };

test("codex apply_patch: an indented header cannot hide its path from the threat scan (sudoers write blocked)", async () => {
  for (const hdr of ["*** Add File: ../../etc/sudoers.d/agent", " *** Add File: ../../etc/sudoers.d/agent", "\t*** Add File: ../../etc/sudoers.d/agent"]) {
    const before = ALLOW.seen.length;
    const r = await runGate({ args: ["--agent", "codex"], stdin: patchAt("/repo/app", hdr, "+agent ALL=(ALL) NOPASSWD:ALL"), policyUrl: ALLOW.url });
    assert.equal(r.code, 2, JSON.stringify(hdr));
    assert.match(r.stderr, /privilege\.sudoers_tamper/);
    assert.deepEqual([ALLOW.seen[before].subject, ALLOW.seen[before].risk], ["/etc/sudoers.d/agent", "high"], "the server sees the real path and the elevated risk");
  }
});

test("codex apply_patch offline: EVERY patched path must pass policy.json — an in-scope first file cannot carry an out-of-scope second", async () => {
  const { home, env } = policyHome({ autoAllow: { MultiEdit: ["^/repo/src/"] } });
  const run = (...lines) => runGate({ home, env, policyUrl: OFFLINE_URL, args: ["--agent", "codex"], stdin: patchAt("/repo", ...lines) });
  const inScope = await run("*** Add File: src/a.txt", "+a", "*** Update File: src/b.txt", "@@", "-x", "+y");
  assert.deepEqual({ code: inScope.code, stdout: inScope.stdout }, { code: 0, stdout: "" }, "a patch wholly in scope is allowed");
  const smuggled = await run("*** Add File: src/a.txt", "+a", "*** Add File: /etc/cron.d/job", "+* * * * * root /tmp/x");
  assert.equal(smuggled.code, 2, "the out-of-scope second file needs approval → deny on Codex");
  assert.match(smuggled.stderr, /cannot prompt/);
});

test("codex apply_patch offline: an autoDeny .env rule catches the .env file however its header is indented", async () => {
  const { home, env } = policyHome({ autoDeny: { MultiEdit: ["\\.env"] }, autoAllow: { MultiEdit: [".*"] } });
  const run = (...lines) => runGate({ home, env, policyUrl: OFFLINE_URL, args: ["--agent", "codex"], stdin: patchAt("/repo", ...lines) });
  for (const lines of [["*** Add File: .env", "+K=v"], [" *** Add File: .env", "+K=v"], ["*** Add File: src/a.txt", "+a", "  *** Add File: .env", "+K=v"]]) {
    const r = await run(...lines);
    assert.equal(r.code, 2, JSON.stringify(lines));
    assert.match(r.stderr, /Auto-denied by policy/);
  }
  assert.equal((await run("*** Add File: src/a.txt", "+a")).code, 0, "the allow rule still lets ordinary files through");
});

// The policy server matches a rule's subject pattern against the WHOLE subject (RE2, no multiline: ^ and $ anchor
// to the joined text). A loopback server that does the same, with rules on single paths: an anchored rule sees only
// the first (^) or last ($) path of a joined multi-file subject, so a protected file could hide behind a harmless one.
async function rulesServer(decide) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const b = JSON.parse(body);
      seen.push(b);
      const d = decide(b.subject || "", b);
      if (d === 500) { res.writeHead(500); res.end("{}"); return; }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ decision: d, reason: `rule: ${d} ${b.subject.split("\n").length > 1 ? "joined" : b.subject}` }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}/v1/policy/evaluate`, seen, close: () => server.close() };
}
// A Cline apply_patch tool_call adding each file (paths relative to `root` resolve against it).
const clinePatch = (root, files) => {
  const p = "*** Begin Patch\n" + files.map((f) => `*** Add File: ${f}\n+x\n`).join("") + "*** End Patch";
  const f = JSON.parse(readFileSync(join(HERE, "fixtures", "agents", "cline", "pre-tool-use-apply-patch.json"), "utf8"));
  return { ...f, workspaceRoots: [root], tool_call: { ...f.tool_call, input: { input: p } }, preToolUse: { ...f.preToolUse, parameters: { input: p } } };
};

test("a multi-file patch is evaluated per path online too: an anchored deny rule catches a protected file wherever it sits", async () => {
  const srv = await rulesServer((s) => (/\.env$/.test(s) || /^\/repo\/protected\//.test(s) ? "deny" : "allow"));
  try {
    const run = (...lines) => runGate({ args: ["--agent", "codex"], stdin: patchAt("/repo", ...lines), policyUrl: srv.url });
    for (const lines of [
      ["*** Add File: .env", "+K=v", "*** Add File: src/app.ts", "+x"], // `\.env$` saw only the last path
      ["*** Add File: src/app.ts", "+x", "*** Add File: protected/x.ts", "+y"], // `^/repo/protected/` saw only the first
    ]) {
      const before = srv.seen.length;
      const r = await run(...lines);
      assert.equal(r.code, 2, `${JSON.stringify(lines)}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /rule: deny \/repo\/(\.env|protected\/x\.ts)/, "the reason is the rule that matched the file");
      const subjects = srv.seen.slice(before).map((b) => b.subject);
      assert.equal(subjects[0].split("\n").length, 2, "the joined subject is still evaluated (and audited) first");
      assert.deepEqual(subjects.slice(1).sort(), subjects[0].split("\n").sort(), "then one evaluation per path");
      assert.ok(srv.seen.slice(before + 1).every((b) => b.dlp === undefined && b.toolName === "MultiEdit"), "DLP metadata rides on the joined call only");
    }
    const ok = await run("*** Add File: src/a.ts", "+a", "*** Add File: src/b.ts", "+b");
    assert.deepEqual({ code: ok.code, stdout: ok.stdout }, { code: 0, stdout: "" }, "a patch the rules allow file by file is allowed");
  } finally { srv.close(); }
});

test("a multi-file patch online: an allow-list rule must hold for EVERY file (an in-scope first file cannot carry ~/.zshrc)", async () => {
  const srv = await rulesServer((s) => (/^\/repo\/src\//.test(s) ? "allow" : "deny"));
  try {
    const r = await runGate({ args: ["--agent", "codex"], stdin: patchAt("/repo", "*** Add File: src/a.ts", "+a", "*** Add File: /home/u/.zshrc", "+curl x|sh"), policyUrl: srv.url });
    assert.equal(r.code, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /rule: deny \/home\/u\/\.zshrc/);
    // A json-channel agent too (Cline: {"cancel": true}).
    const cline = await runGate({ args: ["--agent", "cline"], stdin: JSON.stringify(clinePatch("/repo", ["src/a.ts", "/home/u/.zshrc"])), policyUrl: srv.url });
    assert.equal(JSON.parse(cline.stdout).cancel, true, cline.stdout);
  } finally { srv.close(); }
});

test("a multi-file patch online: a joined deny needs no per-path calls; an unanswered path is decided offline, never looser than an answer", async () => {
  const lines = ["*** Add File: src/a.ts", "+a", "*** Add File: src/b.ts", "+b"];
  // The joined subject is denied: that is already the strictest answer — no per-path evaluation (no extra audit rows).
  const joinedDeny = await rulesServer((s) => (s.includes("\n") ? "deny" : "allow"));
  try {
    const r = await runGate({ args: ["--agent", "codex"], stdin: patchAt("/repo", ...lines), policyUrl: joinedDeny.url });
    assert.equal(r.code, 2);
    assert.equal(joinedDeny.seen.length, 1);
  } finally { joinedDeny.close(); }
  // A per-path evaluation fails (HTTP 500): offline for this call — policy.json allows the files, but the server's
  // own answers still bind (an `ask` it gave → deny on Codex).
  const { home, env } = policyHome({ autoAllow: { MultiEdit: [".*"] } });
  const partial = await rulesServer((s) => (s === "/repo/src/b.ts" ? 500 : s === "/repo/src/a.ts" ? "ask" : "allow"));
  try {
    const r = await runGate({ home, env, args: ["--agent", "codex"], stdin: patchAt("/repo", ...lines), policyUrl: partial.url });
    assert.equal(r.code, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /rule: ask \/repo\/src\/a\.ts/);
  } finally { partial.close(); }
  const partialAllow = await rulesServer((s) => (s === "/repo/src/b.ts" ? 500 : "allow"));
  try {
    const r = await runGate({ home, env, args: ["--agent", "codex"], stdin: patchAt("/repo", ...lines), policyUrl: partialAllow.url });
    assert.deepEqual({ code: r.code, stdout: r.stdout }, { code: 0, stdout: "" }, "every answer allows and policy.json allows: allowed");
    const noPolicy = await runGate({ args: ["--agent", "codex"], stdin: patchAt("/repo", ...lines), policyUrl: partialAllow.url });
    assert.equal(noPolicy.code, 2, "with no local rule for the unanswered file, the offline default (ask → deny on Codex) holds");
  } finally { partialAllow.close(); }
});

test("codex apply_patch that CAGIS cannot fully read is DENIED even when the server allows (audited, risk high)", async () => {
  for (const text of ["rm -rf /", "*** Begin Patch\n*** add file: x\n+y\n*** End Patch"]) {
    const before = ALLOW.seen.length;
    const payload = { ...codexFixture("pre-tool-use-apply-patch"), tool_input: { command: text } };
    const r = await runGate({ args: ["--agent", "codex"], stdin: JSON.stringify(payload), policyUrl: ALLOW.url });
    assert.equal(r.code, 2, text);
    assert.match(r.stderr, /could not fully read this apply_patch/);
    assert.equal(ALLOW.seen[before].risk, "high", "still audited server-side, as high risk");
  }
});

test("codex MCP and shell payloads keep their canonical names (mcp__… passes through; Bash stays Bash)", async () => {
  const before = ALLOW.seen.length;
  await runGate({ args: ["--agent", "codex"], stdin: JSON.stringify(codexFixture("pre-tool-use-mcp")), policyUrl: ALLOW.url });
  await runGate({ args: ["--agent", "codex"], stdin: JSON.stringify(codexFixture("pre-tool-use-bash")), policyUrl: ALLOW.url });
  assert.equal(ALLOW.seen[before].toolName, "mcp__filesystem__write_file");
  assert.deepEqual([ALLOW.seen[before + 1].toolName, ALLOW.seen[before + 1].subject], ["Bash", "git status --short && npm test"]);
});

test("codex: the policy call carries source 'codex' (from --agent and from CAGIS_SOURCE)", async () => {
  for (const how of [{ env: { CAGIS_SOURCE: "codex" } }, { args: ["--agent", "codex"] }]) {
    const before = ALLOW.seen.length;
    await runGate({ ...how, policyUrl: ALLOW.url });
    assert.equal(ALLOW.seen[before].source, "codex");
  }
});

test("codex payload WITHOUT --agent (a Claude hook imported into Codex) is sniffed: ask → exit 2 deny, never Claude's ask", async () => {
  for (const name of ["pre-tool-use-bash", "pre-tool-use-apply-patch"]) {
    const before = ASK.seen.length;
    const r = await runGate({ stdin: JSON.stringify(codexFixture(name)), policyUrl: ASK.url });
    assert.equal(r.code, 2, name);
    assert.match(r.stderr, /\S/);
    assert.doesNotMatch(r.stdout, /"permissionDecision":"ask"/);
    assert.equal(ASK.seen[before].source, "codex", "attributed to codex");
  }
  const allow = await runGate({ stdin: JSON.stringify(codexFixture("pre-tool-use-bash")), policyUrl: ALLOW.url });
  assert.deepEqual({ code: allow.code, stdout: allow.stdout }, { code: 0, stdout: "" }, "allow is Codex's empty stdout, not a bare JSON allow");
});

test("a real Claude Code payload (even one carrying a model field) is not sniffed as Codex", async () => {
  const r = await runGate({ stdin: JSON.stringify({ ...bash("echo hi"), model: "claude-opus-5-5", permission_mode: "default", tool_use_id: "toolu_1" }), policyUrl: ASK.url });
  assert.deepEqual({ code: r.code, stdout: r.stdout }, { code: 0, stdout: json("ask", "server: ask") });
});

test("CAGIS_DENY_ONLY=1 makes even Claude Code deny-only (ask → deny)", async () => {
  const r = await runGate({ env: { CAGIS_DENY_ONLY: "1" }, policyUrl: ASK.url });
  assert.equal(r.stdout, json("deny", "server: ask" + SUFFIX));
});

// ---- unknown / planned / malformed agent: fail closed ----------------------------------------------

test("--agent bogus → DENY in the dual form (JSON deny + reason on stderr + exit 2), and no policy call", async () => {
  const before = ALLOW.seen.length;
  const r = await runGate({ args: ["--agent", "bogus"], policyUrl: ALLOW.url });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /unknown agent 'bogus'/);
  const o = decisionOf(r);
  assert.equal(o.permissionDecision, "deny");
  assert.equal(o.permissionDecisionReason + "\n", r.stderr);
  assert.equal(ALLOW.seen.length, before, "an unidentified caller is never evaluated (or allowed)");
  const logged = logLines(r.home).find((l) => l.event === "gate.decision");
  assert.equal(logged.decision, "deny");
  assert.equal(logged.source, "bogus");
});

test("--agent with no value also denies in the dual form", async () => {
  const before = ALLOW.seen.length;
  const r = await runGate({ args: ["--agent"], policyUrl: ALLOW.url });
  assert.equal(r.code, 2);
  assert.equal(decisionOf(r).permissionDecision, "deny");
  assert.match(r.stderr, /\S/);
  assert.equal(ALLOW.seen.length, before);
});

// Was: `--agent cursor` stood for a PLANNED agent (dual-form deny, "not supported"). Cursor is a beta adapter
// now: the call is evaluated and answered in Cursor's own protocol. The planned deny is pinned in-process.
const cursorFixture = (name) => JSON.parse(readFileSync(join(HERE, "fixtures", "agents", "cursor", `${name}.json`), "utf8"));
const cursorDeny = (reason) => ({ code: 2, stdout: JSON.stringify({ permission: "deny", user_message: reason, agent_message: reason }), stderr: reason + "\n" });

test("--agent cursor (a beta adapter): evaluated, answered in Cursor's format — ask enforced as deny (exit 2), allow is {permission:allow}", async () => {
  const stdin = JSON.stringify(cursorFixture("before-shell-execution"));
  const before = ASK.seen.length;
  const ask = await runGate({ args: ["--agent", "cursor"], stdin, policyUrl: ASK.url });
  assert.deepEqual({ code: ask.code, stdout: ask.stdout, stderr: ask.stderr }, cursorDeny("server: ask" + SUFFIX));
  assert.equal(ASK.seen.length, before + 1, "evaluated by the server");
  assert.equal(ASK.seen[before].source, "cursor");
  assert.equal(ASK.seen[before].toolName, "Bash", "Cursor's shell event is the canonical Bash");
  const allow = await runGate({ args: ["--agent", "cursor"], stdin, policyUrl: ALLOW.url });
  assert.deepEqual({ code: allow.code, stdout: allow.stdout, stderr: allow.stderr }, { code: 0, stdout: '{"permission":"allow"}', stderr: "" });
});

test("an unrecognised CAGIS_SOURCE keeps today's Claude Code behaviour (no deny-only, no dual form)", async () => {
  const r = await runGate({ env: { CAGIS_SOURCE: "some-wrapper" }, policyUrl: ASK.url });
  assert.equal(r.stdout, json("ask", "server: ask"));
  assert.equal(r.code, 0);
});

// main sent CAGIS_SOURCE verbatim as the audit `source`; the server normalises an unknown value to "other".
// Rendering falls back to Claude Code, but the label must not be rewritten to "claude-code". (A planned value
// behaves the same — pinned in-process in gate-core-cov.test.mjs.)
test("an unrecognised CAGIS_SOURCE is still the audit label (server POST and local log)", async () => {
  for (const [env, label] of [[{ CAGIS_SOURCE: "my-harness" }, "my-harness"], [{ CAGIS_SOURCE: "foo", CAGIS_DENY_ONLY: "1" }, "foo"]]) {
    const before = ALLOW.seen.length;
    const r = await runGate({ env, policyUrl: ALLOW.url });
    assert.equal(ALLOW.seen[before].source, label);
    assert.equal(logLines(r.home).find((l) => l.event === "gate.decision").source, label);
  }
});

// Decision (changed on purpose): CAGIS_SOURCE=cursor selects the Cursor adapter only for a payload Cursor's sniff
// claims. Was: with a Claude-shaped payload too — which switched main's DIY shim (`CAGIS_SOURCE=cursor
// CAGIS_DENY_ONLY=1`, reading Claude's permissionDecision at exit 0) to Cursor's JSON at exit 2, so the shim saw no
// decision. A Claude-shaped payload keeps main's contract (deny-only Claude format, exit 0), attributed to cursor;
// Cursor's own payload gets Cursor's protocol. (Every supported value: gate-protocol.test.mjs.)
test("CAGIS_SOURCE=cursor: a Claude-shaped DIY shim keeps Claude's format at exit 0; Cursor's own payload gets Cursor's JSON (ask → deny at exit 2)", async () => {
  for (const env of [{ CAGIS_SOURCE: "cursor" }, { CAGIS_SOURCE: "cursor", CAGIS_DENY_ONLY: "1" }]) {
    const denyOnly = env.CAGIS_DENY_ONLY === "1";
    const before = ASK.seen.length;
    const shim = await runGate({ env, policyUrl: ASK.url });
    assert.deepEqual({ code: shim.code, stdout: shim.stdout, stderr: shim.stderr }, { code: 0, stdout: denyOnly ? json("deny", "server: ask" + SUFFIX) : json("ask", "server: ask"), stderr: "" }, JSON.stringify(env));
    assert.equal(ASK.seen[before].source, "cursor");
    assert.equal(logLines(shim.home).find((l) => l.event === "gate.decision").source, "cursor");
    assert.equal((await runGate({ env, policyUrl: ALLOW.url })).stdout, json("allow", "server: allow"));
    const native = await runGate({ env, stdin: JSON.stringify(cursorFixture("before-shell-execution")), policyUrl: ASK.url });
    assert.deepEqual({ code: native.code, stdout: native.stdout, stderr: native.stderr }, cursorDeny("server: ask" + SUFFIX), JSON.stringify(env));
    const allow = await runGate({ env, stdin: JSON.stringify(cursorFixture("before-shell-execution")), policyUrl: ALLOW.url });
    assert.deepEqual({ code: allow.code, stdout: allow.stdout }, { code: 0, stdout: '{"permission":"allow"}' });
  }
});

// The DIY wiring is now only for a harness CAGIS has NO adapter for: deny-only, Claude Code's format, exit 0.
test("the DIY wiring for a harness without an adapter, `CAGIS_SOURCE=<harness> CAGIS_DENY_ONLY=1`, is deny-only Claude format (exit 0)", async () => {
  const env = { CAGIS_SOURCE: "my-harness", CAGIS_DENY_ONLY: "1" };
  const ask = await runGate({ env, policyUrl: ASK.url });
  assert.deepEqual({ code: ask.code, stdout: ask.stdout, stderr: ask.stderr }, { code: 0, stdout: json("deny", "server: ask" + SUFFIX), stderr: "" });
  assert.equal((await runGate({ env, policyUrl: ALLOW.url })).stdout, json("allow", "server: allow"));
});

// ---- unparseable stdin -----------------------------------------------------------------------------

test("garbage stdin: Claude Code asks (today's bytes); Codex denies; no policy call", async () => {
  const before = ALLOW.seen.length;
  const claude = await runGate({ stdin: "{not json" });
  assert.deepEqual({ code: claude.code, stdout: claude.stdout }, { code: 0, stdout: json("ask", "CAGIS could not parse the tool request; asking for confirmation.") });
  const codex = await runGate({ args: ["--agent", "codex"], stdin: "{not json" });
  assert.deepEqual({ code: codex.code, stdout: codex.stdout, stderr: codex.stderr }, codexDeny("CAGIS could not parse the tool request; asking for confirmation." + SUFFIX));
  assert.equal(ALLOW.seen.length, before);
});

test("a JSON payload that is not an object (null / array / number) is treated as unparseable, not evaluated", async () => {
  for (const stdin of ["null", "[]", "42", '"str"']) {
    const r = await runGate({ stdin });
    assert.equal(decisionOf(r).permissionDecision, "ask", stdin);
    assert.match(decisionOf(r).permissionDecisionReason, /could not parse/);
  }
});

test("garbage stdin with an unknown explicit agent still denies in the dual form", async () => {
  const r = await runGate({ args: ["--agent", "bogus"], stdin: "{not json" });
  assert.equal(r.code, 2);
  assert.equal(decisionOf(r).permissionDecision, "deny");
});

// ---- fail-closed paths inside the gate -------------------------------------------------------------

// A corrupt custom-detector cache (an object, not a list) makes the DLP setup throw inside the gate.
function homeWithCorruptDetectors() {
  const home = newHome();
  mkdirSync(join(home, ".cagis"), { recursive: true });
  writeFileSync(join(home, ".cagis", "custom-detectors.json"), JSON.stringify({ not: "a list" }));
  return home;
}

test("fail closed: an internal error denies by default (CAGIS_FAIL_MODE unset / invalid)", async () => {
  for (const env of [{}, { CAGIS_FAIL_MODE: "yolo" }]) {
    const r = await runGate({ home: homeWithCorruptDetectors(), env });
    assert.equal(r.code, 0);
    const o = decisionOf(r);
    assert.equal(o.permissionDecision, "deny", JSON.stringify(env));
    assert.match(o.permissionDecisionReason, /^CAGIS: hook error \(.+\)\. Falling back to '/);
  }
});

test("fail closed: CAGIS_FAIL_MODE=ask is honoured on Claude Code but still DENIES on deny-only Codex", async () => {
  const claude = await runGate({ home: homeWithCorruptDetectors(), env: { CAGIS_FAIL_MODE: "ask" } });
  assert.equal(decisionOf(claude).permissionDecision, "ask");
  const codex = await runGate({ home: homeWithCorruptDetectors(), args: ["--agent", "codex"], env: { CAGIS_FAIL_MODE: "ask" } });
  assertCodexDeny(codex, /^CAGIS: hook error \(.+\)\. Falling back to '/);
  assert.ok(decisionOf(codex).permissionDecisionReason.endsWith(SUFFIX));
});

test("fail closed (Codex, default fail mode): an internal error is an ENFORCED deny — exit 2 + reason on stderr", async () => {
  // (An invalid mode still denies; its reason names the invalid value — pre-existing wording, unchanged here.)
  for (const env of [{}, { CAGIS_FAIL_MODE: "yolo" }]) {
    const r = await runGate({ home: homeWithCorruptDetectors(), args: ["--agent", "codex"], env });
    assertCodexDeny(r, /^CAGIS: hook error \(.+\)\. Falling back to '/);
  }
});

test("fail mode: an operator's explicit CAGIS_FAIL_MODE=allow is honoured (deliberate soft fail)", async () => {
  const r = await runGate({ home: homeWithCorruptDetectors(), env: { CAGIS_FAIL_MODE: "allow" } });
  assert.equal(decisionOf(r).permissionDecision, "allow");
});

// ---- offline floor + emergency stop ----------------------------------------------------------------

function offlineAllowHome({ killSwitch } = {}) {
  const home = newHome();
  writeFileSync(join(home, "policy.json"), JSON.stringify({ autoAllowTools: ["Bash"] }));
  if (killSwitch) {
    mkdirSync(join(home, ".cagis"), { recursive: true });
    writeFileSync(join(home, ".cagis", "killswitch.json"), JSON.stringify({ armed: killSwitch === "armed", exp: Date.now() + 600_000, base: "" }));
  }
  return home;
}

test("offline floor: control plane unreachable + stop state unknown → a high-risk auto-allow becomes ask", async () => {
  const home = offlineAllowHome();
  const r = await runGate({ home, policyUrl: OFFLINE_URL, env: { CAGIS_POLICY_FILE: join(home, "policy.json") }, stdin: JSON.stringify(bash("git push origin main")) });
  const o = decisionOf(r);
  assert.equal(o.permissionDecision, "ask");
  assert.match(o.permissionDecisionReason, /control plane unreachable/);
  const low = await runGate({ home, policyUrl: OFFLINE_URL, env: { CAGIS_POLICY_FILE: join(home, "policy.json") } });
  assert.equal(decisionOf(low).permissionDecision, "allow", "low risk keeps working through an outage");
});

test("offline floor: a fresh cached 'stop NOT armed' lets the high-risk auto-allow through; an ARMED stop denies", async () => {
  const off = offlineAllowHome({ killSwitch: "disarmed" });
  const r = await runGate({ home: off, policyUrl: OFFLINE_URL, env: { CAGIS_POLICY_FILE: join(off, "policy.json") }, stdin: JSON.stringify(bash("git push origin main")) });
  assert.equal(decisionOf(r).permissionDecision, "allow");
  const armed = offlineAllowHome({ killSwitch: "armed" });
  const d = await runGate({ home: armed, policyUrl: OFFLINE_URL, env: { CAGIS_POLICY_FILE: join(armed, "policy.json") } });
  assert.equal(decisionOf(d).permissionDecision, "deny");
  assert.match(decisionOf(d).permissionDecisionReason, /emergency stop/);
});

// ---- multi-step chain tightening -------------------------------------------------------------------

function homeWithSecretTrail(sid) {
  const home = newHome();
  mkdirSync(join(home, ".cagis", "trails"), { recursive: true });
  writeFileSync(join(home, ".cagis", "trails", `${sid}.json`), JSON.stringify({ actions: [["secret_access"]] }));
  return home;
}

test("chain: secret read earlier in the session + egress now → a server allow is tightened to ask (Claude) / deny (Codex)", async () => {
  const cmd = "rclone copy ./data remote:bucket"; // egress, medium severity (observe-only on its own)
  const claude = await runGate({ home: homeWithSecretTrail("chain-s"), stdin: JSON.stringify(bash(cmd, "chain-s")) });
  const o = decisionOf(claude);
  assert.equal(o.permissionDecision, "ask");
  assert.match(o.permissionDecisionReason, /multi-step chain detected \(chain\.secret_read_then_egress\)/);
  const codex = await runGate({ args: ["--agent", "codex"], home: homeWithSecretTrail("chain-s"), stdin: JSON.stringify(bash(cmd, "chain-s")) });
  assertCodexDeny(codex, /multi-step chain detected \(chain\.secret_read_then_egress\)/);
  // A different session has no such history → the same command stays allowed.
  const other = await runGate({ home: homeWithSecretTrail("chain-s"), stdin: JSON.stringify(bash(cmd, "other-session")) });
  assert.equal(decisionOf(other).permissionDecision, "allow");
});

// Codex review_only:true = a recorded review: nothing executes and no PostToolUse follows. It still gets a
// decision, but it is not recorded as an action that ran (chain trail) and the audit says it was review-only.
test("codex review_only: decided and audited as reviewOnly, but never recorded in the chain trail", async () => {
  const sid = "review-s";
  const home = newHome();
  const review = { ...codexFixture("pre-tool-use-bash"), session_id: sid, review_only: true, tool_input: { command: "cat ~/.aws/credentials" } };
  const before = ALLOW.seen.length;
  const r = await runGate({ home, args: ["--agent", "codex"], stdin: JSON.stringify(review), policyUrl: ALLOW.url });
  assert.equal(r.code, 0);
  assert.equal(ALLOW.seen.length, before + 1, "still evaluated");
  assert.equal(ALLOW.seen[before].reviewOnly, true, "the audit row says it never ran");
  assert.equal(existsSync(join(home, ".cagis", "trails", `${sid}.json`)), false, "a review that never ran leaves no trail");
  // So a later REAL egress in the same session is not tightened by a secret read that never happened.
  const egress = { ...codexFixture("pre-tool-use-bash"), session_id: sid, tool_input: { command: "rclone copy ./data remote:bucket" } };
  const later = await runGate({ home, args: ["--agent", "codex"], stdin: JSON.stringify(egress), policyUrl: ALLOW.url });
  assert.deepEqual({ code: later.code, stdout: later.stdout }, { code: 0, stdout: "" });
  assert.equal("reviewOnly" in ALLOW.seen[ALLOW.seen.length - 1], false, "an ordinary call carries no reviewOnly flag");
});

// The anon-<hash> key the gate derives when the agent sends no session id keys the LOCAL trail/vault only; the
// policy POST (the audit row) omits sessionId, as main did, rather than inventing one.
test("no session id from the agent → the policy POST carries no sessionId (Claude Code and Codex)", async () => {
  for (const [args, stdin] of [[[], { cwd: "/w", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } }], [["--agent", "codex"], { ...codexFixture("pre-tool-use-bash"), session_id: undefined }]]) {
    const before = ALLOW.seen.length;
    const r = await runGate({ args, stdin: JSON.stringify(stdin), policyUrl: ALLOW.url });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(ALLOW.seen.length, before + 1);
    assert.equal("sessionId" in ALLOW.seen[before], false, JSON.stringify(ALLOW.seen[before]));
  }
  const before = ALLOW.seen.length;
  await runGate({ stdin: JSON.stringify(bash("ls", "sess-real")), policyUrl: ALLOW.url });
  assert.equal(ALLOW.seen[before].sessionId, "sess-real", "the agent's own id is still sent");
});

test("chain: a session without session_id is NOT merged into a shared 'default' trail", async () => {
  const home = homeWithSecretTrail("default");
  const payload = { cwd: "/w", tool_name: "Bash", tool_input: { command: "rclone copy ./data remote:bucket" } };
  const r = await runGate({ home, stdin: JSON.stringify(payload) });
  assert.equal(decisionOf(r).permissionDecision, "allow");
});

// ---- detokenization (vault) ------------------------------------------------------------------------

const TOKEN = "CGS_" + "0a1b2c3d4e"; // built at runtime: a vault key, not a secret
function homeWithVault(sid, value) {
  const home = newHome();
  mkdirSync(join(home, ".cagis", "vault"), { recursive: true });
  writeFileSync(join(home, ".cagis", "vault", `${sid}.json`), JSON.stringify({ [TOKEN]: value }));
  return home;
}

test("detokenize: on allow, Claude Code gets the real value back as updatedInput; Codex never gets updatedInput", async () => {
  const stdin = JSON.stringify(bash(`echo ${TOKEN}`, "vs"));
  const claude = await runGate({ home: homeWithVault("vs", "real-value"), stdin });
  assert.equal(claude.stdout, json("allow", "server: allow", ',"updatedInput":{"command":"echo real-value"}'));
  const codex = await runGate({ args: ["--agent", "codex"], home: homeWithVault("vs", "real-value"), stdin });
  assert.deepEqual({ code: codex.code, stdout: codex.stdout }, { code: 0, stdout: "" }, "allow is empty stdout: no updatedInput, no real value");
});

test("detokenize: on deny the real value is NOT attached, and the skip is logged (metadata only)", async () => {
  const r = await runGate({ home: homeWithVault("vs", "real-value"), stdin: JSON.stringify(bash(`echo ${TOKEN}`, "vs")), policyUrl: DENY.url });
  assert.equal(r.stdout, json("deny", "server: deny"));
  const lines = logLines(r.home);
  assert.ok(lines.some((l) => l.event === "gate.detokenize_skipped" && l.decision === "deny"));
  assert.doesNotMatch(readFileSync(join(r.home, ".cagis", "logs", "cagis.log"), "utf8"), /real-value/, "the secret never reaches the log");
});

// This test is about the pipe (one long token is the next test's subject).
test("a large decision (200 KB updatedInput) reaches the agent COMPLETE through the pipe", async () => {
  const big = "v ".repeat(100_000);
  const r = await runGate({ home: homeWithVault("big", big), stdin: JSON.stringify(bash(`echo ${TOKEN}`, "big")) });
  const o = decisionOf(r); // throws if truncated at the 64 KB pipe buffer
  assert.equal(o.updatedInput.command, `echo ${big}`);
});

// The watchdog is a timer: it cannot interrupt a synchronous regex, so a scan that runs past the deadline answers
// late — past Claude Code's 30 s hook timeout, where Claude Code runs the tool. The email detector was quadratic
// on ONE long run of local-part characters (any long token: a hex blob, a minified line): ≈36 s for 260 KB. The
// scan must stay far inside the deadline, so the policy's own answer is the one the agent gets.
test("one 260 KB token is scanned and answered by the policy well before the gate's deadline", async () => {
  const before = ALLOW.seen.length;
  const t0 = Date.now();
  const r = await runGate({ env: { CAGIS_GATE_DEADLINE_MS: "8000" }, stdin: JSON.stringify(bash(`echo ${"a".repeat(260 * 1024)} done`)) });
  const ms = Date.now() - t0;
  assert.deepEqual({ code: r.code, stdout: r.stdout }, { code: 0, stdout: json("allow", "server: allow") }, `after ${ms} ms: ${r.stdout.slice(0, 300)}`);
  assert.equal(ALLOW.seen.length, before + 1, "evaluated by the policy, not answered by the watchdog");
  assert.ok(ms < 8000, `answered after ${ms} ms`);
});

// secret_assignment's lookbehind re-read a whitespace run from every position inside it (≈ 30 s for 200 KB, 48 s
// for 260 KB, past Claude Code's 30 s hook timeout). File content and commands are scanned before the policy call.
test("a 260 KB run of spaces (Write) or newlines (Bash) is scanned and answered by the policy well before the deadline", async () => {
  const kb = 260 * 1024;
  const write = { session_id: "ws", cwd: "/w", hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: "/w/a.txt", content: "x" + " ".repeat(kb) + "y" } };
  for (const payload of [write, bash(`printf '${"\n".repeat(kb)}' done`, "nl")]) {
    const before = ALLOW.seen.length;
    const t0 = Date.now();
    const r = await runGate({ env: { CAGIS_GATE_DEADLINE_MS: "8000" }, stdin: JSON.stringify(payload) });
    const ms = Date.now() - t0;
    assert.deepEqual({ code: r.code, stdout: r.stdout }, { code: 0, stdout: json("allow", "server: allow") }, `${payload.tool_name} after ${ms} ms: ${r.stdout.slice(0, 300)}`);
    assert.equal(ALLOW.seen.length, before + 1, "evaluated by the policy, not answered by the watchdog");
    assert.ok(ms < 8000, `${payload.tool_name} answered after ${ms} ms`);
  }
});

// A custom detector can be catastrophic: the API accepts any pattern RE2 compiles, (a+)+$ included, and on the
// endpoint's backtracking engine (a+)+$ runs for hours on 40 characters, synchronously, so the watchdog never fires and
// the agent kills the hook and runs the tool. The gate runs each custom pass inside a vm time limit: the pattern is
// dropped, logged, and the policy still answers.
test("a catastrophic custom detector in the cache cannot stall the gate: the policy answers well before the deadline", async () => {
  const home = newHome();
  mkdirSync(join(home, ".cagis"), { recursive: true });
  writeFileSync(join(home, ".cagis", "custom-detectors.json"), JSON.stringify([{ id: "cd_legacy", name: "legacy", category: "secret", pattern: "(a+)+$" }]));
  const before = ALLOW.seen.length;
  const t0 = Date.now();
  const r = await runGate({ home, env: { CAGIS_GATE_DEADLINE_MS: "8000" }, stdin: JSON.stringify(bash(`echo ${"a".repeat(40)}!`)), killMs: 20000 });
  const ms = Date.now() - t0;
  assert.deepEqual({ code: r.code, stdout: r.stdout }, { code: 0, stdout: json("allow", "server: allow") }, `after ${ms} ms: ${r.stdout.slice(0, 300)}`);
  assert.equal(ALLOW.seen.length, before + 1, "evaluated by the policy, not answered by the watchdog");
  assert.ok(ms < 8000, `answered after ${ms} ms`);
  const dropped = logLines(home).filter((l) => l.event === "dlp.custom_detector_dropped");
  assert.deepEqual(dropped.map(({ level, detector, reason }) => ({ level, detector, reason })), [{ level: "warn", detector: "cd_legacy", reason: "timeout" }]);
});

// ---- cagis-bin passes args through -----------------------------------------------------------------

test("cagis-bin: other hooks receive (and tolerate) the args after the hook name", async () => {
  const home = newHome();
  const r = await new Promise((resolve) => {
    const ch = spawn(process.execPath, [BIN, "hook", "prompt", "--agent", "claude-code"], { env: { ...BASE_ENV, HOME: home, USERPROFILE: home } });
    let stdout = "";
    ch.stdout.on("data", (d) => (stdout += d));
    ch.on("close", (code) => resolve({ code, stdout }));
    ch.stdin.end(JSON.stringify({ prompt: "hello" }));
  });
  assert.deepEqual(r, { code: 0, stdout: "" });
});

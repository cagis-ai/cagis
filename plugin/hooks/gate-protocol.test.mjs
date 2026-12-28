// The approval gate's fail-closed paths, end to end in a real process, for EVERY non-planned adapter — each result
// graded the way THAT agent reads hook results (its caps.approval.channel; fixtures/agent-oracle.mjs). A deny an
// agent does not enforce is a fail-open bug: e.g. exit 2 is a failed (fail-open) hook for Antigravity, and Claude's
// nested JSON is no decision at all for Gemini CLI. Per adapter:
//   • an internal error (CAGIS_FAIL_MODE, default deny)        → an enforced deny
//   • a render that throws for the decision (in-process seam,   → an enforced deny (the adapter's own deny retry)
//     run in a child process so the real stdout / exit apply)
//   • garbage and non-object stdin                              → never an allow: an ask where the agent can prompt
//                                                                 (Claude Code, Copilot, Antigravity), else a deny
//   • the watchdog: stdin that never closes                     → an enforced deny before the agent's timeout
//   • a native read tool the adapter knows                       → an allow, without a policy call (read-only parity)
// Every run: a throwaway HOME, no CAGIS_* variable from this machine, loopback policy servers.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tempHomes } from "./fixtures/temp-homes.mjs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ADAPTERS } from "./agent-registry.mjs";
import { verdict, reasonOf } from "./fixtures/agent-oracle.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, "cagis-bin.mjs");
const BASE_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CAGIS_")));
const ACTIVE = Object.values(ADAPTERS).filter((a) => a.status !== "planned");

async function policyServer(decision) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ decision, reason: `server: ${decision}` }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}/v1/policy/evaluate`, seen, server };
}
const ALLOW = await policyServer("allow");
const DENY = await policyServer("deny");
after(() => { ALLOW.server.close(); DENY.server.close(); });

const fixture = (id, name) => JSON.parse(readFileSync(join(HERE, "fixtures", "agents", id, `${name}.json`), "utf8"));
// One shell call per agent, in its own native payload (Claude Code's is its documented PreToolUse shape).
const SHELL = {
  "claude-code": () => ({ session_id: "proto-1", cwd: "/w", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "echo hi" } }),
  codex: () => fixture("codex", "pre-tool-use-bash"),
  cursor: () => fixture("cursor", "before-shell-execution"),
  copilot: () => fixture("copilot", "pre-tool-use-bash"),
  "gemini-cli": () => fixture("gemini-cli", "before-tool-shell"),
  antigravity: () => fixture("antigravity", "pre-tool-use-run-command"),
  devin: () => fixture("devin", "pre-tool-use-exec"),
  windsurf: () => fixture("windsurf", "pre-run-command"),
  droid: () => fixture("droid", "pre-tool-use-execute"),
  junie: () => fixture("junie", "pre-tool-use-bash"),
  auggie: () => fixture("auggie", "pre-tool-use-bash"),
  kiro: () => fixture("kiro", "pre-tool-use-execute-bash"),
  cline: () => fixture("cline", "pre-tool-use-run-commands-sdk"),
};
// One native read per agent that declares read tools (Claude Code and Codex never send reads to the gate).
const READ = {
  cursor: () => fixture("cursor", "pre-tool-use-grep"),
  copilot: () => fixture("copilot", "pre-tool-use-view"),
  "gemini-cli": () => ({ ...fixture("gemini-cli", "before-tool-shell"), tool_name: "read_file", tool_input: { file_path: "src/app.ts" } }),
  antigravity: () => fixture("antigravity", "pre-tool-use-read-file"),
  devin: () => fixture("devin", "pre-tool-use-read"),
  windsurf: () => fixture("windsurf", "pre-read-code"),
  droid: () => fixture("droid", "pre-tool-use-read"),
  junie: () => fixture("junie", "pre-tool-use-read"),
  auggie: () => fixture("auggie", "pre-tool-use-read"),
  kiro: () => fixture("kiro", "pre-tool-use-read-file"),
  cline: () => fixture("cline", "pre-tool-use-read-files"),
};

// Each throwaway HOME is removed when this test process exits (fixtures/temp-homes.mjs).
const newHome = tempHomes("cagis-gate-protocol-");
function homeWithCorruptDetectors() {
  const home = newHome();
  mkdirSync(join(home, ".cagis"), { recursive: true });
  writeFileSync(join(home, ".cagis", "custom-detectors.json"), JSON.stringify({ not: "a list" })); // the gate throws
  return home;
}

// Run a child; `stdin` undefined = never closed (the agent stalls). Resolves {stdout, stderr, exitCode}. `killAfterMs`
// stands in for the agent's hook timeout: the child is SIGKILLed then, with whatever it printed so far.
function runChild(argv, { stdin, env = {}, home = newHome(), policyUrl = ALLOW.url, killAfterMs } = {}) {
  return new Promise((resolve) => {
    const ch = spawn(process.execPath, argv, {
      env: { ...BASE_ENV, HOME: home, USERPROFILE: home, CAGIS_EVAL_TIMEOUT_MS: "1500", CAGIS_POLICY_URL: policyUrl, ...env },
    });
    let stdout = "", stderr = "";
    const kill = killAfterMs ? setTimeout(() => ch.kill("SIGKILL"), killAfterMs) : null;
    ch.stdout.on("data", (d) => (stdout += d));
    ch.stderr.on("data", (d) => (stderr += d));
    ch.on("close", (code) => { if (kill) clearTimeout(kill); resolve({ stdout, stderr, exitCode: code }); });
    ch.stdin.on("error", () => {}); // the gate may exit before reading a stalled stdin
    if (stdin !== undefined) ch.stdin.end(typeof stdin === "string" ? stdin : JSON.stringify(stdin));
  });
}
const gate = (id, opts) => runChild([BIN, "hook", "approval", "--agent", id], opts);

// The gate's real main() in a child process, with ONE adapter whose render throws for the first call (the decision)
// and delegates afterwards — the in-process test seam (main's `adapters`), with the child's real stdout and exit.
function gateWithFlakyRender(id, opts) {
  const url = (f) => JSON.stringify(pathToFileURL(join(HERE, f)).href);
  const code = `
    const { main } = await import(${url("claude-approval-hook-v2.mjs")});
    const { ADAPTERS } = await import(${url("agent-registry.mjs")});
    const real = ADAPTERS[${JSON.stringify(id)}];
    let n = 0;
    const flaky = { ...real, render: (hook, r, ev) => { if (++n === 1) throw new Error("render bug"); return real.render(hook, r, ev); } };
    await main(["--agent", ${JSON.stringify(id)}], { adapters: { ...ADAPTERS, [${JSON.stringify(id)}]: flaky } });`;
  return runChild(["--input-type=module", "-e", code], opts);
}

const show = (r) => JSON.stringify(r);

for (const a of ACTIVE) {
  const channel = a.caps.approval.channel;
  const shell = SHELL[a.id];

  test(`[${a.id}] (${channel}) an internal error is an enforced deny in this agent's protocol (CAGIS_FAIL_MODE default)`, async () => {
    const r = await gate(a.id, { stdin: shell(), home: homeWithCorruptDetectors() });
    assert.equal(verdict(r, channel, a.id), "deny", show(r));
    assert.match(reasonOf(r), /CAGIS: hook error \(.+\)\. Falling back to 'deny'\./);
  });

  test(`[${a.id}] (${channel}) a render that throws is retried as this agent's own deny`, async () => {
    const r = await gateWithFlakyRender(a.id, { stdin: shell() });
    assert.equal(verdict(r, channel, a.id), "deny", show(r));
    assert.match(reasonOf(r), new RegExp(`could not render the decision for the '${a.id}' agent`));
  });

  test(`[${a.id}] (${channel}) garbage or non-object stdin is never an allow (${a.caps.approval.ask ? "the agent's ask" : "a deny"})`, async () => {
    const before = ALLOW.seen.length;
    for (const stdin of ["{not json", "null", "[]", "42", '"str"', "\uFEFF{oops"]) {
      const r = await gate(a.id, { stdin });
      assert.equal(verdict(r, channel, a.id), a.caps.approval.ask ? "ask" : "deny", `${JSON.stringify(stdin)} → ${show(r)}`);
      assert.match(reasonOf(r), /could not parse the tool request/);
    }
    assert.equal(ALLOW.seen.length, before, "never evaluated");
  });

  test(`[${a.id}] (${channel}) empty or whitespace-only stdin is an unparseable request, never an allow (${a.caps.approval.ask ? "the agent's ask" : "a deny"})`, async () => {
    const before = ALLOW.seen.length;
    for (const stdin of ["", "  \n\t ", "\uFEFF"]) {
      const r = await gate(a.id, { stdin });
      assert.equal(verdict(r, channel, a.id), a.caps.approval.ask ? "ask" : "deny", `${JSON.stringify(stdin)} → ${show(r)}`);
      assert.match(reasonOf(r), /could not parse the tool request/);
    }
    assert.equal(ALLOW.seen.length, before, "never evaluated");
  });

  // Schema drift: the tool name under a key the adapter does not read. Evaluated as the generic "unknown" tool, no
  // Bash rule would match and an allowing org policy would let `rm -rf` run — so it is never an allow.
  test(`[${a.id}] (${channel}) a tool call with no readable tool name is never an allow, even under an allowing policy`, async () => {
    const drift = { hook_event_name: "PreToolUse", session_id: "proto-noname", cwd: "/w", toolname: "Bash", tool_input: { command: "rm -rf /tmp/victim" } };
    for (const stdin of [drift, {}]) {
      const r = await gate(a.id, { stdin });
      assert.equal(verdict(r, channel, a.id), a.caps.approval.ask ? "ask" : "deny", `${JSON.stringify(stdin)} → ${show(r)}`);
    }
  });

  test(`[${a.id}] (${channel}) the watchdog answers a stalled gate with an enforced deny, well before the agent's ${a.caps.approval.timeoutMs} ms timeout`, async () => {
    const t0 = Date.now();
    const r = await gate(a.id, { env: { CAGIS_GATE_DEADLINE_MS: "300" } }); // stdin never closes
    assert.ok(Date.now() - t0 < a.caps.approval.timeoutMs / 2, `took ${Date.now() - t0} ms`);
    assert.equal(verdict(r, channel, a.id), "deny", show(r));
    assert.match(reasonOf(r), /the gate did not decide within 300 ms/);
  });

  if (READ[a.id]) {
    test(`[${a.id}] (${channel}) a native read is allowed without a policy call, even under a denying policy`, async () => {
      const before = DENY.seen.length;
      const r = await gate(a.id, { stdin: READ[a.id](), policyUrl: DENY.url });
      assert.ok(["allow", "none"].includes(verdict(r, channel, a.id)), show(r));
      assert.equal(DENY.seen.length, before, "no policy call");
      const shellRun = await gate(a.id, { stdin: shell(), policyUrl: DENY.url });
      assert.equal(verdict(shellRun, channel, a.id), "deny", "a shell call is still evaluated");
      assert.equal(DENY.seen.length, before + 1);
    });
  }
}

// ---- CAGIS_SOURCE (env) wiring: main's DIY recipe vs the agent's own payload ------------------------------------
// main documented `CAGIS_SOURCE=<harness> CAGIS_DENY_ONLY=1 … hook approval` for a harness that maps its pre-tool
// event to Claude Code's shape and reads Claude's decision (hookSpecificOutput.permissionDecision). CAGIS_SOURCE
// alone must not switch such a shim to another protocol: a shim reading Claude's key would find no decision and
// run the tool (Gemini CLI's {"decision":"deny"}, Cline's {"cancel":true}, exit 2 where it expects 0). The env
// value selects an adapter only for main's Codex wiring, or when that adapter recognises the payload as its own.
const claudeAnswer = (r) => { try { return JSON.parse(r.stdout).hookSpecificOutput.permissionDecision; } catch { return "(none)"; } };
const envGate = (id, opts) => runChild([BIN, "hook", "approval"], { ...opts, env: { CAGIS_SOURCE: id, CAGIS_DENY_ONLY: "1", ...opts.env } });
const sourceOf = (body) => JSON.parse(body).source;

for (const a of ACTIVE.filter((x) => x.id !== "claude-code" && x.id !== "codex")) {
  const channel = a.caps.approval.channel;

  test(`[${a.id}] a DIY Claude-shaped shim wired with CAGIS_SOURCE=${a.id} keeps main's contract: Claude's decision at exit 0, attributed to ${a.id}`, async () => {
    for (const [policy, want] of [[DENY, "deny"], [ALLOW, "allow"]]) {
      const before = policy.seen.length;
      const r = await envGate(a.id, { stdin: SHELL["claude-code"](), policyUrl: policy.url });
      assert.equal(r.exitCode, 0, show(r));
      assert.equal(claudeAnswer(r), want, show(r));
      assert.equal(policy.seen.length, before + 1, "evaluated");
      assert.equal(sourceOf(policy.seen[before]), a.id, "the env value stays the audit source");
      assert.equal(JSON.parse(policy.seen[before]).toolName, "Bash");
    }
  });

  if (typeof a.sniff === "function") {
    test(`[${a.id}] (${channel}) CAGIS_SOURCE=${a.id} with ${a.label}'s own payload answers in ${a.label}'s protocol`, async () => {
      const r = await envGate(a.id, { stdin: SHELL[a.id](), policyUrl: DENY.url });
      assert.equal(verdict(r, channel, a.id), "deny", show(r));
    });
  }
}

// An admin custom detector is arbitrary, and an ordinary one (an internal-email rule) is quadratic on one long token:
// 260 KB in a Bash command held the gate's synchronous scan for 46 s, past Claude Code's 30 s hook timeout — the
// watchdog (a timer) could not fire, and Claude Code ran the tool. The scan is bounded: the server's answer arrives
// well before the gate's deadline (24 s for Claude Code), and the watchdog never has to speak.
test("[claude-code] an email-style custom detector on a 260 KB token: the gate decides well before its deadline", async () => {
  const home = newHome();
  mkdirSync(join(home, ".cagis"), { recursive: true });
  const custom = [{ id: "internal_email", name: "Internal email", category: "pii", pattern: "[A-Za-z0-9._%+-]+" + "@" + "acme\\.com", flags: "i" }];
  writeFileSync(join(home, ".cagis", "custom-detectors.json"), JSON.stringify(custom));
  const before = ALLOW.seen.length;
  const t0 = Date.now();
  const r = await gate("claude-code", { home, stdin: { ...SHELL["claude-code"](), tool_input: { command: `echo ${"a".repeat(260 * 1024)}` } } });
  const ms = Date.now() - t0;
  assert.equal(claudeAnswer(r), "allow", `the server's answer, not the watchdog's (${ms} ms): ${show(r).slice(0, 400)}`);
  assert.equal(ALLOW.seen.length, before + 1, "evaluated by the server");
  assert.ok(ms < 15000, `the gate ran ${ms} ms (its deadline is 24000 ms)`);
});

// A polynomial admin pattern — `.*password.*=.*`, cubic on one long line of "password"s with no "=" — on a 16 KB Bash
// command ran as ONE plain regex call (inputs up to the exact limit, then 32 KB, got the plain regex): ≈ 1 min that no
// budget check and no watchdog could interrupt, so Claude Code (30 s PreToolUse timeout) ran the tool without a
// decision. Every attempt now reads the clock first: the server's answer arrives well before the gate's deadline (24 s
// for Claude Code), and the rest the scan did not reach counts as one more hit of the detector.
test("[claude-code] a cubic custom detector on a 16 KB Bash command: the gate decides well before its deadline", async () => {
  const home = newHome();
  mkdirSync(join(home, ".cagis"), { recursive: true });
  const custom = [{ id: "pw_assign", name: "Password assignment", category: "secret", pattern: ".*password.*=.*", flags: "gi" }];
  writeFileSync(join(home, ".cagis", "custom-detectors.json"), JSON.stringify(custom));
  const command = `echo ${"password ".repeat(Math.ceil((16 * 1024) / 9)).slice(0, 16 * 1024)}`;
  const before = ALLOW.seen.length;
  const t0 = Date.now();
  const r = await gate("claude-code", { home, stdin: { ...SHELL["claude-code"](), tool_input: { command } }, killAfterMs: 30000 });
  const ms = Date.now() - t0;
  assert.equal(claudeAnswer(r), "allow", `the server's answer, not the watchdog's or a timeout (${ms} ms): ${show(r).slice(0, 400)}`);
  assert.equal(ALLOW.seen.length, before + 1, "evaluated by the server");
  const { dlp } = JSON.parse(ALLOW.seen[before]);
  assert.deepEqual((dlp || []).find((h) => h.detector === "pw_assign"), { detector: "pw_assign", category: "secret", count: 1 }, JSON.stringify(dlp));
  assert.ok(ms < 12000, `the gate ran ${ms} ms (its deadline is 24000 ms)`);
  // The scan it could not finish is logged at warn: the detector's id and name, never the command.
  const lines = readFileSync(join(home, ".cagis", "logs", "cagis.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const cut = lines.filter((l) => l.event === "dlp.scan_overrun");
  assert.equal(cut.length, 1, JSON.stringify(lines.map((l) => l.event)));
  assert.equal(cut[0].level, "warn");
  assert.equal(cut[0].surface, "gate");
  assert.equal(cut[0].sessionId, SHELL["claude-code"]().session_id);
  assert.deepEqual(cut[0].detectors.map(({ detector, name, scans }) => ({ detector, name, scans })), [{ detector: "pw_assign", name: "Password assignment", scans: 1 }]);
  assert.ok(cut[0].detectors[0].unscanned > 0 && cut[0].detectors[0].unscanned < command.length, JSON.stringify(cut[0]));
  assert.ok(!JSON.stringify(lines).includes("password password"), "no part of the command is logged");
});

// A certificate rule (a lazy `[\s\S]+?-----END CERTIFICATE-----`) on content longer than the custom scan's exact limit
// (8 KB; here more than 32 KB): the windowed scan used to LOSE a certificate that began less than its own length before a window's edge, and
// the gate sent the server no DLP hit for it. Wherever it sits, the server now sees it — and the gate still decides
// well before its deadline.
test("[claude-code] a certificate custom detector on a Write longer than the exact limit: the server sees the hit wherever the certificate sits", async () => {
  const home = newHome();
  mkdirSync(join(home, ".cagis"), { recursive: true });
  const custom = [{ id: "cert", name: "Certificate", category: "secret", pattern: "-----BEGIN CERTIFICATE-----[\\s\\S]+?-----END CERTIFICATE-----", flags: "g" }];
  writeFileSync(join(home, ".cagis", "custom-detectors.json"), JSON.stringify(custom));
  const cert = "-----BEGIN CERTIFICATE-----\n" + "MIIB".padEnd(1500, "A") + "\n-----END CERTIFICATE-----";
  for (const at of [3000, 40000]) {
    const content = "x ".repeat(at / 2) + cert + " y".repeat(16000);
    assert.ok(content.length > 32 * 1024);
    const before = ALLOW.seen.length;
    const t0 = Date.now();
    const r = await gate("claude-code", { home, stdin: { ...SHELL["claude-code"](), tool_name: "Write", tool_input: { file_path: "/w/chain.pem", content } } });
    const ms = Date.now() - t0;
    assert.equal(claudeAnswer(r), "allow", `the server's answer (${ms} ms): ${show(r).slice(0, 400)}`);
    assert.equal(ALLOW.seen.length, before + 1, "evaluated by the server");
    const { dlp } = JSON.parse(ALLOW.seen[before]);
    assert.deepEqual((dlp || []).find((h) => h.detector === "cert"), { detector: "cert", category: "secret", count: 1 }, `certificate at ${at}: ${JSON.stringify(dlp)}`);
    assert.ok(ms < 15000, `the gate ran ${ms} ms (its deadline is 24000 ms)`);
  }
});

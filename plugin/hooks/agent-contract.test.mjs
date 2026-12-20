// The adapter contract (DESIGN §2.2), table-driven over EVERY registered adapter. A new adapter that
// replaces its planned stub is held to the gate rules here automatically: after the core degrades a
// decision to the agent's capabilities, its render must never let a deny/ask through as an allow.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ADAPTERS, AGENT_IDS } from "./agent-registry.mjs";
import { degradeApproval } from "./adapter-kit.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

// DESIGN §0 — the plugin-side agent ids (mcp-gateway / other are server-only).
const EXPECTED_IDS = ["claude-code", "codex", "cursor", "copilot", "gemini-cli", "antigravity", "devin", "windsurf", "droid", "junie", "auggie", "kiro", "cline"];
const HOOKS = ["approval", "prompt", "output", "usage", "inventory", "session-end", "forensic", "capture"];
const ODD_PAYLOADS = [undefined, null, 42, "str", [], {}, { tool_name: 5, tool_input: "x", session_id: {}, cwd: 7 },
  { tool_name: "Bash", tool_input: { command: ["not", "a", "string"] } }, { hook_event_name: "PreToolUse", tool_name: null, tool_input: null }];
const all = Object.values(ADAPTERS);
const active = all.filter((a) => a.status !== "planned");

// What an agent following the documented hook contract does with a rendered result.
function verdict(r) {
  if (r.exitCode === 2) return r.stderr.trim() ? "deny" : "failed";
  if (r.exitCode !== 0) return "failed";
  if (!r.stdout.trim()) return "none";
  let o;
  try { o = JSON.parse(r.stdout); } catch { return "failed"; }
  if (o?.cancel === true) return "deny"; // Cline: {cancel:true} blocks (and ends the task)
  // Claude-style hookSpecificOutput · Copilot top-level permissionDecision · Cursor permission · decision (Gemini, Antigravity, Junie, Devin)
  const d = o?.hookSpecificOutput?.permissionDecision ?? o?.permissionDecision ?? o?.permission ?? o?.decision;
  if (d === "deny" || d === "block") return "deny";
  if (d === "ask" || d === "force_ask") return "ask";
  if (d === "allow" || d === "approve") return "allow";
  return "none";
}
const reasonOf = (r) => {
  try {
    const o = JSON.parse(r.stdout);
    return String(o?.hookSpecificOutput?.permissionDecisionReason ?? o?.permissionDecisionReason ?? o?.reason ?? o?.user_message ?? o?.agent_message ?? o?.errorMessage ?? "");
  } catch { return ""; }
};

// The oracle above must understand every block format a supported agent documents, or a correct adapter
// would fail the gate rules below (and a wrong one could pass). Shapes from the verified vendor research.
test("verdict oracle: understands every documented agent decision format", () => {
  const out = (o, exitCode = 0, stderr = "") => ({ stdout: JSON.stringify(o), stderr, exitCode });
  const cases = [
    [{ stdout: "", stderr: "CAGIS: no\n", exitCode: 2 }, "deny", "CAGIS: no"], // exit-2 agents (Codex, Devin, Windsurf, Kiro)
    [{ stdout: "", stderr: "", exitCode: 2 }, "failed", ""],
    [out({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "r1" } }), "deny", "r1"], // Claude Code, Droid
    [out({ permissionDecision: "deny", permissionDecisionReason: "r2" }), "deny", "r2"], // Copilot (top level)
    [out({ permissionDecision: "ask", permissionDecisionReason: "r3" }), "ask", "r3"],
    [out({ permission: "deny", user_message: "r4", agent_message: "a4" }), "deny", "r4"], // Cursor
    [out({ permission: "ask", agent_message: "a5" }), "ask", "a5"],
    [out({ decision: "deny", reason: "r6" }), "deny", "r6"], // Gemini CLI, Antigravity, Junie
    [out({ decision: "block", reason: "r7" }), "deny", "r7"], // Devin JSON form
    [out({ decision: "force_ask", reason: "r8" }), "ask", "r8"], // Antigravity
    [out({ decision: "allow" }), "allow", ""],
    [out({ cancel: true, errorMessage: "r9" }), "deny", "r9"], // Cline
    [out({ cancel: false }), "none", ""],
    [out({}), "none", ""],
  ];
  for (const [r, v, reason] of cases) {
    assert.equal(verdict(r), v, `verdict of ${r.stdout || "(exit " + r.exitCode + ")"}`);
    assert.equal((reasonOf(r) || r.stderr).trim(), reason, `reason of ${r.stdout || "(exit " + r.exitCode + ")"}`);
  }
});

test("registry is complete: exactly the DESIGN §0 plugin agent ids", () => {
  assert.deepEqual([...AGENT_IDS].sort(), [...EXPECTED_IDS].sort());
});

test("every agent-*.mjs adapter module is registered under its own id (and nothing else is)", async () => {
  const files = readdirSync(HERE).filter((f) => /^agent-[a-z0-9-]+\.mjs$/.test(f) && !f.endsWith(".test.mjs"));
  const seen = new Set();
  for (const f of files) {
    const mod = await import(pathToFileURL(join(HERE, f)).href);
    const a = mod.default;
    if (!a || typeof a !== "object" || !("caps" in a)) continue; // core module (registry), not an adapter
    assert.equal(ADAPTERS[a.id], a, `${f} (id ${a.id}) must be the registered adapter`);
    assert.ok(!seen.has(a.id), `duplicate adapter id ${a.id}`);
    seen.add(a.id);
  }
  assert.deepEqual([...seen].sort(), [...AGENT_IDS].sort(), "every registered adapter comes from exactly one agent-*.mjs file");
});

test("importing the registry (and so every adapter) has NO side effects: no output, no files, no stdin read", () => {
  const home = mkdtempSync(join(tmpdir(), "cagis-purity-"));
  try {
    const url = pathToFileURL(join(HERE, "agent-registry.mjs")).href;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(url)});`], {
      cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: "utf8", timeout: 20000,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "");
    assert.equal(r.stderr, "");
    assert.deepEqual(readdirSync(home), [], "nothing written under HOME or cwd");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

for (const a of all) {
  test(`[${a.id}] interface shape`, () => {
    assert.equal(typeof a.id, "string");
    assert.equal(typeof a.label, "string");
    assert.ok(a.label.trim());
    assert.ok(["stable", "beta", "planned"].includes(a.status), `status ${a.status}`);
    assert.ok(a.caps && typeof a.caps === "object");
    for (const k of ["approval", "prompt", "output"]) assert.ok(k in a.caps, `caps.${k} declared (object or null)`);
    for (const fn of ["toCanonical", "parse", "render", "wirePlan", "wire", "unwire", "detect"]) assert.equal(typeof a[fn], "function", fn);
    if ("sniff" in a) assert.equal(typeof a.sniff, "function");
    assert.equal(typeof a.docs?.coverage, "string");
    assert.ok(a.docs.coverage.trim());
    assert.ok(Array.isArray(a.docs.limits));
    if (a.status === "planned") assert.equal(a.caps.approval, null, "a planned adapter claims no gate");
    else {
      assert.equal(typeof a.caps.approval?.ask, "boolean", "a non-planned adapter must declare its approval caps");
      assert.equal(typeof a.caps.approval?.updatedInput, "boolean");
    }
  });

  test(`[${a.id}] parse never throws on odd input and always yields a usable NormalizedEvent`, () => {
    for (const hook of HOOKS) for (const payload of ODD_PAYLOADS) {
      const ev = a.parse(hook, payload);
      assert.equal(ev.agent, a.id);
      assert.equal(ev.hook, hook);
      assert.equal(typeof ev.toolName, "string");
      assert.ok(ev.toolName.length > 0);
      assert.ok(ev.toolInput !== null && ev.toolInput !== undefined);
      assert.equal(typeof ev.sessionId, "string");
      assert.ok(ev.sessionId && ev.sessionId !== "default", "never the shared 'default' session");
      for (const k of ["cwd", "rawToolName", "rawToolInput", "prompt", "toolResponseText", "isError", "transcriptPath", "raw"]) assert.ok(k in ev, `NormalizedEvent.${k}`);
    }
  });

  test(`[${a.id}] toCanonical never throws and never returns an empty tool name`, () => {
    for (const [n, i] of [[undefined, undefined], [null, null], ["", {}], ["Bash", { command: "ls" }], [7, "x"]]) {
      const c = a.toCanonical(n, i);
      assert.equal(typeof c.toolName, "string");
      assert.ok(c.toolName.length > 0);
      assert.ok(c.toolInput !== undefined);
    }
  });

  test(`[${a.id}] render is total: {stdout, stderr, exitCode} for every hook and decision`, () => {
    for (const hook of HOOKS) for (const result of [{ decision: "allow", reason: "r" }, { decision: "deny", reason: "r" }, { decision: "ask", reason: "r" }, { block: true, reason: "r" }, { redactedText: null, notice: null }, {}]) {
      const r = a.render(hook, result);
      assert.equal(typeof r.stdout, "string");
      assert.equal(typeof r.stderr, "string");
      assert.ok(Number.isInteger(r.exitCode));
    }
  });

  test(`[${a.id}] detect is best-effort: fake empty fs → not installed, never throws`, () => {
    const d = a.detect({ home: "/nonexistent-home", readText: () => "", exists: () => false, env: { PATH: "" }, platform: "linux" });
    assert.equal(d.installed, false);
    assert.equal(d.governed, false);
    assert.ok(Array.isArray(d.problems));
    assert.ok("via" in d);
  });

  test(`[${a.id}] wirePlan describes files + hooks without touching disk`, () => {
    if (a.status === "planned") {
      assert.deepEqual(a.wirePlan({ command: (h) => `cagis hook ${h}` }), { files: [], hooks: {} });
      assert.throws(() => a.wire({ home: "/nonexistent-home" }), /not yet supported/);
      return;
    }
    const plan = a.wirePlan({ command: (h) => `cagis hook ${h} --agent ${a.id}` });
    assert.ok(Array.isArray(plan.files) && plan.files.length > 0);
    for (const f of plan.files) { assert.equal(typeof f.path, "string"); assert.equal(typeof f.kind, "string"); }
    assert.ok(plan.hooks && typeof plan.hooks === "object");
    assert.match(JSON.stringify(plan.hooks), /hook approval/, "a non-planned adapter wires the approval gate");
  });
}

// ---- the gate rules (non-planned adapters only) ----------------------------------------------------

for (const a of active) {
  const caps = a.caps.approval;
  const ui = { command: "real-value" };

  test(`[${a.id}] gate: deny renders as an enforced deny with a non-empty reason`, () => {
    const r = a.render("approval", degradeApproval({ decision: "deny", reason: "CAGIS: blocked by policy." }, caps));
    assert.equal(verdict(r), "deny");
    assert.ok((reasonOf(r) || r.stderr).trim(), "deny reason must be non-empty");
  });

  test(`[${a.id}] gate: ask is never an allow — an ask when supported, otherwise an enforced deny`, () => {
    const r = a.render("approval", degradeApproval({ decision: "ask", reason: "CAGIS: approve?", updatedInput: ui }, caps));
    assert.equal(verdict(r), caps.ask ? "ask" : "deny");
    assert.doesNotMatch(r.stdout, /real-value/, "no updatedInput on a non-allow");
  });

  test(`[${a.id}] gate: allow is never rendered as a deny/failure; updatedInput only when supported`, () => {
    const r = a.render("approval", degradeApproval({ decision: "allow", reason: "ok", updatedInput: ui }, caps));
    assert.ok(["allow", "none"].includes(verdict(r)), `allow rendered as ${verdict(r)}`);
    if (!caps.updatedInput) assert.doesNotMatch(r.stdout, /real-value/);
  });
}

for (const a of all.filter((x) => x.status === "planned")) {
  test(`[${a.id}] planned: the stub never renders an approval as allow`, () => {
    for (const decision of ["allow", "ask", "deny"]) assert.equal(verdict(a.render("approval", { decision, reason: "r" })), "deny");
  });
}

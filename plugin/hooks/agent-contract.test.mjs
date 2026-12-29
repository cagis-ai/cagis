// The adapter contract (DESIGN §2.2), table-driven over EVERY registered adapter. A new adapter that
// replaces its planned stub is held to the gate rules here automatically: after the core degrades a
// decision to the agent's capabilities, its render must never let a deny/ask through as an allow.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ADAPTERS, AGENT_IDS, resolveAgent } from "./agent-registry.mjs";
import { CASES as CLAUDE_CASES } from "./fixtures/claude-hooks/cases.mjs";
import { degradeApproval, isPlainObject, plannedAdapter } from "./adapter-kit.mjs";
import { CHANNELS, DECISION_KEYS, verdict, reasonOf } from "./fixtures/agent-oracle.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

// DESIGN §0 — the plugin-side agent ids (mcp-gateway / other are server-only).
const EXPECTED_IDS = ["claude-code", "codex", "cursor", "copilot", "gemini-cli", "antigravity", "devin", "windsurf", "droid", "junie", "auggie", "kiro", "cline"];
const HOOKS = ["approval", "prompt", "output", "usage", "inventory", "session-end", "forensic", "capture"];
const ODD_PAYLOADS = [undefined, null, 42, "str", [], {}, { tool_name: 5, tool_input: "x", session_id: {}, cwd: 7 },
  { tool_name: "Bash", tool_input: { command: ["not", "a", "string"] } }, { hook_event_name: "PreToolUse", tool_name: null, tool_input: null }];
// Every registered adapter, plus a synthetic planned stub: the registry ships none today, and without one every
// planned-status case below would run over an empty list.
const PLANNED_STUB = plannedAdapter({ id: "zz-planned", label: "Planned Test Agent", paths: [".zz-planned"] });
const all = [...Object.values(ADAPTERS), PLANNED_STUB];
const active = all.filter((a) => a.status !== "planned");

// How each agent reads a gate result (caps.approval.channel), from the verified vendor research — pinned here so an
// adapter cannot change how it is graded without this table changing too. See fixtures/agent-oracle.mjs.
const EXPECTED_CHANNEL = {
  "claude-code": "both", // exit 2 → stderr (JSON ignored); exit 0 → hookSpecificOutput (top-level decision:block = deprecated deny)
  codex: "both", // exit 2 + stderr blocks (stdout ignored); an exit-0 JSON deny is honoured
  cursor: "both", // exit 2 denies; exit 0 → {permission}
  copilot: "both", // exit 2 denies even if stdout allows; exit 0 → top-level permissionDecision
  "gemini-cli": "json", // stdout JSON wins over the exit code; only a top-level decision deny/block blocks
  antigravity: "json", // exit 0 + ONE JSON object only; any non-zero exit (2 included) fails open
  devin: "both", // exit 2 blocks; JSON decision:block
  windsurf: "exit", // exit 2 blocks; stdout is never read
  droid: "both", // exit 2 or a JSON deny blocks
  junie: "both", // exit 2 blocks; strictJsonOutput decision
  auggie: "both", // stdout JSON honoured only on exit 0; exit 2 denies
  kiro: "exit", // exit 2 blocks; a JSON decision key is undocumented
  cline: "json", // only a valid {"cancel":true} blocks; the SDK ignores exit codes
};

// Where an adapter wires no gate timeout, the deadline the watchdog works under (caps.approval.timeoutMs) is pinned
// here: Windsurf's Cascade hooks have no timeout field and no documented default (30 s assumed, like the others);
// Cline's hook timeout is fixed by Cline (30 s in the VS Code extension, 120 s in the CLI — the shorter one).
const UNWIRED_TIMEOUT_MS = { windsurf: 30000, cline: 30000 };
const READ_ONLY = new Set(["Read", "Grep", "Glob", "LS", "NotebookRead"]);
const WIRED_TIMEOUT_UNIT_MS = { "gemini-cli": 1, auggie: 1 }; // these agents take milliseconds; the rest seconds

// Every gate timeout the wiring sets: the timeout / timeoutSec of the handler whose command runs `hook approval`
// (or of the nearest enclosing entry — Kiro puts it beside `action`). null = a gate handler with no timeout.
function wiredGateTimeouts(hooks) {
  const found = [];
  const walk = (node, outer) => {
    if (Array.isArray(node)) { for (const x of node) walk(x, outer); return; }
    if (!isPlainObject(node)) return;
    const chain = [node, ...outer];
    for (const [k, v] of Object.entries(node)) {
      if (["command", "bash", "powershell"].includes(k) && typeof v === "string" && /\bhook approval\b/.test(v)) {
        const holder = chain.find((o) => "timeoutSec" in o || "timeout" in o);
        found.push(holder ? holder.timeoutSec ?? holder.timeout : null);
      }
      walk(v, chain);
    }
  };
  walk(hooks, []);
  return found;
}

// The oracle must understand every block format a supported agent documents AND read it through the right channel,
// or a correct adapter would fail the gate rules below (and a wrong one could pass). Shapes from the vendor research.
test("verdict oracle: every documented decision format, graded per decision channel", () => {
  const out = (o, exitCode = 0, stderr = "") => ({ stdout: JSON.stringify(o), stderr, exitCode });
  const exit2 = { stdout: "", stderr: "CAGIS: no\n", exitCode: 2 };
  const claudeDeny = out({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "r1" } });
  const dual = out({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "r0" }, decision: "block", reason: "r0" }, 2, "r0\n");
  //   result                                                       both      exit      json      reason
  const cases = [
    [exit2,                                                         "deny",   "deny",   "failed", "CAGIS: no"], // exit-2 agents; a fail-open crash for Antigravity
    [{ stdout: "", stderr: "", exitCode: 2 },                       "failed", "failed", "failed", ""],
    [{ stdout: "", stderr: "boom", exitCode: 1 },                   "failed", "failed", "failed", "boom"],
    [{ stdout: "", stderr: "", exitCode: 0 },                       "none",   "none",   "none",   ""],
    [{ stdout: "not json", stderr: "", exitCode: 0 },               "failed", "none",   "failed", ""],
    [claudeDeny,                                                    "deny",   "none",   "none",   "r1"], // Claude Code, Droid; NOT a Gemini decision
    [dual,                                                          "deny",   "deny",   "failed", "r0"], // the core's dual form: exit 2 → a failed hook for json agents
    [out({ permissionDecision: "deny", permissionDecisionReason: "r2" }), "deny", "none", "none", "r2"], // Copilot (top level)
    [out({ permissionDecision: "ask", permissionDecisionReason: "r3" }), "ask", "none", "none", "r3"],
    [out({ permission: "deny", user_message: "r4", agent_message: "a4" }), "deny", "none", "none", "r4"], // Cursor
    [out({ permission: "ask", agent_message: "a5" }),               "ask",    "none",   "none",   "a5"],
    [out({ decision: "deny", reason: "r6" }),                       "deny",   "none",   "deny",   "r6"], // Gemini CLI, Antigravity, Junie
    [out({ decision: "block", reason: "r7" }),                      "deny",   "none",   "deny",   "r7"], // Devin JSON form
    [out({ decision: "force_ask", reason: "r8" }),                  "ask",    "none",   "ask",    "r8"], // Antigravity
    [out({ decision: "allow" }),                                    "allow",  "none",   "allow",  ""],
    [out({ cancel: true, errorMessage: "r9" }),                     "deny",   "none",   "deny",   "r9"], // Cline
    [out({ cancel: true }, 2, "x"),                                 "deny",   "deny",   "failed", "x"],
    [out({ cancel: false }),                                        "none",   "none",   "none",   ""],
    [out({}),                                                       "none",   "none",   "none",   ""],
    [out([1]),                                                      "none",   "none",   "none",   ""],
  ];
  for (const [r, both, exit, json, reason] of cases) {
    const what = r.stdout || `(exit ${r.exitCode})`;
    assert.deepEqual({ both: verdict(r, "both"), exit: verdict(r, "exit"), json: verdict(r, "json") }, { both, exit, json }, `verdict of ${what} (exit ${r.exitCode})`);
    assert.equal(reasonOf(r), reason, `reason of ${what}`);
  }
  assert.throws(() => verdict(exit2, "stdout"), /unknown decision channel/);
  assert.throws(() => verdict(exit2), /unknown decision channel/);
});

// Graded per AGENT, not per channel: each agent reads ONE documented decision field. Was: every "both" agent was
// graded with the union of all agents' keys (hookSpecificOutput.permissionDecision ?? permissionDecision ??
// permission ?? decision), so an adapter that wrote ANOTHER agent's key (Claude's hookSpecificOutput to Cursor,
// which reads only `permission`) still graded "deny" while the real agent saw no decision and ran the tool.
// The table is pinned here: every non-planned adapter, its channel, and the exact field.
test("DECISION_KEYS: the one decision field each supported agent reads, pinned per adapter", () => {
  const expected = {
    "claude-code": "hookSpecificOutput.permissionDecision", codex: "hookSpecificOutput.permissionDecision",
    cursor: "permission", copilot: "permissionDecision", "gemini-cli": "decision", antigravity: "decision",
    devin: "decision", windsurf: null, droid: "hookSpecificOutput.permissionDecision", junie: "decision",
    auggie: "hookSpecificOutput.permissionDecision", kiro: null, cline: "cancel",
  };
  assert.deepEqual({ ...DECISION_KEYS }, expected);
  for (const a of active) {
    assert.ok(Object.prototype.hasOwnProperty.call(DECISION_KEYS, a.id), `${a.id} has no DECISION_KEYS entry`);
    assert.equal(DECISION_KEYS[a.id] === null, a.caps.approval.channel === "exit", `${a.id}: only an exit-code agent reads no stdout field`);
  }
  assert.throws(() => verdict({ stdout: "{}", stderr: "", exitCode: 0 }, "both", "zz-unknown"), /no decision field for agent 'zz-unknown'/);
});

test("verdict(r, channel, id): a decision under ANOTHER agent's key is no decision for this agent", () => {
  const out = (o, exitCode = 0, stderr = "") => ({ stdout: JSON.stringify(o), stderr, exitCode });
  const fields = {
    "hookSpecificOutput.permissionDecision": { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "r" } },
    permissionDecision: { permissionDecision: "deny", permissionDecisionReason: "r" },
    permission: { permission: "deny", user_message: "r" },
    decision: { decision: "deny", reason: "r" },
    cancel: { cancel: true, errorMessage: "r" },
  };
  for (const a of active) {
    const own = DECISION_KEYS[a.id];
    const channel = a.caps.approval.channel;
    if (own === null) continue; // exit-code agents: stdout is never read (graded by the channel cases above)
    const foreign = Object.assign({}, ...Object.entries(fields).filter(([k]) => k !== own).map(([, v]) => v));
    assert.equal(verdict(out(foreign), channel, a.id), "none", `${a.id} reads only ${own}: ${JSON.stringify(foreign)}`);
    assert.equal(verdict(out({ ...foreign, ...fields[own] }), channel, a.id), "deny", `${a.id}: its own ${own}`);
    assert.equal(verdict(out(fields[own], 2, "r\n"), channel, a.id), channel === "json" ? "failed" : "deny", `${a.id}: exit 2`);
  }
  // The field's own values: Devin's "block", Antigravity's "force_ask", Cline's cancel:false.
  assert.equal(verdict(out({ decision: "block" }), "both", "devin"), "deny");
  assert.equal(verdict(out({ decision: "force_ask" }), "json", "antigravity"), "ask");
  assert.equal(verdict(out({ cancel: false }), "json", "cline"), "none");
  assert.equal(verdict(out({ decision: "allow" }), "json", "gemini-cli"), "allow");
  assert.equal(verdict(out({ hookSpecificOutput: "deny" }), "both", "claude-code"), "none", "a nested field under a non-object");
});

test("wiredGateTimeouts: finds each gate handler's timeout (own or enclosing entry), null when it has none", () => {
  assert.deepEqual(wiredGateTimeouts({ A: [{ hooks: [{ command: "x hook approval", timeout: 30 }] }], B: [{ bash: "x hook approval", timeoutSec: 60 }] }), [30, 60]);
  assert.deepEqual(wiredGateTimeouts({ K: [{ action: { command: "x hook approval" }, timeout: 30 }], W: [{ command: "x hook approval" }] }), [30, null]);
  assert.deepEqual(wiredGateTimeouts({ C: "x hook approval", P: [{ command: "x hook prompt", timeout: 5 }] }), []);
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

test("no adapter imports another adapter (shared readers live in core modules such as apply-patch.mjs)", () => {
  for (const f of readdirSync(HERE).filter((x) => /^agent-[a-z0-9-]+\.mjs$/.test(x) && x !== "agent-registry.mjs")) {
    const src = readFileSync(join(HERE, f), "utf8");
    const imports = [...src.matchAll(/^import[^;]*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
    assert.deepEqual(imports.filter((m) => /(^|\/)agent-[a-z0-9-]+\.mjs$/.test(m)), [], `${f} imports another adapter`);
  }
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
    if ("eventName" in a) assert.equal(typeof a.eventName, "function", "optional eventName(payload) names an unflagged capture");
    assert.equal(typeof a.docs?.coverage, "string");
    assert.ok(a.docs.coverage.trim());
    assert.ok(Array.isArray(a.docs.limits));
    if (a.status === "planned") assert.equal(a.caps.approval, null, "a planned adapter claims no gate");
    else {
      assert.equal(typeof a.caps.approval?.ask, "boolean", "a non-planned adapter must declare its approval caps");
      assert.equal(typeof a.caps.approval?.updatedInput, "boolean");
      assert.ok(CHANNELS.includes(a.caps.approval.channel), `caps.approval.channel ${a.caps.approval.channel} ∈ ${CHANNELS}`);
      assert.equal(a.caps.approval.channel, EXPECTED_CHANNEL[a.id], "how this agent reads a gate result (vendor research)");
      assert.ok(Number.isInteger(a.caps.approval.timeoutMs) && a.caps.approval.timeoutMs >= 5000, `caps.approval.timeoutMs ${a.caps.approval.timeoutMs}`);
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

  if (a.status !== "planned") {
    // Read-only parity with Claude Code (whose gate matcher never sends Read/Grep/Glob/LS/NotebookRead): a native
    // read tool the adapter KNOWS is allowed by the gate without a policy call. Each declared name must map to one of
    // those canonical tools; Claude Code and Codex declare none (their gate never sees a read — Claude's bytes stay).
    test(`[${a.id}] caps.approval.readOnly lists only native tools that map to a read-only canonical tool`, () => {
      const names = a.caps.approval.readOnly;
      if (a.id === "claude-code" || a.id === "codex") { assert.equal(names, undefined); return; }
      assert.ok(Array.isArray(names) && Object.isFrozen(names) && names.length > 0, "a frozen, non-empty list");
      const sample = { file_path: "/w/a.txt", path: "/w/a.txt", paths: ["/w/a.txt"], files: [{ path: "/w/a.txt" }], pattern: "x", query: "x", regex: "x", dir_path: "/w", command: "view", AbsolutePath: "/w/a.txt", operations: [{ mode: "Line", path: "/w/a.txt" }], tool_info: { file_path: "/w/a.txt" } };
      for (const n of names) {
        assert.ok(typeof n === "string" && n.trim() === n && n, `${JSON.stringify(n)}: a non-empty tool name`);
        assert.ok(READ_ONLY.has(a.toCanonical(n, sample).toolName), `${n} → ${a.toCanonical(n, sample).toolName} is not a read-only tool`);
      }
    });

    // The fast path keys on the RAW name, so no input may turn a declared read into a non-read: whatever the shape
    // (missing, null, a string, a number, a list, empty), it never throws and stays a read-only tool. An adapter may
    // flag the odd shape (a problem → the gate evaluates it); without one it is allowed as a read, like Claude Code's.
    if (a.caps.approval.readOnly) {
      test(`[${a.id}] a declared read-only name stays read-only whatever its input shape`, () => {
        for (const n of a.caps.approval.readOnly) {
          for (const input of [undefined, null, "a.txt", 42, [], {}]) {
            const c = a.toCanonical(n, input);
            assert.ok(READ_ONLY.has(c.toolName), `${n}(${JSON.stringify(input)}) → ${c.toolName}`);
            assert.ok(c.problem === undefined || (typeof c.problem === "string" && c.problem.trim()), `${n}: a problem is a non-empty string`);
          }
        }
      });
    }

    test(`[${a.id}] caps.approval.timeoutMs is the gate timeout its wiring sets (the watchdog's budget)`, () => {
      const wired = wiredGateTimeouts(a.wirePlan({ command: (h) => `cagis hook ${h} --agent ${a.id}` }).hooks).filter((t) => t !== null);
      if (!wired.length) {
        assert.ok(a.id in UNWIRED_TIMEOUT_MS, "an adapter that wires no gate timeout needs a pinned, documented budget");
        assert.equal(a.caps.approval.timeoutMs, UNWIRED_TIMEOUT_MS[a.id]);
        return;
      }
      for (const t of wired) assert.equal(t * (WIRED_TIMEOUT_UNIT_MS[a.id] ?? 1000), a.caps.approval.timeoutMs, `wired ${t}`);
    });
  }
}

// ---- the gate rules (non-planned adapters only) ----------------------------------------------------

for (const a of active) {
  const caps = a.caps.approval;
  const ui = { command: "real-value" };

  test(`[${a.id}] gate: deny renders as an enforced deny with a non-empty reason`, () => {
    const r = a.render("approval", degradeApproval({ decision: "deny", reason: "CAGIS: blocked by policy." }, caps));
    assert.equal(verdict(r, caps.channel, a.id), "deny");
    assert.ok(reasonOf(r), "deny reason must be non-empty");
  });

  test(`[${a.id}] gate: ask is never an allow — an ask when supported, otherwise an enforced deny`, () => {
    const r = a.render("approval", degradeApproval({ decision: "ask", reason: "CAGIS: approve?", updatedInput: ui }, caps));
    assert.equal(verdict(r, caps.channel, a.id), caps.ask ? "ask" : "deny");
    assert.doesNotMatch(r.stdout, /real-value/, "no updatedInput on a non-allow");
  });

  test(`[${a.id}] gate: allow is never rendered as a deny/failure; updatedInput only when supported`, () => {
    const r = a.render("approval", degradeApproval({ decision: "allow", reason: "ok", updatedInput: ui }, caps));
    assert.ok(["allow", "none"].includes(verdict(r, caps.channel, a.id)), `allow rendered as ${verdict(r, caps.channel, a.id)}`);
    if (!caps.updatedInput) assert.doesNotMatch(r.stdout, /real-value/);
  });
}

for (const a of all.filter((x) => x.status === "planned")) {
  test(`[${a.id}] planned: the stub never renders an approval as allow`, () => {
    // a planned stub renders the dual-form deny: graded the way the exit-code and dual-reading agents read it
    for (const decision of ["allow", "ask", "deny"]) for (const ch of ["both", "exit"]) assert.equal(verdict(a.render("approval", { decision, reason: "r" }), ch), "deny");
  });
}

// The registry ships no planned adapter today, so every `status === "planned"` case above ran over an empty list.
// The planned contract must still be exercised: a synthetic stub from plannedAdapter() is one of the adapters.
test("the planned-adapter contract cases are not vacuous (a plannedAdapter() stub is among the adapters tested)", () => {
  const planned = all.filter((a) => a.status === "planned");
  assert.ok(planned.length > 0, "no planned adapter is tested: the planned branches above ran over an empty list");
  for (const a of planned) assert.ok(!AGENT_IDS.includes(a.id) || ADAPTERS[a.id] === a, `${a.id}: a test stub never shadows a registered adapter`);
});

// ---- sniff isolation (permanent; ported from the integration review's cross-adapter probe) ----------------
// A sniff identifies a CAGIS hook that reached an agent WITHOUT --agent. It must never claim another agent's payload
// or a Claude Code one: the caller would then be answered in the wrong protocol (for some agents, a silent allow).
// Corpus: every agent fixture (owned by its directory's adapter), every Claude Code payload of the claude-hooks
// snapshot cases, genuine Claude Code payloads per the hooks reference, and Claude-shaped look-alikes built to hit
// the loosest sniff signals (a "___" tool name, an ISO timestamp, a Droid-ish tool name).
function sniffCorpus() {
  const corpus = [];
  const FIX = join(HERE, "fixtures", "agents");
  for (const owner of readdirSync(FIX).filter((d) => !d.includes("."))) {
    for (const f of readdirSync(join(FIX, owner)).filter((x) => x.endsWith(".json"))) {
      corpus.push({ owner, src: `${owner}/${f}`, payload: JSON.parse(readFileSync(join(FIX, owner, f), "utf8")) });
    }
  }
  for (const c of CLAUDE_CASES) if (isPlainObject(c.stdin)) corpus.push({ owner: "claude-code", src: `claude-hooks case ${c.name}`, payload: c.stdin });
  const C = { session_id: "abc-123", transcript_path: "/Users/u/.claude/projects/p/abc-123.jsonl", cwd: "/Users/u/p", permission_mode: "default" };
  const genuine = [
    { ...C, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls", description: "list" }, tool_use_id: "toolu_01" },
    { ...C, hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: "/Users/u/p/a.txt", content: "x" }, tool_use_id: "toolu_02" },
    { ...C, hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: "/Users/u/p/a.txt", old_string: "a", new_string: "b" }, tool_use_id: "toolu_03" },
    { ...C, hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "/Users/u/p/a.txt" }, tool_use_id: "toolu_04" },
    { ...C, hook_event_name: "PreToolUse", tool_name: "WebFetch", tool_input: { url: "https://x.example", prompt: "sum" }, tool_use_id: "toolu_05" },
    { ...C, hook_event_name: "PreToolUse", tool_name: "Task", tool_input: { description: "d", prompt: "p", subagent_type: "general-purpose" }, tool_use_id: "toolu_06" },
    { ...C, hook_event_name: "PreToolUse", tool_name: "mcp__github__create_issue", tool_input: { title: "t" }, tool_use_id: "toolu_07" },
    { ...C, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "ls" }, tool_response: { stdout: "a", stderr: "", interrupted: false, isImage: false }, tool_use_id: "toolu_01" },
    { ...C, hook_event_name: "UserPromptSubmit", prompt: "hello" },
    { ...C, hook_event_name: "SessionStart", source: "startup", model: "claude-opus-4-7" },
    { ...C, hook_event_name: "SessionEnd", reason: "exit" },
    { ...C, hook_event_name: "Stop", stop_hook_active: false },
    { ...C, hook_event_name: "SubagentStop", stop_hook_active: false },
    { ...C, hook_event_name: "Notification", message: "m" },
    { ...C, hook_event_name: "PreCompact", trigger: "auto", custom_instructions: "" },
    { ...C, permission_mode: "acceptEdits", prompt_id: "p-1", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_08" },
    { ...C, permission_mode: "plan", prompt_id: "p-1", hook_event_name: "UserPromptSubmit", prompt: "x" },
    { ...C, permission_mode: "bypassPermissions", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } },
    { tool_name: "Bash", tool_input: { command: "ls" } },
    { session_id: "s", tool_name: "Write", tool_input: { file_path: "/w/a", content: "x" } },
    // look-alikes: Claude Code payloads carrying the loosest signals other sniffs use
    { ...C, hook_event_name: "PreToolUse", tool_name: "github___create_issue", tool_input: {}, tool_use_id: "toolu_09" },
    { tool_name: "my___tool", tool_input: {} },
    { ...C, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_10", timestamp: "2026-12-21T10:00:00.000Z" },
    { session_id: "s", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_11", timestamp: "2026-12-21T10:00:00.000Z" },
    { session_id: "s", hook_event_name: "UserPromptSubmit", prompt: "x", prompt_id: "p", timestamp: "2026-12-21T10:00:00.000Z", cwd: "/w" },
  ];
  genuine.forEach((p, i) => corpus.push({ owner: "claude-code", src: `claude genuine #${i} ${p.hook_event_name ?? ""} ${p.tool_name ?? ""}`.trim(), payload: p }));
  return corpus;
}
const SNIFF_CORPUS = sniffCorpus();

test("sniff isolation: every adapter's sniff is false (and never throws) on every OTHER agent's fixture and every Claude Code payload", () => {
  const sniffers = all.filter((a) => typeof a.sniff === "function");
  assert.ok(sniffers.length >= 8, "the sniffing adapters are covered");
  assert.ok(SNIFF_CORPUS.length > 300, `the corpus is the full fixture set (${SNIFF_CORPUS.length})`);
  const owners = new Set(SNIFF_CORPUS.map((c) => c.owner));
  for (const id of owners) assert.ok(AGENT_IDS.includes(id), `fixture directory ${id} names a registered adapter`);
  const foreign = [];
  for (const a of sniffers) {
    for (const c of SNIFF_CORPUS) {
      if (c.owner === a.id) continue;
      let hit;
      try { hit = a.sniff(c.payload); } catch (e) { hit = `threw ${e?.message}`; }
      if (hit !== false) foreign.push(`${a.id}.sniff → ${JSON.stringify(hit)} on ${c.src}`);
    }
  }
  assert.deepEqual(foreign, []);
});

test("sniff isolation: with no --agent and no env, a payload resolves to its own agent or to Claude Code — never a third agent", () => {
  const wrong = [];
  for (const c of SNIFF_CORPUS) {
    const r = resolveAgent({ args: [], env: {}, payload: c.payload });
    if (c.owner === "claude-code" ? r.id !== "claude-code" : r.id !== c.owner && r.id !== "claude-code") wrong.push(`${c.src} → ${r.id} (via ${r.via})`);
  }
  assert.deepEqual(wrong, []);
});

// Every best-effort hook ends with adapter.render(hook, {}) once the agent is known (hook-io exitNoOp / noOpAnswer).
// That answer must be a no-objection: never a throw, exit 0, nothing on stderr, and stdout either empty (Claude Code:
// its bytes never change) or ONE JSON object the agent reads as "nothing to say".
test("render(<best-effort hook>, {}) is every adapter's no-objection answer: exit 0, no stderr, empty or one JSON object", () => {
  for (const a of all.filter((x) => typeof x.render === "function")) {
    for (const hook of ["prompt", "output", "usage", "session-end", "inventory"]) {
      const out = a.render(hook, {});
      assert.equal(out.exitCode, 0, `${a.id} ${hook}`);
      assert.equal(out.stderr, "", `${a.id} ${hook}`);
      if (out.stdout !== "") assert.ok(isPlainObject(JSON.parse(out.stdout)), `${a.id} ${hook}: ${out.stdout}`);
    }
  }
  assert.deepEqual(ADAPTERS["claude-code"].render("prompt", {}), { stdout: "", stderr: "", exitCode: 0 }, "Claude Code's no-op prints nothing");
  assert.equal(ADAPTERS.antigravity.render("usage", {}).stdout, "{}");
});

test("eventName (optional) never throws on odd input and returns a string or undefined", () => {
  const named = all.filter((a) => "eventName" in a);
  assert.ok(named.some((a) => a.id === "windsurf"), "Windsurf names its captures from agent_action_name");
  for (const a of named) for (const payload of ODD_PAYLOADS) {
    const n = a.eventName(payload);
    assert.ok(n === undefined || typeof n === "string", `${a.id}: ${JSON.stringify(n)}`);
  }
});

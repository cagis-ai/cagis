// agent-codex.mjs — the OpenAI Codex adapter, reproducing TODAY's behaviour (DESIGN §3 lands in slice 2).
// Codex sends Claude-shaped hook payloads (session_id, cwd, tool_name, tool_input{command}) and honours only
// a deny from this gate: ask degrades to deny and updatedInput is never sent. Output is the same PreToolUse
// JSON the gate has always printed. Wiring delegates to codex-wire.mjs. Pure module: nothing runs at import.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { claudeShapedEvent, claudeStyleApproval, passThrough, parseJsonSafe, readTextSafe } from "./adapter-kit.mjs";
import { wireCodex, codexHooksEnabledInToml } from "./codex-wire.mjs";

const ID = "codex";

function toCanonical(rawName, rawInput) {
  return { toolName: rawName ? String(rawName) : "unknown", toolInput: rawInput || {} };
}

function render(hook, result) {
  if (hook === "approval") return claudeStyleApproval(result || {});
  return passThrough(); // only the approval gate is wired for Codex today
}

// The entry codex-wire.mjs merges into ~/.codex/hooks.json today.
function wirePlan({ command }) {
  return {
    files: [{ path: "~/.codex/config.toml", kind: "toml" }, { path: "~/.codex/hooks.json", kind: "json" }],
    hooks: { PreToolUse: [{ matcher: "^Bash$", hooks: [{ type: "command", command: command("approval"), timeout: 30 }] }] },
  };
}

// Today's wiring (codex-wire.mjs builds its own `CAGIS_SOURCE=codex …` command). Throws on an unfixable
// config (e.g. [[features]] or an invalid hooks.json) before writing either file.
function wire({ home = homedir(), cliDir, binaryPath = null } = {}) {
  const r = wireCodex({ home, cliDir: cliDir || join(home, ".cagis", "cli"), binaryPath });
  return { files: [r.cfgPath, r.hooksPath], changed: r.changedConfig || r.changedHooks, command: r.command };
}

// Today's `cagis agents` semantics: installed = ~/.codex exists; governed = codex_hooks enabled under
// [features] AND hooks.json references the CAGIS gate.
function detect({ home = homedir(), readText = readTextSafe, exists = existsSync } = {}) {
  const installed = Boolean(exists(join(home, ".codex")));
  const hooks = parseJsonSafe(readText(join(home, ".codex", "hooks.json")), {});
  const enabled = codexHooksEnabledInToml(readText(join(home, ".codex", "config.toml")));
  const viaHooks = /cagis|CAGIS_SOURCE=codex|claude-approval-hook/i.test(JSON.stringify(hooks));
  const governed = installed && enabled && viaHooks;
  return { installed, governed, via: governed ? "hooks.json" : null, problems: [] };
}

export default Object.freeze({
  id: ID,
  label: "Codex",
  status: "stable",
  caps: Object.freeze({
    approval: Object.freeze({ ask: false, updatedInput: false }), // deny-only harness
    prompt: null,
    output: null,
  }),
  toCanonical,
  parse: (hook, payload) => claudeShapedEvent(ID, hook, payload, toCanonical),
  render,
  wirePlan,
  wire,
  unwire: () => { throw new Error("cagis: unwiring Codex is not yet supported — remove the CAGIS entry from ~/.codex/hooks.json by hand."); },
  detect,
  docs: Object.freeze({
    coverage: "PreToolUse gate on Bash (deny-only: an approval CAGIS cannot prompt for is blocked).",
    limits: Object.freeze(["ask is enforced as deny", "detokenized input cannot be re-injected", "only the Bash tool is gated today"]),
    minVersion: "0.117",
    capture: "",
  }),
});

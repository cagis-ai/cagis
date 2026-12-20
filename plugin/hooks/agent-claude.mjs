// agent-claude.mjs — the Claude Code adapter (CLI + desktop). Claude Code's tool names ARE the canonical
// CAGIS tool contract (DESIGN §1), so parsing is the identity and the approval render is the gate's
// historical PreToolUse JSON, byte-for-byte. Pure module: nothing runs at import time.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { claudeShapedEvent, claudeStyleApproval, passThrough, parseJsonSafe, readTextSafe } from "./adapter-kit.mjs";

const ID = "claude-code";

// The hooks CAGIS wires into ~/.claude/settings.json: event → (matcher) → hook verb + timeout. Must stay
// identical to buildHooksConfig() in cagis.mjs (agent-claude.test.mjs pins the parity) until the install
// slice makes this table the single source.
export const CLAUDE_HOOK_PLAN = Object.freeze([
  Object.freeze({ event: "UserPromptSubmit", hook: "prompt", timeout: 15 }),
  Object.freeze({ event: "PreToolUse", matcher: "Bash|Write|Edit|MultiEdit|NotebookEdit|WebFetch|Task|mcp__.*", hook: "approval", timeout: 30 }),
  Object.freeze({ event: "PostToolUse", matcher: "Bash|Read|WebFetch|Grep|Glob|NotebookRead|Task|mcp__.*", hook: "output", timeout: 30 }),
  Object.freeze({ event: "PostToolUse", matcher: "Task|Skill|mcp__.*", hook: "usage", timeout: 10 }),
  Object.freeze({ event: "SessionStart", hook: "inventory", timeout: 15 }),
  Object.freeze({ event: "SessionEnd", hook: "session-end", timeout: 10 }),
  Object.freeze({ event: "Stop", hook: "forensic", timeout: 10 }),
]);

function toCanonical(rawName, rawInput) {
  return { toolName: rawName ? String(rawName) : "unknown", toolInput: rawInput || {} };
}

function render(hook, result) {
  if (hook === "approval") return claudeStyleApproval(result || {});
  // prompt / output / … keep rendering inside their own hook modules until those hooks move onto the
  // adapter layer; until then the adapter answers "no objection" for them.
  return passThrough();
}

function wirePlan({ command }) {
  const hooks = {};
  for (const h of CLAUDE_HOOK_PLAN) {
    const entry = h.matcher ? { matcher: h.matcher } : {};
    entry.hooks = [{ type: "command", command: command(h.hook), timeout: h.timeout }];
    (hooks[h.event] ||= []).push(entry);
  }
  return { files: [{ path: "~/.claude/settings.json", kind: "json" }], hooks };
}

// Today's `cagis agents` semantics: governed when settings.json hooks reference CAGIS or the cagis plugin
// is enabled. (The install slice tightens "governed" to "a PreToolUse gate on the shell tool".)
function detect({ home = homedir(), readText = readTextSafe, exists = existsSync } = {}) {
  const installed = Boolean(exists(join(home, ".claude")));
  const settings = parseJsonSafe(readText(join(home, ".claude", "settings.json")), {});
  const plugins = parseJsonSafe(readText(join(home, ".claude", "plugins", "installed_plugins.json")), {});
  const pluginPresent = Object.keys(plugins?.plugins || {}).some((k) => /cagis/i.test(k));
  const viaHooks = /cagis|claude-approval-hook/i.test(JSON.stringify(settings?.hooks || {}));
  const pluginEnabled = pluginPresent && (settings?.enabledPlugins || {})["cagis@cagis"] !== false;
  const governed = installed && (viaHooks || pluginEnabled);
  return { installed, governed, via: governed ? (viaHooks ? "settings.json hooks" : "plugin") : null, problems: [] };
}

export default Object.freeze({
  id: ID,
  label: "Claude Code",
  status: "stable",
  caps: Object.freeze({
    approval: Object.freeze({ ask: true, updatedInput: true }), // native permission prompt + input rewrite
    prompt: Object.freeze({ block: true }),
    output: Object.freeze({ rewrite: true }),
  }),
  toCanonical,
  parse: (hook, payload) => claudeShapedEvent(ID, hook, payload, toCanonical),
  render,
  wirePlan,
  wire: () => { throw new Error("cagis: Claude Code is wired by `cagis install` (~/.claude/settings.json); it is not routed through the adapter yet."); },
  unwire: () => { throw new Error("cagis: unwiring Claude Code is not yet supported — remove the CAGIS entries from ~/.claude/settings.json by hand."); },
  detect,
  docs: Object.freeze({
    coverage: "PreToolUse gate (Bash, Write, Edit, MultiEdit, NotebookEdit, WebFetch, Task, MCP) with ask + input rewrite; prompt and output DLP; inventory; forensic capture.",
    limits: Object.freeze(["plugin-provided hooks do not run in the desktop app — `cagis install` wires ~/.claude/settings.json instead"]),
    minVersion: "2.1.121 (tool-output rewrite)",
    capture: "",
  }),
});

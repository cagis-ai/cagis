// Test oracle: what an agent does with a rendered gate result {stdout, stderr, exitCode}, graded the way THAT
// agent reads hook results — its adapter's caps.approval.channel (from the verified vendor research):
//
//   "both"  exit 2 = a block, with the reason on stderr (stdout ignored); exit 0 = the JSON on stdout decides
//           (empty = no decision); any other exit = a failed hook. Claude Code, Codex, Cursor, Copilot, Devin,
//           Droid, Junie, Auggie.
//   "exit"  exit 2 + stderr = a block; exit 0 = no decision (stdout is never read); anything else = failed.
//           Windsurf (Cascade), Kiro.
//   "json"  only exit 0 + ONE JSON object on stdout counts, read from its TOP-LEVEL `decision` / `cancel`; any
//           other exit code is a failed (fail-open) hook. Antigravity (a non-zero exit, 2 included, fails open),
//           Cline (only {"cancel":true} blocks), Gemini CLI (graded strictly: its exit-2 fallback is not relied on,
//           and Claude's nested hookSpecificOutput is not a decision there).
//
// verdict → "deny" | "ask" | "allow" | "none" (no decision: the agent's own default) | "failed" (the agent treats
// the hook as broken — fail OPEN for most). Used by agent-contract.test.mjs and gate-protocol.test.mjs.

export const CHANNELS = Object.freeze(["json", "exit", "both"]);

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function decisionOf(o, channel) {
  if (!isObj(o)) return "none";
  if (o.cancel === true) return "deny"; // Cline: {cancel:true} blocks (and ends the task)
  // "json" agents read only the top-level decision; "both" agents read their own documented key —
  // Claude-style hookSpecificOutput · Copilot top-level permissionDecision · Cursor permission · decision (Devin, Junie)
  const d = channel === "json" ? o.decision : o.hookSpecificOutput?.permissionDecision ?? o.permissionDecision ?? o.permission ?? o.decision;
  if (d === "deny" || d === "block") return "deny";
  if (d === "ask" || d === "force_ask") return "ask";
  if (d === "allow" || d === "approve") return "allow";
  return "none";
}

export function verdict(r, channel) {
  if (!CHANNELS.includes(channel)) throw new Error(`unknown decision channel ${JSON.stringify(channel)}`);
  const code = r?.exitCode;
  if (channel !== "json" && code === 2) return String(r.stderr ?? "").trim() ? "deny" : "failed";
  if (code !== 0) return "failed";
  if (channel === "exit") return "none";
  const text = String(r.stdout ?? "");
  if (!text.trim()) return "none";
  let o;
  try { o = JSON.parse(text); } catch { return "failed"; }
  return decisionOf(o, channel);
}

// The reason an agent shows for a result: the JSON's reason field, else stderr.
export function reasonOf(r) {
  try {
    const o = JSON.parse(r.stdout);
    const v = o?.hookSpecificOutput?.permissionDecisionReason ?? o?.permissionDecisionReason ?? o?.reason ?? o?.user_message ?? o?.agent_message ?? o?.errorMessage;
    if (typeof v === "string" && v.trim()) return v.trim();
  } catch { /* not JSON: stderr below */ }
  return String(r?.stderr ?? "").trim();
}

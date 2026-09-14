// Tool-failure detection for the PostToolUse hook. Conservative by design: it only reports a failure when
// the tool result CLEARLY signals an error, so the Coach's "repeated errors on X" nudge is built on
// high-confidence signal, not guesswork. It reads only booleans/flags — never the error text — keeping the
// beacon metadata-only (zero privacy cost). Under-counting a fuzzy failure is fine; a false positive is not.
export function isToolError(payload) {
  if (!payload || typeof payload !== "object") return false;
  if (payload.is_error === true) return true; // some hosts surface it at the top level
  const r = payload.tool_response ?? payload.tool_output;
  if (!r || typeof r !== "object") return false;
  if (r.is_error === true || r.isError === true) return true;          // Bash / generic / MCP
  if (typeof r.error === "string" && r.error.trim()) return true;       // { error: "..." }
  // Claude Code tool results can be an array of content blocks, any of which may be flagged in error.
  if (Array.isArray(r.content) && r.content.some((c) => c && c.is_error === true)) return true;
  return false;
}

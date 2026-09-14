import { test } from "node:test";
import assert from "node:assert/strict";
import { isToolError } from "./tool-outcome.mjs";

// isToolError classifies a PostToolUse payload as a clear failure or not. Conservative: only high-confidence
// error flags count (never the error text), so the Coach failure nudge isn't built on guesswork.
test("detects clear failures across the shapes Claude Code emits", () => {
  assert.equal(isToolError({ is_error: true }), true, "top-level is_error");
  assert.equal(isToolError({ tool_response: { is_error: true } }), true, "tool_response.is_error (Bash/generic)");
  assert.equal(isToolError({ tool_response: { isError: true } }), true, "tool_response.isError (MCP)");
  assert.equal(isToolError({ tool_response: { error: "command not found" } }), true, "{ error: string }");
  assert.equal(isToolError({ tool_output: { is_error: true } }), true, "tool_output alias");
  assert.equal(isToolError({ tool_response: { content: [{ type: "text" }, { is_error: true }] } }), true, "content block flagged in error");
});

test("does NOT flag successes or ambiguous results (no false positives)", () => {
  assert.equal(isToolError({ tool_response: { stdout: "ok", is_error: false } }), false, "explicit success");
  assert.equal(isToolError({ tool_response: "some stdout text" }), false, "plain string result");
  assert.equal(isToolError({ tool_response: { error: "" } }), false, "empty error string is not a failure");
  assert.equal(isToolError({ tool_response: { content: [{ type: "text", text: "done" }] } }), false, "content with no error flag");
  assert.equal(isToolError({}), false, "no result");
  assert.equal(isToolError(null), false, "null payload");
  assert.equal(isToolError("nope"), false, "non-object payload");
});

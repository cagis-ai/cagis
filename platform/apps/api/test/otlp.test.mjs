// Unit tests for the OTLP source/body classifiers (run on `node --test` against compiled dist/).
// These bound what "Capture = All" retains: real Anthropic API request/response BODIES only, never the
// flood of other Claude Code telemetry events (internal_error, hook_registered, user_prompt, …).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { otlpSource, isApiBody, otlpLogRecords } = require("../dist/dlp/otlp.js");

test("isApiBody: true for real API request/response bodies (by event or content)", () => {
  assert.equal(isApiBody("claude_code.api_request", ""), true);
  assert.equal(isApiBody("claude_code.api_response", ""), true);
  assert.equal(isApiBody("claude_code.api_request_body", ""), true);
  assert.equal(isApiBody("otel", '{"model":"claude","messages":[{"role":"user","content":"hi"}]}'), true); // request shape
  assert.equal(isApiBody("otel", '{"stop_reason":"end_turn","output_tokens":12}'), true);                   // response shape
});

test("isApiBody: false for Claude Code telemetry events (the flood mode=all must exclude)", () => {
  assert.equal(isApiBody("claude_code.internal_error", "AxiosError ERR_BAD_REQUEST"), false);
  assert.equal(isApiBody("claude_code.hook_registered", "PostToolUse command userSettings"), false);
  assert.equal(isApiBody("claude_code.user_prompt", "reply with just: ok"), false);   // a bare prompt is not an API body
  assert.equal(isApiBody("claude_code.tool_decision", "Bash allow"), false);
  assert.equal(isApiBody("claude_code.tool_result", "done"), false);
});

test("otlpSource: labels request/response by event or content, else otel", () => {
  assert.equal(otlpSource("claude_code.api_request", ""), "otel:request");
  assert.equal(otlpSource("claude_code.api_response", ""), "otel:response");
  assert.equal(otlpSource("otel", '{"messages":[{"role":"user"}]}'), "otel:request");
  assert.equal(otlpSource("otel", '{"stop_reason":"end_turn"}'), "otel:response");
});

test("otlpSource: user_prompt is NOT mislabeled as a request (dropped the bare 'prompt' match)", () => {
  assert.equal(otlpSource("claude_code.user_prompt", "hello"), "otel");
  assert.equal(otlpSource("claude_code.internal_error", "boom"), "otel");
  assert.equal(otlpSource("claude_code.hook_registered", "PostToolUse"), "otel");
});

test("otlpLogRecords: extracts body strings + event name from an OTLP/HTTP logs payload", () => {
  const recs = otlpLogRecords({ resourceLogs: [{ scopeLogs: [{ logRecords: [
    { eventName: "claude_code.api_request", body: { stringValue: '{"messages":[]}' } },
  ] }] }] });
  assert.equal(recs.length, 1);
  assert.equal(recs[0].event, "claude_code.api_request");
  assert.match(recs[0].text, /messages/);
});

// Usage-extraction tests — `node --test`, pure. Covers non-streaming JSON and streaming SSE,
// including events split across chunk boundaries (the fiddly bit).
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseJsonUsage, makeSseScanner, parseOpenAiUsage, makeOpenAiSseScanner } from "./usage-extract.mjs";

test("parseJsonUsage reads usage + model from a non-streaming response", () => {
  const body = JSON.stringify({
    model: "claude-3-5-sonnet-20241022",
    usage: { input_tokens: 120, output_tokens: 45, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 },
  });
  assert.deepEqual(parseJsonUsage(body), {
    model: "claude-3-5-sonnet-20241022", input_tokens: 120, output_tokens: 45, cache_read_tokens: 10, cache_write_tokens: 5,
  });
});

test("parseJsonUsage returns null on non-JSON and on error payloads", () => {
  assert.equal(parseJsonUsage("not json"), null);
  assert.equal(parseJsonUsage(JSON.stringify({ type: "error", error: {} })), null);
});

test("SSE scanner extracts input from message_start and cumulative output from message_delta", () => {
  const s = makeSseScanner();
  s.push('event: message_start\ndata: {"type":"message_start","message":{"model":"claude-opus-4-8","usage":{"input_tokens":100,"cache_read_input_tokens":8}}}\n\n');
  s.push('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":10}}\n\n');
  s.push('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":42}}\n\n');
  assert.deepEqual(s.result(), {
    model: "claude-opus-4-8", input_tokens: 100, output_tokens: 42, cache_read_tokens: 8, cache_write_tokens: 0,
  });
});

test("SSE scanner tolerates events split across chunk boundaries", () => {
  const s = makeSseScanner();
  const full = 'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-haiku-4-5","usage":{"input_tokens":50}}}\n\nevent: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":7}}\n\n';
  // feed one byte at a time — the worst-case fragmentation
  for (const ch of full) s.push(ch);
  assert.deepEqual(s.result(), {
    model: "claude-haiku-4-5", input_tokens: 50, output_tokens: 7, cache_read_tokens: 0, cache_write_tokens: 0,
  });
});

test("SSE scanner returns null before any usage-bearing event (e.g. pings only)", () => {
  const s = makeSseScanner();
  s.push('event: ping\ndata: {"type":"ping"}\n\n');
  assert.equal(s.result(), null);
});

test("parseOpenAiUsage splits cached from prompt tokens (so cost isn't double-counted)", () => {
  const body = JSON.stringify({
    model: "gpt-4o-2024-08-06",
    usage: { prompt_tokens: 100, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 40 } },
  });
  assert.deepEqual(parseOpenAiUsage(body), {
    model: "gpt-4o-2024-08-06", input_tokens: 60, output_tokens: 30, cache_read_tokens: 40, cache_write_tokens: 0,
  });
});

test("parseOpenAiUsage returns null on non-JSON and error payloads", () => {
  assert.equal(parseOpenAiUsage("nope"), null);
  assert.equal(parseOpenAiUsage(JSON.stringify({ error: { message: "x" } })), null);
});

test("OpenAI SSE scanner picks model + final-chunk usage; null if usage never arrives", () => {
  const s = makeOpenAiSseScanner();
  s.push('data: {"model":"gpt-4o-mini","choices":[{"delta":{"content":"hi"}}]}\n\n');
  s.push('data: {"model":"gpt-4o-mini","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":5}}\n\n');
  s.push("data: [DONE]\n\n");
  assert.deepEqual(s.result(), { model: "gpt-4o-mini", input_tokens: 12, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0 });

  const noUsage = makeOpenAiSseScanner();
  noUsage.push('data: {"model":"gpt-4o-mini","choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n');
  assert.equal(noUsage.result(), null);
});

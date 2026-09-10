// Tolerant OTLP/HTTP logs extractor. Pulls every string out of each log record (body +
// attributes) with a best-effort event name, so we can DLP-scan Claude Code's raw API-body
// log events (claude_code.api_request_body / api_response_body) without assuming an exact
// schema. Scanning happens on the extracted text — only metadata is ever recorded.

function anyValueStrings(v: any, out: string[]): void {
  if (v == null) return;
  if (typeof v === "string") { out.push(v); return; }
  if (typeof v.stringValue === "string") out.push(v.stringValue);
  if (v.kvlistValue?.values) for (const kv of v.kvlistValue.values) anyValueStrings(kv?.value, out);
  if (v.arrayValue?.values) for (const el of v.arrayValue.values) anyValueStrings(el, out);
}

export function otlpLogRecords(body: any): { event: string; text: string }[] {
  const out: { event: string; text: string }[] = [];
  for (const rl of Array.isArray(body?.resourceLogs) ? body.resourceLogs : [])
    for (const sl of Array.isArray(rl?.scopeLogs) ? rl.scopeLogs : [])
      for (const lr of Array.isArray(sl?.logRecords) ? sl.logRecords : []) {
        const strs: string[] = [];
        anyValueStrings(lr?.body, strs);
        let event = typeof lr?.eventName === "string" ? lr.eventName : "otel";
        for (const a of Array.isArray(lr?.attributes) ? lr.attributes : []) {
          anyValueStrings(a?.value, strs);
          const sv = a?.value?.stringValue;
          if (typeof sv === "string" && /event|name/i.test(String(a?.key || "")) && /^claude_code\./.test(sv)) event = sv;
        }
        out.push({ event, text: strs.join("\n") });
      }
  if (!out.length) { try { out.push({ event: "otel", text: JSON.stringify(body) }); } catch { /* ignore */ } }
  return out;
}

// Map an OTLP log to a short detection source label. Prefer the event name; if Claude Code's
// envelope doesn't carry a recognizable one (it often arrives generic), infer request vs response
// from the body content — request bodies carry a `messages` array, responses carry `stop_reason`.
// NOTE: matches `request`/`response` (not bare `prompt`) so a `claude_code.user_prompt` telemetry event
// isn't mislabeled as a request body — it isn't one (see isApiBody).
export function otlpSource(event: string, body?: string): string {
  if (/response/i.test(event)) return "otel:response";
  if (/request/i.test(event)) return "otel:request";
  const b = String(body || "");
  if (/"stop_reason"|"output_tokens"|"stop_sequence"/.test(b)) return "otel:response";
  if (/"messages"\s*:\s*\[/.test(b)) return "otel:request";
  return "otel";
}

// Is this OTLP log record an actual Anthropic API request/response BODY, as opposed to one of Claude Code's
// many other telemetry events (claude_code.internal_error / hook_registered / user_prompt / tool_decision /
// tool_result …)? "Capture = All" is defined as "keeps every prompt/response" — NOT every log event — so the
// forensic ingest uses this to bound mode=all retention to real bodies (a flagged record is still retained on
// its detection, whatever its type). Event name first (Claude Code tags body events api_request*/api_response*),
// then a content fallback recognizing the request (`messages` array) and response (stop_reason / output_tokens)
// shapes. Telemetry events carry neither, so they're correctly excluded.
export function isApiBody(event: string, body?: string): boolean {
  if (/api[_.]?(request|response|body)/i.test(String(event || ""))) return true;
  const b = String(body || "");
  return /"messages"\s*:\s*\[/.test(b) || /"stop_reason"|"output_tokens"|"stop_sequence"/.test(b);
}

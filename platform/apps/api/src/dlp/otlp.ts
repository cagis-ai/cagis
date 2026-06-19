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
export function otlpSource(event: string, body?: string): string {
  if (/response/i.test(event)) return "otel:response";
  if (/request|prompt/i.test(event)) return "otel:request";
  const b = String(body || "");
  if (/"stop_reason"|"output_tokens"|"stop_sequence"/.test(b)) return "otel:response";
  if (/"messages"\s*:\s*\[/.test(b)) return "otel:request";
  return "otel";
}

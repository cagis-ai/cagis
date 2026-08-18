// CAGIS LLM gateway — extract token usage from an Anthropic Messages response.
// Two shapes: non-streaming JSON (usage + model at top level) and streaming SSE
// (message_start carries input/cache tokens + model; message_delta carries the
// running output_tokens). Returns snake_case fields matching usage_events columns.

const n = (v) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : 0; };

function fromUsageObj(u, model) {
  if (!u && !model) return null;
  return {
    model: model || undefined,
    input_tokens: n(u?.input_tokens),
    output_tokens: n(u?.output_tokens),
    cache_read_tokens: n(u?.cache_read_input_tokens),
    cache_write_tokens: n(u?.cache_creation_input_tokens),
  };
}

// Parse a complete non-streaming Messages response body. Returns null on non-JSON / no usage.
export function parseJsonUsage(text) {
  let j;
  try { j = JSON.parse(text); } catch { return null; }
  if (!j || (j.type && j.type === "error")) return null;
  return fromUsageObj(j.usage, j.model);
}

// Incremental SSE scanner: feed raw chunk strings as they stream past; it tolerates events split
// across chunk boundaries (buffers partial lines). Anthropic emits `output_tokens` cumulatively on
// message_delta, so last-wins is correct. result() is null until the first usage-bearing event.
export function makeSseScanner() {
  let buf = "";
  let model;
  let inTok = 0, outTok = 0, cacheRead = 0, cacheWrite = 0, seen = false;
  return {
    push(chunk) {
      buf += String(chunk);
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        const m = line.match(/^data:\s*(.+)$/);
        if (!m) continue;
        let ev; try { ev = JSON.parse(m[1]); } catch { continue; }
        if (ev.type === "message_start" && ev.message) {
          seen = true;
          model = ev.message.model || model;
          const u = ev.message.usage || {};
          inTok = n(u.input_tokens) || inTok;
          cacheRead = n(u.cache_read_input_tokens) || cacheRead;
          cacheWrite = n(u.cache_creation_input_tokens) || cacheWrite;
          outTok = n(u.output_tokens) || outTok;
        } else if (ev.type === "message_delta" && ev.usage) {
          seen = true;
          outTok = n(ev.usage.output_tokens) || outTok; // cumulative
        }
      }
    },
    result() {
      if (!seen) return null;
      return { model, input_tokens: inTok, output_tokens: outTok, cache_read_tokens: cacheRead, cache_write_tokens: cacheWrite };
    },
  };
}

// ---- OpenAI Chat Completions shapes -------------------------------------------------------------
// OpenAI's usage.prompt_tokens INCLUDES cached tokens, so we split input vs cache_read to avoid
// double-charging (costFor prices them separately). completion_tokens = output.
function openAiUsage(u, model) {
  if (!u && !model) return null;
  const prompt = n(u?.prompt_tokens);
  const cached = n(u?.prompt_tokens_details?.cached_tokens);
  return {
    model: model || undefined,
    input_tokens: Math.max(0, prompt - cached),
    output_tokens: n(u?.completion_tokens),
    cache_read_tokens: cached,
    cache_write_tokens: 0,
  };
}

export function parseOpenAiUsage(text) {
  let j;
  try { j = JSON.parse(text); } catch { return null; }
  if (!j || j.error) return null;
  return openAiUsage(j.usage, j.model);
}

// OpenAI streaming only emits usage when the request set stream_options.include_usage:true (the
// gateway injects that). Chunks are `data: {…}` lines ending with `data: [DONE]`; model is on each
// chunk, usage on the final one. Returns null if no usage was seen (no token data to record).
export function makeOpenAiSseScanner() {
  let buf = "", model, usage = null, seen = false;
  return {
    push(chunk) {
      buf += String(chunk);
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        const m = line.match(/^data:\s*(.+)$/);
        if (!m) continue;
        const payload = m[1].trim();
        if (payload === "[DONE]") continue;
        let ev; try { ev = JSON.parse(payload); } catch { continue; }
        if (ev.model) model = ev.model;
        if (ev.usage) { usage = ev.usage; seen = true; }
      }
    },
    result() { return seen ? openAiUsage(usage, model) : null; },
  };
}

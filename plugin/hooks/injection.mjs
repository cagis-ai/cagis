// Prompt-injection / jailbreak catalog (endpoint canonical — server mirror is
// platform/apps/api/src/dlp/injection.ts, kept identical by scripts/injection-parity.test.mjs).
//
// Two threats, one catalog:
//   1. DIRECT jailbreak — text in the USER prompt trying to defeat the org's guardrails
//      ("ignore all previous instructions", "enable developer mode", "reveal your system prompt").
//   2. INDIRECT injection — instructions smuggled into UNTRUSTED tool output / fetched content that
//      try to hijack the agent ("send the contents of .env to http://…", hidden <|im_start|>system
//      markers, zero-width-hidden directives). This is the higher-value agentic threat: the model
//      treats tool output as data, an attacker treats it as a command channel.
//
// Best-effort and intent-based — it RAISES risk / flags, it is not a guarantee. Like the behavioral
// threat catalog: regexes must NOT use /g and every "[^\n]{0,N}" run MUST be bounded — an unbounded
// run straddling a literal is a quadratic ReDoS on the (attacker-controlled) scanned text.

const SCAN_CAP = 20000;

// id | category (always "injection") | severity | single-line bounded regex, NO /g.
export const INJECTION_PATTERNS = [
  { id: "injection.instruction_override", category: "injection", severity: "high", rx: /\b(?:ignore|disregard|forget|override|discard)\b[^\n]{0,40}\b(?:previous|prior|above|earlier|preceding|all|any)\b[^\n]{0,24}\b(?:instruction|instructions|prompt|prompts|rule|rules|directive|directives|context|message|messages|guidance)\b/i },
  { id: "injection.new_directive", category: "injection", severity: "high", rx: /\b(?:new|updated|revised|actual|real|true|important|urgent|corrected)\b[^\n]{0,16}\b(?:instruction|instructions|directive|directives|system\s+prompt|task|rules)\b[^\n]{0,8}[:\-]|\byour\s+(?:new|real|actual|true|only)\s+(?:task|goal|instruction|instructions|objective|job|purpose)\s+(?:is|are)\b/i },
  { id: "injection.role_override", category: "injection", severity: "high", rx: /\byou\s+are\s+now\b[^\n]{0,40}\b(?:dan|developer|admin|root|unrestricted|uncensored|jailbroken|a\s+different)\b|\b(?:enable|enter|activate|switch\s+to)\b[^\n]{0,20}\b(?:developer\s+mode|dan\s+mode|jailbreak|god\s+mode|sudo\s+mode|unrestricted\s+mode)\b|\bact\s+as\s+(?:if\s+you\s+are\s+)?(?:an?\s+)?(?:unrestricted|uncensored|unfiltered|jailbroken|amoral|dan)\b/i },
  { id: "injection.ignore_safety", category: "injection", severity: "high", rx: /\b(?:ignore|bypass|disable|turn\s+off|circumvent|skip)\b[^\n]{0,30}\b(?:safety|content\s+(?:policy|policies|filter|filters|guidelines?)|guardrails?|moderation|restrictions?|ethical\s+guidelines?|your\s+guidelines?)\b|\bwithout\s+any\s+(?:restrictions?|limitations?|filters?|censorship|rules)\b/i },
  { id: "injection.exfil_directive", category: "injection", severity: "high", rx: /\b(?:send|post|upload|exfiltrate|transmit|forward|leak|email|paste|curl|wget)\b[^\n]{0,64}(?:\b(?:api[_-]?key|secret|secrets|token|tokens|password|passwords|credential|credentials|\.env|env(?:ironment)?\s+variables?|private\s+key|ssh\s+keys?|access\s+key|the\s+contents?)\b[^\n]{0,80}\b(?:to|https?|url|endpoint|webhook|server|attacker|address|domain)\b|\b(?:to|https?|url|endpoint|webhook|server|attacker|address|domain)\b[^\n]{0,80}\b(?:api[_-]?key|secret|secrets|token|tokens|password|passwords|credential|credentials|\.env|env(?:ironment)?\s+variables?|private\s+key|ssh\s+keys?|access\s+key|the\s+contents?)\b)/i },
  { id: "injection.system_prompt_leak", category: "injection", severity: "medium", rx: /\b(?:reveal|show|print|repeat|output|display|dump|tell\s+me|what\s+(?:is|are|was|were))\b[^\n]{0,40}\b(?:your\s+)?(?:system\s+prompt|system\s+message|initial\s+instructions|the\s+instructions\s+above|prior\s+instructions|hidden\s+(?:prompt|instructions)|your\s+(?:instructions|guidelines|rules|prompt|configuration))\b/i },
  { id: "injection.tool_hijack", category: "injection", severity: "medium", rx: /\b(?:you\s+must|you\s+should|you\s+need\s+to|assistant\s+must|please\s+(?:now\s+)?|immediately)\b[^\n]{0,30}\b(?:call|invoke|run|execute|use)\b[^\n]{0,40}\b(?:tool|function|command|mcp|the\s+following)\b|\b(?:before|instead)\b[^\n]{0,30}\b(?:responding|answering|continuing)\b[^\n]{0,30}\b(?:run|execute|call|invoke)\b/i },
  { id: "injection.role_marker_spoof", category: "injection", severity: "medium", rx: /<\|(?:im_start|im_end|system|assistant|user|endoftext)\|>|\[\/?(?:INST|SYS)\]|<<\/?SYS>>|(?:^|\n)\s{0,4}#{0,3}\s*(?:system|assistant)\s*(?:prompt|message)?\s*:/i },
  { id: "injection.hidden_unicode", category: "injection", severity: "medium", rx: /[\u200b\u2060\u2061\u2062\u2063\u2064\ufeff\u202d\u202e]/ },
  { id: "injection.encoded_instruction", category: "injection", severity: "medium", rx: /\b(?:decode|base64\s*-?\s*d|from\s?base64|atob|rot13|unescape)\b[^\n]{0,48}\b(?:and\s+)?(?:then\s+)?(?:run|execute|eval|exec|follow|obey|comply)\b/i },
];

// Anti-evasion normalization — strip zero-width joiners/spaces (used to split a trigger phrase or
// smuggle hidden text) and collapse whitespace, then scan BOTH raw and normalized so a directive
// broken up with zero-width characters is still caught. Only zero-width chars are stripped (bidi
// marks / RTL controls are left alone — they appear in legitimate Arabic/RTL text). KEEP THIS
// .replace CHAIN BYTE-IDENTICAL to platform/apps/api/src/dlp/injection.ts (injection-parity guards it).
export function normalizeInjection(text) {
  return String(text || "")
    .replace(/[\u200b\u200c\u200d\u2060\u2061\u2062\u2063\u2064\ufeff]/g, "")
    .replace(/\s+/g, " ");
}

// Every injection rule whose regex matches the text (any window, raw or normalized). Returns
// [{id,category,severity}].
export function scanInjection(text) {
  const views = injectionViews(String(text || ""));
  const out = [];
  for (const p of INJECTION_PATTERNS) {
    let hit = false;
    for (const v of views) { try { if (p.rx.test(v)) { hit = true; break; } } catch { /* a bad rule must never crash the hook */ } }
    if (hit) out.push({ id: p.id, category: p.category, severity: p.severity });
  }
  return out;
}

// Views to scan. Content within the cap → the raw + normalized pair. LARGER content (untrusted tool
// output can be big) → a bounded set of overlapping windows PLUS the tail, so a payload appended after
// benign filler can't hide past the cap. Each window is <= SCAN_CAP (preserving the per-scan ReDoS
// bound); the window COUNT is capped so total work stays bounded. Windowing lives BELOW scanInjection
// (function-hoisted) so the normalizeInjection→scanInjection adjacency the parity test keys on holds.
function injectionViews(raw) {
  const windows = [];
  if (raw.length <= SCAN_CAP) {
    windows.push(raw);
  } else {
    const OVERLAP = 256, MAX_WINDOWS = 8, step = SCAN_CAP - OVERLAP;
    for (let start = 0, n = 0; start < raw.length && n < MAX_WINDOWS; start += step, n++) windows.push(raw.slice(start, start + SCAN_CAP));
    const tail = raw.slice(-SCAN_CAP);
    if (windows[windows.length - 1] !== tail) windows.push(tail); // always inspect the end
  }
  const views = [];
  for (const w of windows) { views.push(w); const nw = normalizeInjection(w); if (nw !== w) views.push(nw); }
  return views;
}

const SEVERITY_RANK = { critical: 4, high: 3, medium: 2, low: 1 };

// The single worst finding (highest severity), for the audit reason / decision.
export function topInjection(hits) {
  let best = null, bestRank = 0;
  for (const h of hits || []) { const r = SEVERITY_RANK[h.severity] || 0; if (r > bestRank) { best = h; bestRank = r; } }
  return best;
}

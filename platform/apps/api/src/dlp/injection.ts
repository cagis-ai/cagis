// Prompt-injection / jailbreak catalog (server mirror of plugin/hooks/injection.mjs — kept identical
// by scripts/injection-parity.test.mjs). See that file for the full rationale. In short:
//   1. DIRECT jailbreak — user-prompt text trying to defeat the org's guardrails.
//   2. INDIRECT injection — instructions smuggled into UNTRUSTED tool output / fetched content.
// Best-effort, intent-based, RAISES risk / flags — not a sandbox. Regexes must NOT use /g and every
// "[^\n]{0,N}" run MUST be bounded (an unbounded run straddling a literal is a quadratic ReDoS).

export type InjectionPattern = { id: string; category: string; severity: "low" | "medium" | "high" | "critical"; rx: RegExp };
export type InjectionHit = { id: string; category: string; severity: string };

const SCAN_CAP = 20000;

// id | category (always "injection") | severity | single-line bounded regex, NO /g.
export const INJECTION_PATTERNS: InjectionPattern[] = [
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

// Anti-evasion normalization — strip zero-width joiners/spaces then collapse whitespace; scan BOTH
// raw and normalized. KEEP THIS .replace CHAIN BYTE-IDENTICAL to plugin/hooks/injection.mjs.
export function normalizeInjection(text: string | undefined): string {
  return String(text || "")
    .replace(/[\u200b\u200c\u200d\u2060\u2061\u2062\u2063\u2064\ufeff]/g, "")
    .replace(/\s+/g, " ");
}

// Every injection rule whose regex matches the text (any window, raw or normalized).
export function scanInjection(text: string | undefined): InjectionHit[] {
  const views = injectionViews(String(text || ""));
  const out: InjectionHit[] = [];
  for (const p of INJECTION_PATTERNS) {
    let hit = false;
    for (const v of views) { try { if (p.rx.test(v)) { hit = true; break; } } catch { /* a bad rule must never crash the gate */ } }
    if (hit) out.push({ id: p.id, category: p.category, severity: p.severity });
  }
  return out;
}

// Views to scan. Within the cap → raw + normalized pair. LARGER content → bounded overlapping windows
// PLUS the tail, so a payload appended after benign filler can't hide past the cap. Each window is
// <= SCAN_CAP (per-scan ReDoS bound preserved); window COUNT is capped so total work stays bounded.
function injectionViews(raw: string): string[] {
  const windows: string[] = [];
  if (raw.length <= SCAN_CAP) {
    windows.push(raw);
  } else {
    const OVERLAP = 256, MAX_WINDOWS = 8, step = SCAN_CAP - OVERLAP;
    for (let start = 0, n = 0; start < raw.length && n < MAX_WINDOWS; start += step, n++) windows.push(raw.slice(start, start + SCAN_CAP));
    const tail = raw.slice(-SCAN_CAP);
    if (windows[windows.length - 1] !== tail) windows.push(tail); // always inspect the end
  }
  const views: string[] = [];
  for (const w of windows) { views.push(w); const nw = normalizeInjection(w); if (nw !== w) views.push(nw); }
  return views;
}

const SEVERITY_RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 };
export const INJECTION_SEVERITY_RANK = SEVERITY_RANK;

// The single worst finding (highest severity), for the audit reason / decision.
export function topInjection(hits: InjectionHit[] | undefined): InjectionHit | null {
  let best: InjectionHit | null = null, bestRank = 0;
  for (const h of hits || []) { const r = SEVERITY_RANK[h.severity] || 0; if (r > bestRank) { best = h; bestRank = r; } }
  return best;
}

#!/usr/bin/env node
// aireins scan — READ-ONLY retroactive scan of on-disk agent transcripts.
//
// Reconstructs the tool calls an agent ALREADY made (before/without Reins gating) from its local
// session artifacts and runs the SAME local threat + DLP detection over them — so a CISO onboarding
// a machine can answer "what has this agent already done here?". It NEVER executes anything and
// (when reporting to a server, a follow-up) would send only metadata — detector/threat ids + counts,
// never the matched values. Reuses the hook's describe()/scannableText() mappers + the shared
// threats/detectors catalogs, so a scan sees exactly what the live gate would.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { describe, scannableText } from "./claude-approval-hook-v2.mjs";
import { scanText } from "./detectors.mjs";
import { scanThreats } from "./threats.mjs";

const minTs = (a, b) => (!a ? b : !b ? a : a < b ? a : b);
const maxTs = (a, b) => (!a ? b : !b ? a : a > b ? a : b);

// Parse one Claude Code transcript (JSONL text) → tool-call findings. Pure + testable.
export function scanTranscript(text) {
  const out = { toolCalls: 0, threats: [], dlp: [], sessions: new Set(), firstTs: null, lastTs: null, cwd: null };
  for (const line of String(text || "").split("\n")) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    // `null`, numbers, strings, arrays all parse cleanly but aren't event objects — guard the
    // property accesses so one such line can't throw and drop the WHOLE transcript from the scan.
    if (!o || typeof o !== "object" || Array.isArray(o)) continue;
    if (o.sessionId) out.sessions.add(o.sessionId);
    if (o.cwd && !out.cwd) out.cwd = o.cwd;
    const content = o.message && o.message.content;
    if (!Array.isArray(content)) continue;
    for (const c of content) {
      if (!c || c.type !== "tool_use" || !c.name) continue;
      out.toolCalls++;
      out.firstTs = minTs(out.firstTs, o.timestamp);
      out.lastTs = maxTs(out.lastTs, o.timestamp);
      const input = c.input || {};
      let subject = "";
      try { subject = describe(c.name, input).subject || ""; } catch { subject = ""; }
      for (const t of scanThreats(c.name, subject)) out.threats.push({ ...t, tool: c.name, ts: o.timestamp || null });
      let scanText_ = "";
      try { scanText_ = scannableText(c.name, input); } catch { scanText_ = ""; }
      for (const h of scanText(scanText_)) out.dlp.push({ detector: h.detector, category: h.category, count: h.count, tool: c.name, ts: o.timestamp || null });
    }
  }
  return out;
}

// Roll per-transcript results into a report. Pure + testable.
export function aggregate(results) {
  const bySeverity = { critical: 0, high: 0, medium: 0, low: 0 };
  const threatCounts = new Map();   // id → { count, severity }
  const dlpCounts = new Map();      // detector → { count, category }
  let toolCalls = 0, firstTs = null, lastTs = null;
  for (const r of results) {
    toolCalls += r.toolCalls;
    firstTs = minTs(firstTs, r.firstTs);
    lastTs = maxTs(lastTs, r.lastTs);
    for (const t of r.threats) {
      bySeverity[t.severity] = (bySeverity[t.severity] || 0) + 1;
      const e = threatCounts.get(t.id) || { count: 0, severity: t.severity };
      e.count++; threatCounts.set(t.id, e);
    }
    for (const h of r.dlp) {
      const e = dlpCounts.get(h.detector) || { count: 0, category: h.category };
      e.count += h.count || 1; dlpCounts.set(h.detector, e);
    }
  }
  return { toolCalls, firstTs, lastTs, bySeverity, threats: [...threatCounts.entries()], dlp: [...dlpCounts.entries()] };
}

// --- CLI ---
// Recurse the whole project tree. Claude Code stores subagent/sidechain transcripts NESTED under
// <project>/<sessionId>/subagents/** (and .../workflows/wf_*/) — a flat listing would miss them and
// silently omit exactly the autonomous subagent activity a forensic scan most needs to surface.
export function findTranscripts(root) {
  const out = [];
  const walk = (dir, project) => {
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full, project);
      else if (e.name.endsWith(".jsonl")) out.push({ project, file: full });
    }
  };
  let projects = [];
  try { projects = readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const d of projects) if (d.isDirectory()) walk(join(root, d.name), d.name);
  return out;
}

function main() {
  const root = process.env.AIREINS_TRANSCRIPTS_DIR || join(homedir(), ".claude", "projects");
  if (!existsSync(root)) { console.log(`No Claude Code transcripts at ${root}`); return; }
  const transcripts = findTranscripts(root);
  const perProject = new Map();
  const allResults = [];
  let skipped = 0;
  for (const { project, file } of transcripts) {
    let res;
    try { res = scanTranscript(readFileSync(file, "utf8")); } catch { skipped++; continue; }
    allResults.push(res);
    const g = perProject.get(project) || [];
    g.push(res); perProject.set(project, g);
  }
  const total = aggregate(allResults);
  console.log(`Reins retroactive scan — ${transcripts.length} transcript(s) across ${perProject.size} project(s)\n`);
  for (const [project, results] of [...perProject.entries()].sort()) {
    const a = aggregate(results);
    const flagged = a.threats.length + a.dlp.length;
    if (!flagged) continue; // only surface projects with findings
    const name = project.replace(/^-/, "/").replace(/-/g, "/");
    console.log(`• ${name}  (${results.length} session(s), ${a.toolCalls} tool call(s))`);
    if (a.threats.length) console.log(`    threats: ${a.threats.map(([id, e]) => `${id}×${e.count} (${e.severity})`).join(", ")}`);
    if (a.dlp.length) console.log(`    dlp:     ${a.dlp.map(([det, e]) => `${det}×${e.count}`).join(", ")}`);
  }
  const t = total.bySeverity;
  console.log(`\nTotals: ${total.toolCalls} tool call(s) scanned — ` +
    `${t.critical + t.high + t.medium + t.low} threat hit(s) (${t.critical} critical, ${t.high} high, ${t.medium} medium), ` +
    `${total.dlp.reduce((n, [, e]) => n + e.count, 0)} DLP hit(s).`);
  if (skipped) console.log(`⚠ ${skipped} transcript(s) could not be read and were NOT scanned (report is incomplete).`);
  console.log("Read-only: nothing was executed; only your local machine saw the command contents.");
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) main();

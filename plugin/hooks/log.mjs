#!/usr/bin/env node
// log.mjs — tiny structured logger for the endpoint hooks. Appends one JSON line per event to
// ~/.aireins/logs/aireins.log, with size-based rotation. Design constraints (this runs on the
// governance hot path, once per gated tool call):
//   • SYNCHRONOUS — a hook may process.exit() immediately after; a fire-and-forget async write
//     could be dropped. A small append is sub-millisecond, negligible vs the policy network call.
//   • NEVER THROWS — logging must never affect governance or the tool. Every path is guarded.
//   • OPT-OUT — set AIREINS_LOG=0 to disable entirely (zero syscalls).
// Values are the caller's responsibility: pass DLP *metadata* (detector/count) only, never secrets.
import { appendFileSync, statSync, renameSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const ON = process.env.AIREINS_LOG !== "0";
const DIR = join(homedir(), ".aireins", "logs");
const FILE = join(DIR, "aireins.log");
const MAX_BYTES = Number(process.env.AIREINS_LOG_MAX_BYTES || 5 * 1024 * 1024);
let dirReady = false;

// level: "debug" | "info" | "warn" | "error"; event: short dotted slug; fields: extra JSON context.
export function log(level, event, fields = {}) {
  if (!ON) return;
  try {
    if (!dirReady) { mkdirSync(DIR, { recursive: true }); dirReady = true; }
    try { if (statSync(FILE).size > MAX_BYTES) renameSync(FILE, FILE + ".1"); } catch { /* no file yet / race — fine */ }
    appendFileSync(FILE, JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields }) + "\n");
  } catch { /* logging must never break the caller */ }
}

export const logPath = FILE;

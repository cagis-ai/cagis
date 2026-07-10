// Reins LLM gateway — durable usage-report spool. Metering must never be silently lost: if the
// POST to Reins /v1/llm/usage fails (control plane briefly down, network blip), the record is
// queued and retried with backoff instead of dropped. On graceful shutdown the queue is flushed to
// a 0600 file and reloaded on next start, so a deploy/restart doesn't lose billing data. The API
// dedupes on `dedupe_key`, so re-sending a record is safe (idempotent). Zero deps.
//
// Durability tiers (env AIREINS_LLM_SPOOL_PERSIST):
//   default  — records live in memory; only flushed to disk on graceful exit (SIGTERM/SIGINT).
//              Survives deploys/restarts. A hard crash (SIGKILL/OOM) with in-flight records AND a
//              simultaneously-down control plane is the one residual loss window.
//   "1"      — write-through: every enqueue also rewrites the spool file. Stronger durability at
//              the cost of holding agent tokens on disk (0600) between retries. Use where the
//              control plane is frequently unreachable and no-loss is required.
import { writeFileSync, readFileSync, existsSync, unlinkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SPOOL_DIR = process.env.AIREINS_LLM_SPOOL_DIR || tmpdir();
const SPOOL_FILE = join(SPOOL_DIR, "reins-usage-spool.jsonl");
const MAX_PENDING = Number(process.env.AIREINS_LLM_SPOOL_MAX || 10_000); // cap; oldest dropped beyond it
const DRAIN_MS = Number(process.env.AIREINS_LLM_SPOOL_DRAIN_MS || 10_000); // retry cadence
const MAX_TRIES = Number(process.env.AIREINS_LLM_SPOOL_MAX_TRIES || 500); // drop a poison record after this many failures
const PERSIST_EACH = process.env.AIREINS_LLM_SPOOL_PERSIST === "1";

// send(record) → Promise that resolves when Reins accepted the record, throws to trigger a retry.
export function createSpool(send) {
  const pending = []; // [{ record, tries }]
  let draining = false;

  function persist() {
    try {
      mkdirSync(SPOOL_DIR, { recursive: true });
      writeFileSync(SPOOL_FILE, pending.map((p) => JSON.stringify(p.record)).join("\n"), { mode: 0o600 });
    } catch (e) { console.warn(`[reins-llm-gateway] spool persist failed: ${e?.message || e}`); }
  }

  function loadOnStart() {
    try {
      if (!existsSync(SPOOL_FILE)) return;
      for (const line of readFileSync(SPOOL_FILE, "utf8").split("\n")) {
        const s = line.trim(); if (!s) continue;
        try { pending.push({ record: JSON.parse(s), tries: 0 }); } catch { /* skip corrupt line */ }
      }
      unlinkSync(SPOOL_FILE);
      if (pending.length) console.log(`[reins-llm-gateway] recovered ${pending.length} spooled usage record(s)`);
    } catch (e) { console.warn(`[reins-llm-gateway] spool load failed: ${e?.message || e}`); }
  }

  function enqueue(record) {
    pending.push({ record, tries: 0 });
    if (pending.length > MAX_PENDING) {
      const dropped = pending.splice(0, pending.length - MAX_PENDING);
      console.warn(`[reins-llm-gateway] usage spool full — dropped ${dropped.length} oldest record(s)`);
    }
    if (PERSIST_EACH) persist();
  }

  async function drain() {
    if (draining || !pending.length) return;
    draining = true;
    try {
      // FIFO. On a transient failure, stop and back off (control plane likely still down) so we
      // don't hammer it; a poison record that keeps failing is dropped after MAX_TRIES so it can't
      // block the queue forever.
      while (pending.length) {
        const item = pending[0];
        try { await send(item.record); pending.shift(); }
        catch (err) {
          // Terminal (definitive 4xx): drop and keep draining — a single poison record must not
          // head-of-line-block the shared queue for every other org.
          if (err && err.terminal) { pending.shift(); console.warn(`[reins-llm-gateway] dropping usage record — terminal ${err.message} (dedupe=${item.record?.body?.dedupe_key || "?"})`); continue; }
          item.tries++;
          if (item.tries >= MAX_TRIES) { pending.shift(); console.warn(`[reins-llm-gateway] dropping usage record after ${item.tries} attempts (dedupe=${item.record?.body?.dedupe_key || "?"})`); continue; }
          break; // transient — back off, retry the whole queue next tick
        }
      }
      if (PERSIST_EACH) persist();
    } finally { draining = false; }
  }

  loadOnStart();
  const timer = setInterval(drain, DRAIN_MS);
  if (timer.unref) timer.unref();
  const onExit = () => { if (pending.length) persist(); };
  process.on("SIGTERM", () => { onExit(); process.exit(0); });
  process.on("SIGINT", () => { onExit(); process.exit(0); });
  process.on("beforeExit", onExit);

  return {
    // Try to deliver now; on failure, queue durably and let the drainer retry. Never throws.
    async report(record) {
      try { await send(record); }
      catch (err) {
        if (err && err.terminal) { console.warn(`[reins-llm-gateway] usage record rejected (terminal ${err.message}) — dropped`); return; }
        enqueue(record);
      }
    },
    drain, persist,
    _pending: () => pending, // test/introspection hook
  };
}

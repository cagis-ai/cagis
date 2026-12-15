// Child process for the concurrent-boot regression test (test/integration/concurrent-boot.int.test.mjs).
// Boots ONE harness instance against TEST_DATABASE_URL, the same way every *.int.test.mjs file does, then
// proves the synced schema is usable. The parent spawns several of these against one fresh, empty
// database, the situation `node --test test/integration/*.int.test.mjs` creates on a first run.
//
// Protocol (stdout, one line each): "ready" once the API module is loaded → waits for "go" on stdin, so
// the parent can release every probe at the same moment → a final JSON line {ok, error?}. Exit 0 only on ok.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { once } from "node:events";
import { startTestApp, api } from "./harness.mjs";

const require = createRequire(import.meta.url);
const API_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

let ctx = null;
let verdict;
try {
  // Pre-load the compiled app so module load time doesn't stagger the probes: after "go" they all reach
  // createApp (and its schema sync) together. The parent passes the env the harness would set, so this
  // load sees the same DATABASE_URL / DB_SYNC that startTestApp() will.
  require(join(API_DIR, "dist", "main.js"));
  process.stdout.write("ready\n");
  await once(process.stdin, "data");

  ctx = await startTestApp();
  const [[{ orgs }]] = await ctx.seq.query("SELECT to_regclass('public.orgs')::text AS orgs");
  if (orgs !== "orgs") throw new Error(`schema not created: to_regclass('public.orgs') = ${orgs}`);
  const health = await api(ctx, "/healthz");
  if (health.status !== 200) throw new Error(`GET /healthz returned ${health.status}`);
  verdict = { ok: true };
} catch (e) {
  // Message only (no stack): the parent prints it. Prefer the driver's text — Sequelize wraps a pg
  // unique violation as a bare "Validation error", which hides which catalog constraint collided.
  verdict = { ok: false, error: String(e?.parent?.message || e?.message || e).slice(0, 500) };
}
if (ctx) await ctx.close().catch(() => {}); // best-effort teardown; the verdict is already decided
// Exit explicitly once the verdict is flushed: a boot that failed half-way leaves Sequelize's pool open,
// which would otherwise keep this process alive until the pool's idle timeout.
process.stdout.write(JSON.stringify(verdict) + "\n", () => process.exit(verdict.ok ? 0 : 1));

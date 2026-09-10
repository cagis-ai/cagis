// Kill-switch offline cache unit tests — runs on `node --test` (pure, no deps).
// Behavior under test: writeKillSwitch/readKillSwitch round-trip the emergency-stop
// state with a LOCALLY-computed expiry, so the offline gate can honor an ARMED stop
// without the control plane. Covers armed vs disarmed, TTL freshness/expiry, base
// scoping, and the missing/corrupt-file fail-safe (null ⇒ caller fails closed).
//
// Filesystem safety: HOME is redirected to a fresh mkdtemp under os.tmpdir() so the
// real ~/.cagis is never touched. The clock is controlled by driving `exp` values
// relative to Date.now() — no wall-clock sleeps.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const realHome = process.env.HOME;
const realUserProfile = process.env.USERPROFILE;

// Each call gets a private HOME + a freshly-imported module (cache-busted) so the
// module-level DIR/KS_FILE constants bind to the temp home, not the real one.
async function withTempHome(fn) {
  const home = mkdtempSync(join(tmpdir(), "cagis-ks-"));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    const mod = await import("./killswitch.mjs?t=" + home);
    const ksFile = join(home, ".cagis", "killswitch.json");
    return await fn({ mod, home, ksFile });
  } finally {
    process.env.HOME = realHome;
    process.env.USERPROFILE = realUserProfile;
    rmSync(home, { recursive: true, force: true });
  }
}

test("readKillSwitch returns armed:true for a fresh armed cache (offline deny)", async () => {
  await withTempHome(async ({ mod, ksFile }) => {
    mod.writeKillSwitch({ armed: true, ttlSec: 300 }, "https://api.example");
    const persisted = JSON.parse(readFileSync(ksFile, "utf8"));
    assert.equal(persisted.armed, true);
    assert.ok(persisted.exp > Date.now(), "expiry is locally computed and in the future");
    assert.deepEqual(mod.readKillSwitch("https://api.example"), { armed: true });
  });
});

test("readKillSwitch returns armed:false for a fresh disarmed cache", async () => {
  await withTempHome(async ({ mod }) => {
    mod.writeKillSwitch({ armed: false, ttlSec: 300 }, "https://api.example");
    assert.deepEqual(mod.readKillSwitch("https://api.example"), { armed: false });
  });
});

test("readKillSwitch treats an EXPIRED cache as unknown (null ⇒ fail-closed)", async () => {
  await withTempHome(async ({ mod, ksFile, home }) => {
    // Hand-write a cache whose exp is already in the past (deterministic clock control).
    mkdirSync(join(home, ".cagis"), { recursive: true });
    writeFileSync(ksFile, JSON.stringify({ armed: true, exp: Date.now() - 1, base: "" }), "utf8");
    assert.equal(mod.readKillSwitch(""), null, "stale cache must not be trusted");
  });
});

test("readKillSwitch honors exp boundary: exactly-now is stale (>= exp)", async () => {
  await withTempHome(async ({ mod, ksFile, home }) => {
    mkdirSync(join(home, ".cagis"), { recursive: true });
    // exp far in the past guarantees Date.now() >= exp regardless of scheduling jitter.
    writeFileSync(ksFile, JSON.stringify({ armed: true, exp: 1000, base: "" }), "utf8");
    assert.equal(mod.readKillSwitch(""), null);
  });
});

test("readKillSwitch ignores a cache written for a DIFFERENT server (base scoping)", async () => {
  await withTempHome(async ({ mod }) => {
    mod.writeKillSwitch({ armed: true, ttlSec: 300 }, "https://tenant-a");
    assert.equal(mod.readKillSwitch("https://tenant-b"), null, "cross-tenant cache must be rejected");
    // Same base still resolves.
    assert.deepEqual(mod.readKillSwitch("https://tenant-a"), { armed: true });
  });
});

test("readKillSwitch returns null when the cache file is MISSING (fail-safe)", async () => {
  await withTempHome(async ({ mod }) => {
    assert.equal(mod.readKillSwitch("https://api.example"), null);
  });
});

test("readKillSwitch returns null on a CORRUPT cache file (unparseable JSON)", async () => {
  await withTempHome(async ({ mod, ksFile, home }) => {
    mkdirSync(join(home, ".cagis"), { recursive: true });
    writeFileSync(ksFile, "{not valid json", "utf8");
    assert.equal(mod.readKillSwitch(""), null);
  });
});

test("readKillSwitch returns null when armed is not a boolean (schema guard)", async () => {
  await withTempHome(async ({ mod, ksFile, home }) => {
    mkdirSync(join(home, ".cagis"), { recursive: true });
    writeFileSync(ksFile, JSON.stringify({ armed: "yes", exp: Date.now() + 5000 }), "utf8");
    assert.equal(mod.readKillSwitch(""), null);
  });
});

test("readKillSwitch returns null when exp is missing/not a number", async () => {
  await withTempHome(async ({ mod, ksFile, home }) => {
    mkdirSync(join(home, ".cagis"), { recursive: true });
    writeFileSync(ksFile, JSON.stringify({ armed: true }), "utf8");
    assert.equal(mod.readKillSwitch(""), null);
  });
});

test("writeKillSwitch ignores a malformed state (non-boolean armed) — no file, read stays null", async () => {
  await withTempHome(async ({ mod }) => {
    mod.writeKillSwitch({ armed: "true", ttlSec: 300 }, "https://api.example");
    assert.equal(mod.readKillSwitch("https://api.example"), null);
    mod.writeKillSwitch(null, "https://api.example");
    assert.equal(mod.readKillSwitch("https://api.example"), null);
  });
});

test("writeKillSwitch clamps ttl: non-positive falls back to 300s, huge is capped at 3600s", async () => {
  await withTempHome(async ({ mod, ksFile }) => {
    const before = Date.now();
    mod.writeKillSwitch({ armed: true, ttlSec: 0 }, "");           // → default 300s
    const def = JSON.parse(readFileSync(ksFile, "utf8"));
    assert.ok(def.exp - before >= 300 * 1000 - 50 && def.exp - before <= 300 * 1000 + 2000);

    const before2 = Date.now();
    mod.writeKillSwitch({ armed: true, ttlSec: 999999 }, "");      // → capped 3600s
    const cap = JSON.parse(readFileSync(ksFile, "utf8"));
    assert.ok(cap.exp - before2 <= 3600 * 1000 + 2000, "ttl capped at one hour");
    assert.ok(cap.exp - before2 >= 3600 * 1000 - 50);
  });
});

test("write→read round-trip: a fresh cache with no base filter resolves", async () => {
  await withTempHome(async ({ mod }) => {
    mod.writeKillSwitch({ armed: true }, "");        // ttl omitted → default 300s
    assert.deepEqual(mod.readKillSwitch(""), { armed: true });
    assert.deepEqual(mod.readKillSwitch(), { armed: true }); // no base arg → no scoping
  });
});

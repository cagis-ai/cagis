// fixtures/temp-homes.mjs: the throwaway HOME dirs a test file makes are removed when its process exits — after
// every test and hook, including tests registered after a top-level await, which a top-level after() can precede
// (agent-cline.test.mjs's after() ran with 33 of its 59 homes made; the rest were left in the temp dir).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HELPER = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "temp-homes.mjs")).href;

test("tempHomes: every dir it made is gone once the process exits — made before or after a top-level await", () => {
  const scratch = mkdtempSync(join(tmpdir(), "cagis-temp-homes-"));
  try {
    const code = `
      import { tempHomes } from ${JSON.stringify(HELPER)};
      import { writeFileSync, mkdirSync, chmodSync } from "node:fs";
      import { join } from "node:path";
      const newHome = tempHomes("zz-home-");
      const a = newHome();
      mkdirSync(join(a, ".cagis", "logs"), { recursive: true });
      writeFileSync(join(a, ".cagis", "logs", "cagis.log"), "x");
      await new Promise((r) => setTimeout(r, 20));
      const b = newHome();
      if (!b.startsWith(process.env.TMPDIR)) process.exit(3);
      process.stdout.write(JSON.stringify([a, b]));`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch } });
    assert.equal(r.status, 0, r.stderr);
    const [a, b] = JSON.parse(r.stdout);
    assert.ok(a.includes("zz-home-") && b.includes("zz-home-"), r.stdout);
    assert.equal(existsSync(a), false, "the first home is removed");
    assert.equal(existsSync(b), false, "the home made after the await is removed");
    assert.deepEqual(readdirSync(scratch), []);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

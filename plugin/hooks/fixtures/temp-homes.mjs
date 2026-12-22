// Throwaway HOME dirs for a test file. tempHomes(prefix) returns newHome(): each call makes a fresh dir under the
// OS temp dir and records it; all of them are removed when the test process exits. That runs after every test
// and hook — including tests registered after a top-level await, which a top-level node:test after() can precede
// (it left agent-cline.test.mjs's later homes behind). Tests that chmod a dir must restore it (they do, in finally).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function tempHomes(prefix) {
  const made = [];
  process.once("exit", () => {
    for (const d of made) {
      try { rmSync(d, { recursive: true, force: true }); } catch { /* best-effort test cleanup: never fail the run */ }
    }
  });
  const newHome = () => {
    const d = mkdtempSync(join(tmpdir(), prefix));
    made.push(d);
    return d;
  };
  newHome.track = (d) => { made.push(d); return d; }; // a dir made some other way (e.g. realpath'd), removed too
  return newHome;
}

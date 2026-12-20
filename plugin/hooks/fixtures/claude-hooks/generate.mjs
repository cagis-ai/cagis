// Regenerate snapshot.json from a cagis-bin.mjs of your choice (see README.md — normally the one on `main`):
//   node plugin/hooks/fixtures/claude-hooks/generate.mjs <path/to/cagis-bin.mjs> [out.json]
// Run it with HOME pointing at a throwaway directory; every case also gets its own temp HOME.
import { writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CASES, runCase, snapshotOf, startRecorder } from "./cases.mjs";

const bin = process.argv[2];
if (!bin) { process.stderr.write("usage: generate.mjs <cagis-bin.mjs> [out.json]\n"); process.exit(2); }
const out = process.argv[3] || join(dirname(fileURLToPath(import.meta.url)), "snapshot.json");
const snap = {};
const recorder = await startRecorder(); // every case gets a token; its requests go to this loopback server
try {
  for (const c of CASES) snap[c.name] = snapshotOf(await runCase(resolve(bin), c, recorder));
} finally {
  await recorder.close();
}
writeFileSync(out, JSON.stringify(snap, null, 2) + "\n");
process.stdout.write(`wrote ${Object.keys(snap).length} cases to ${out}\n`);

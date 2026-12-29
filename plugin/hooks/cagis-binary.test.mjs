// The Bun-compiled binary (`bun build --compile plugin/hooks/cagis-bin.mjs`): the CLI verbs that used to spawn a sibling
// .mjs file — which does not exist on disk in the binary (its modules are embedded under /$bunfs) — must work, or say
// clearly that they do not. Compiles a real binary, so it runs only where Bun is available (BUN_BIN, or `bun` on
// PATH); skipped elsewhere. The re-exec command itself is unit-tested without Bun.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname, delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { tempHomes } from "./fixtures/temp-homes.mjs";
import { selfCommand } from "./cagis.mjs";

const HOOKS = dirname(fileURLToPath(import.meta.url));
const newHome = tempHomes("cagis-binary-");

test("selfCommand: the binary re-runs itself with the CLI words; under Node it is node + cagis-bin.mjs", () => {
  assert.deepEqual(selfCommand(["hook", "inventory"], { binary: true, execPath: "/usr/local/bin/cagis", dir: "/$bunfs/root" }), { cmd: "/usr/local/bin/cagis", argv: ["hook", "inventory"] });
  assert.deepEqual(selfCommand(["hook", "inventory", "--agent", "codex"], { binary: false, execPath: "/usr/bin/node", dir: "/h/.cagis/cli" }), { cmd: "/usr/bin/node", argv: [join("/h/.cagis/cli", "cagis-bin.mjs"), "hook", "inventory", "--agent", "codex"] });
  assert.equal(selfCommand([]).cmd, process.execPath, "defaults: this process");
});

function findBun() {
  if (process.env.BUN_BIN && existsSync(process.env.BUN_BIN)) return process.env.BUN_BIN;
  for (const dir of String(process.env.PATH || "").split(delimiter)) {
    if (dir && existsSync(join(dir, "bun"))) return join(dir, "bun");
  }
  return null;
}
const BUN = findBun();

test("compiled binary: `cagis agents` prints the agents table, `cagis sync` runs the SessionStart sync, and scan/reveal/otel say they need Node", { skip: BUN ? false : "Bun not found (set BUN_BIN)", timeout: 120000 }, () => {
  const out = newHome();
  const bin = join(out, "cagis");
  const built = spawnSync(BUN, ["build", "--compile", join(HOOKS, "cagis-bin.mjs"), "--outfile", bin], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: out, TMPDIR: out } });
  assert.equal(built.status, 0, built.stderr);
  const home = newHome();
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", "settings.json"), "{}");
  const env = { PATH: "", HOME: home, USERPROFILE: home, CODEX_HOME: "", CAGIS_CODEX_MANAGED_DIR: join(home, "no-managed-policy") };
  const run = (...args) => spawnSync(bin, args, { encoding: "utf8", env, input: "", timeout: 30000 });

  const agents = run("agents");
  assert.equal(agents.status, 0, agents.stderr);
  assert.match(agents.stdout, /claude-code\s+yes\s+/, agents.stdout);
  assert.doesNotMatch(agents.stdout, /CAGIS CLI/, "not the help text");

  const sync = run("sync"); // not configured: the SessionStart answer is the not-configured guidance
  assert.equal(sync.status, 0, sync.stderr);
  assert.doesNotMatch(sync.stdout, /CAGIS CLI/);
  assert.match(JSON.parse(sync.stdout).hookSpecificOutput.additionalContext, /NOT configured/);

  for (const verb of ["scan", "reveal", "otel"]) {
    const r = run(verb);
    assert.equal(r.status, 2, `${verb}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, new RegExp(`cagis ${verb}: not available in the self-contained cagis binary`));
    assert.doesNotMatch(r.stdout, /CAGIS CLI/);
  }
});

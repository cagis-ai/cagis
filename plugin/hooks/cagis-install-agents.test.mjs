// `cagis install` / `cagis unwire` across agents (DESIGN §2.5), driven exactly as shipped: through cagis-bin's
// dispatch in a child process with a throwaway HOME (never the real ~/.claude, ~/.codex or ~/.cagis), no
// CODEX_HOME from the developer's shell and an empty PATH (so no real `codex` binary is found).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HOOKS_DIR = dirname(fileURLToPath(import.meta.url));
const BIN = join(HOOKS_DIR, "cagis-bin.mjs");
const ISOLATED = { CODEX_HOME: "", PATH: "", CAGIS_INSTALL_TOKEN: "", CAGIS_TOKEN: "", CAGIS_UPDATE_PUBKEY: "# none\n" };

function cli(argv, home, extraEnv = {}) {
  const r = spawnSync(process.execPath, [BIN, ...argv], {
    input: "",
    env: { ...process.env, HOME: home, USERPROFILE: home, CAGIS_BIN_DIRS: join(home, ".local", "bin"), ...ISOLATED, ...extraEnv },
    encoding: "utf8",
  });
  return { code: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
}
function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), "cagis-install-agents-"));
  try { return fn(home); } finally { rmSync(home, { recursive: true, force: true }); }
}
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const settingsPath = (home) => join(home, ".claude", "settings.json");
const USER_PRE = { matcher: "Bash", hooks: [{ type: "command", command: "/usr/local/bin/my-audit.sh" }] };

// ---- Claude Code: merge, never replace ------------------------------------------------------------------

test("install keeps the user's own Claude Code hooks (was: settings.json `hooks` replaced wholesale)", () => withHome((home) => {
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(settingsPath(home), JSON.stringify({ hooks: { PreToolUse: [USER_PRE], Notification: [{ hooks: [{ type: "command", command: "say done" }] }] } }));
  const r = cli(["install", "--no-config"], home);
  assert.equal(r.code, 0, r.stderr);
  const s = readJson(settingsPath(home));
  assert.deepEqual(s.hooks.PreToolUse[0], USER_PRE);
  assert.match(s.hooks.PreToolUse[1].hooks[0].command, /cagis-bin\.mjs" hook approval$/);
  assert.equal(s.hooks.Notification[0].hooks[0].command, "say done");
}));

test("install refuses to overwrite a corrupt settings.json: exit 1, reason on stderr, file untouched", () => withHome((home) => {
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(settingsPath(home), "{ not json");
  const r = cli(["install", "--no-config"], home);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Could not wire Claude Code: .*settings\.json is not valid JSON — left untouched/);
  assert.equal(readFileSync(settingsPath(home), "utf8"), "{ not json");
}));

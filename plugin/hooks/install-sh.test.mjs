// plugin/install.sh — the one-command installer's flag pass-through (DESIGN §2.5): default Claude + Codex
// (`--codex`, which skips cleanly when Codex is absent), `--no-codex`, `--all-agents`, `--agent <id>` /
// `--agent=<id>` (repeatable, validated). Driven with CAGIS_BIN = a fake `cagis` that only prints its argv,
// so nothing is downloaded and no real install runs; HOME is a throwaway directory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ADAPTERS, DEFAULT_AGENT } from "./agent-registry.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "install.sh");
const shAvailable = spawnSync("sh", ["-c", "exit 0"]).status === 0;

function run(args, { fake = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), "cagis-install-sh-"));
  try {
    const bin = join(home, "fake-cagis");
    writeFileSync(bin, '#!/bin/sh\nprintf "ARGV:"; for a in "$@"; do printf " [%s]" "$a"; done; printf "\\nTOKEN_ENV:%s\\n" "${CAGIS_INSTALL_TOKEN:-}"\n');
    chmodSync(bin, 0o755);
    const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home };
    if (fake) env.CAGIS_BIN = bin;
    const r = spawnSync("sh", [SCRIPT, ...args], { env, encoding: "utf8", input: "" });
    return { code: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
  } finally { rmSync(home, { recursive: true, force: true }); }
}
const argvOf = (out) => (out.match(/^ARGV:(.*)$/m) || [])[1]?.trim() ?? null;

test("install.sh default: Claude Code + Codex-if-installed (`install --codex`); token via env, never argv", { skip: !shAvailable }, () => {
  const r = run(["--token", "cagis_tok", "--url", "https://h.example/api"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(argvOf(r.stdout), "[install] [--codex] [--url] [https://h.example/api]");
  assert.match(r.stdout, /TOKEN_ENV:cagis_tok/);
});

test("install.sh --no-codex drops --codex", { skip: !shAvailable }, () => {
  assert.equal(argvOf(run(["--token=t", "--no-codex"]).stdout), "[install]");
});

test("install.sh --all-agents and repeated --agent <id> / --agent=<id> are passed through", { skip: !shAvailable }, () => {
  const r = run(["--token", "t", "--all-agents", "--agent", "codex", "--agent=gemini-cli"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(argvOf(r.stdout), "[install] [--codex] [--all-agents] [--agent] [codex] [--agent] [gemini-cli]");
});

test("install.sh rejects an --agent id that is empty or not [a-z0-9-] (no shell metacharacters reach the CLI)", { skip: !shAvailable }, () => {
  for (const bad of [["--agent"], ["--agent="], ["--agent", "co dex"], ["--agent=x;rm -rf /"], ["--agent", "--all-agents"]]) {
    const r = run(["--token", "t", ...bad]);
    assert.equal(r.code, 1, `should reject ${JSON.stringify(bad)}`);
    assert.match(r.stderr, /--agent needs an agent id/);
    assert.equal(argvOf(r.stdout), null, "the CLI never ran");
  }
});

// `shift 2` with only the flag left is an error that ends sh at once (exit 1, no word of why): `… --token` pasted
// with the token missing must say what is wrong. A value that is another flag is not a value either.
test("install.sh: --token / --url with no value (last on the line, or followed by a flag) is a clear error", { skip: !shAvailable }, () => {
  for (const [args, flag] of [[["--url", "https://h/api", "--token"], "token"], [["--token", "t", "--url"], "url"], [["--token", "--url", "https://h/api"], "token"], [["--url", "--token", "t"], "url"]]) {
    const r = run(args);
    assert.equal(r.code, 1, JSON.stringify(args));
    assert.match(r.stderr, new RegExp(`--${flag} needs a value`), JSON.stringify(args));
    assert.equal(argvOf(r.stdout), null, "the CLI never ran");
  }
});

// --dry-run prints the plan, nothing else: it must not stop at "no agent token" before showing it.
test("install.sh --dry-run without a token still prints the plan (and says a token is needed)", { skip: !shAvailable }, () => {
  const r = run(["--dry-run", "--url", "https://h.example/api"], { fake: false });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /cagis-install plan \(dry run/);
  assert.match(r.stdout, /token\s*: \(none — provide --token/);
  assert.match(r.stdout, /url\s*: https:\/\/h\.example\/api/);
});

test("install.sh --dry-run lists the agents it would wire", { skip: !shAvailable }, () => {
  const def = run(["--token", "t", "--dry-run"], { fake: false });
  assert.equal(def.code, 0, def.stderr);
  assert.match(def.stdout, /agents\s*: Claude Code \+ Codex \(if installed\)/);
  const many = run(["--token", "t", "--dry-run", "--no-codex", "--all-agents", "--agent", "codex"], { fake: false });
  assert.match(many.stdout, /agents\s*: Claude Code \+ every supported agent that is installed \(--all-agents\) \+ codex/);
  // Was "Claude Code only (--no-codex)": false on a machine where CAGIS already wired Codex — install re-wires every
  // remembered agent, so --no-codex only stops ADDING Codex.
  const none = run(["--token", "t", "--dry-run", "--no-codex"], { fake: false });
  assert.match(none.stdout, /agents\s*: Claude Code \(--no-codex: Codex is not added; an agent CAGIS already wired stays wired — `cagis unwire codex` removes it\)/);
});

test("install.sh --help: --no-codex does not unwire a Codex CAGIS already wired, and says how to", { skip: !shAvailable }, () => {
  const r = run(["--help"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /--no-codex\s+don't add OpenAI Codex\. A Codex CAGIS already wired stays wired \(it is\n\s+remembered\); `cagis unwire codex` removes it/);
});

test("install.sh --help documents --agent and --all-agents", { skip: !shAvailable }, () => {
  const r = run(["--help"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /--agent <id>/);
  assert.match(r.stdout, /--all-agents/);
  assert.match(r.stdout, /Codex if it is installed/);
});

// The help is a heredoc (it must work under `curl … | sh`, with no registry to read), so this pins it to the
// registry: every agent --agent accepts is listed under its status, and nothing else is.
test("install.sh --help lists every --agent id under its registry status (stable / beta), and the beta caveat", { skip: !shAvailable }, () => {
  const help = run(["--help"]).stdout;
  const listed = (label) => {
    const m = help.match(new RegExp(`^\\s+${label}:\\s+(.+)$`, "m"));
    return m ? m[1].trim().split(/\s+/) : null;
  };
  const ids = (status) => Object.values(ADAPTERS).filter((a) => a.status === status && a.id !== DEFAULT_AGENT).map((a) => a.id);
  assert.deepEqual(listed("stable"), ids("stable"), "stable ids, registry order");
  assert.deepEqual(listed("beta"), ids("beta"), "beta ids, registry order");
  assert.match(help, /beta = built from vendor documentation, not yet tested against the live agent/);
  assert.match(help, /--agent=<id>/);
});

// No controlling terminal — MDM, CI, cloud-init, `ssh` without -t, a `curl … | sh -s -- --token …` from a job. The
// TTY probe opened /dev/tty with a redirection on `:`, a SPECIAL builtin: when the open fails, a POSIX shell such as
// dash (/bin/sh on Debian / Ubuntu) exits there — status 2, not a word on stdout or stderr, nothing installed (bash,
// sh on macOS, carries on). Run detached (setsid: no controlling terminal) under every POSIX shell on PATH.
const SHELLS = ["sh", "dash", "bash"].filter((sh) => spawnSync(sh, ["-c", "exit 0"]).status === 0);
function runNoTty(shell, args) {
  const home = mkdtempSync(join(tmpdir(), "cagis-install-sh-notty-"));
  const bin = join(home, "fake-cagis");
  writeFileSync(bin, '#!/bin/sh\nprintf "ARGV:"; for a in "$@"; do printf " [%s]" "$a"; done; printf "\\n"\n');
  chmodSync(bin, 0o755);
  return new Promise((resolve) => {
    const ch = spawn(shell, [SCRIPT, ...args], { env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, CAGIS_BIN: bin }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    ch.stdout.on("data", (d) => (stdout += d));
    ch.stderr.on("data", (d) => (stderr += d));
    ch.on("close", (code) => { rmSync(home, { recursive: true, force: true }); resolve({ code, stdout, stderr }); });
  });
}
for (const shell of SHELLS) {
  test(`install.sh under ${shell} with no controlling terminal: an install proceeds, and a missing token is a clear error`, { skip: process.platform === "win32" }, async () => {
    const ok = await runNoTty(shell, ["--token", "cagis_tok", "--url", "https://h.example/api"]);
    assert.equal(ok.code, 0, JSON.stringify(ok));
    assert.equal(argvOf(ok.stdout), "[install] [--codex] [--url] [https://h.example/api]");
    const none = await runNoTty(shell, ["--url", "https://h.example/api"]);
    assert.equal(none.code, 1, JSON.stringify(none));
    assert.match(none.stderr, /no agent token — re-run in a terminal to be prompted, or pass --token/);
  });
}

// Contract tests for the single-host lifecycle scripts (provision.sh, setup.sh, start.sh). They are bash,
// run once on a fresh box, and nothing else exercises them before a self-hoster does — so the two promises
// the docs make about them are pinned here:
//   1. provision.sh installs a Node the API can actually boot on (>= 22.12, not merely "a 22.x").
//   2. Every way the scripts build or run the web serves /install.sh — the endpoint installer is copied
//      into public/ by the web package's `copy-installer` script, which a bare `next build`/`next dev` skips.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => readFileSync(join(ROOT, f), "utf8");

// Run provision.sh's pure version check in bash with the script's own NODE_MAJOR / NODE_MIN_MINOR.
function nodeVersionOk(version) {
  const src = read("provision.sh");
  const fn = src.match(/^node_version_ok\(\) \{.*\}$/m);
  assert.ok(fn, "provision.sh defines node_version_ok() on one line");
  const major = src.match(/\bNODE_MAJOR=(\d+)/)?.[1];
  const minor = src.match(/\bNODE_MIN_MINOR=(\d+)/)?.[1];
  assert.ok(major && minor, "provision.sh sets NODE_MAJOR and NODE_MIN_MINOR");
  const script = `NODE_MAJOR=${major}; NODE_MIN_MINOR=${minor}; ${fn[0]}\nif node_version_ok "$1"; then echo yes; else echo no; fi`;
  return execFileSync("bash", ["-c", script, "bash", version], { encoding: "utf8" }).trim() === "yes";
}

test("provision.sh accepts only a Node the API boots on (>= 22.12)", () => {
  // An old 22.x passed the old major-only check, so provision skipped the upgrade while setup.sh told the
  // user to fix it by running provision again — a loop with no way out.
  assert.equal(nodeVersionOk("22.11.0"), false);
  assert.equal(nodeVersionOk("22.3.0"), false);
  assert.equal(nodeVersionOk("20.19.1"), false);
  assert.equal(nodeVersionOk("22.12.0"), true);
  assert.equal(nodeVersionOk("22.20.1"), true);
  assert.equal(nodeVersionOk("24.1.0"), true);
});

test("provision.sh treats a missing or garbled version as too old, never as fine", () => {
  assert.equal(nodeVersionOk(""), false);
  assert.equal(nodeVersionOk("v22.12.0"), false); // `node -v` style — the check takes process.versions.node
  assert.equal(nodeVersionOk("not-a-version"), false);
});

test("setup.sh and start.sh copy the endpoint installer before every web build or dev server", () => {
  for (const file of ["setup.sh", "start.sh"]) {
    const src = read(file);
    const runs = [...src.matchAll(/npx --no-install next (build|dev)\b/g)];
    assert.ok(runs.length > 0, `${file} still builds or runs the web`);
    for (const m of runs) {
      const before = src.slice(Math.max(0, m.index - 400), m.index);
      assert.match(before, /npm run --silent copy-installer/, `${file}: \`next ${m[1]}\` runs without copying install.sh first`);
    }
  }
});

// ── Operator docs: each line below sent a self-hoster down a path that does not exist or does not work. ──
const docs = (files) => files.map((f) => [f, read(f)]);

test("docs describe the real plugin setup: `/plugin install` then `cagis install`, no enable-time keychain prompt", () => {
  // plugin.json declares no userConfig, so Claude Code never prompts on enable and nothing goes to a keychain.
  assert.equal(JSON.parse(read("plugin/.claude-plugin/plugin.json")).userConfig, undefined);
  for (const [f, s] of docs(["README.md", "plugin/README.md"])) {
    // ("keychain" alone is fine — the threat catalog really does detect macOS keychain dumps.)
    assert.doesNotMatch(s, /token (is )?stored in your OS keychain|stores the token in your OS keychain|userConfig|On enable, paste|When prompted \(the form appears/i, f);
    assert.match(s, /cagis install/, `${f} names the step that turns governance on`);
  }
});

test("operator docs use the root layout's public paths (/api, /mcp, /llm), not the legacy /cagis/ sub-path", () => {
  for (const [f, s] of docs([
    "platform/docs/tenant-setup-runbook.md", "platform/services/mcp-gateway/README.md",
    "platform/services/llm-gateway/README.md", "platform/docs/route-everything-through-proxy.md",
    "plugin/ONBOARDING.md", "platform/deploy/managed-settings.template.json",
  ])) assert.doesNotMatch(s, /\/cagis\/(api|mcp|llm)\b/, f);
  const deploy = read("platform/DEPLOY.md");
  // The sub-path section is legitimately about /cagis/; the root-layout nginx step must not be.
  assert.doesNotMatch(deploy, /add their `\/cagis\/llm` and `\/cagis\/mcp` locations/);
});

test("DEPLOY.md finds the super-admin login with a grep that matches the banner, and is not tied to one dump", () => {
  const deploy = read("platform/DEPLOY.md");
  assert.doesNotMatch(deploy, /grep -i super\b/);          // matches every 'superuser' line; misses the password
  assert.doesNotMatch(deploy, /cagis-db-2026\d{4}/);       // a maintainer's private dump, not something you have
  assert.doesNotMatch(deploy, /changing this just forces everyone to log in again/); // it also keys secrets at rest
  assert.doesNotMatch(deploy, /setup-nginx\.sh cagis\.ai/); // a self-hoster's domain is their own
  assert.doesNotMatch(read("setup-nginx.sh"), /--email admin@cagis\.ai/);
});

test("the README's VM runbook and Deployment section point at deploy.sh, not the legacy sub-path script", () => {
  const readme = read("README.md");
  assert.doesNotMatch(readme, /On a\s+systemd VM, use \[`platform\/deploy\/deploy-staging\.sh`\]/);
  assert.match(readme, /sudo \.\/deploy\.sh/);
});

test("no leftover Slack-broker config ships with the open-source tree", () => {
  for (const f of [".env.example", "slack-app-manifest.yaml"]) {
    assert.throws(() => read(f), /ENOENT/, `${f} belongs to a component that is not in this repo`);
  }
  assert.doesNotMatch(read("platform/deploy/com.cagis.api.plist"), /ENABLE_SLACK_DELIVERY/);
});

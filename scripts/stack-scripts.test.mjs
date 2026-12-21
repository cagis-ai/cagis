// Contract tests for the single-host lifecycle scripts (provision.sh, setup.sh, start.sh). They are bash,
// run once on a fresh box, and nothing else exercises them before a self-hoster does — so the two promises
// the docs make about them are pinned here:
//   1. provision.sh installs a Node the API can actually boot on (>= 22.12, not merely "a 22.x").
//   2. Every way the scripts build or run the web serves /install.sh — the endpoint installer is copied
//      into public/ by the web package's `copy-installer` script, which a bare `next build`/`next dev` skips.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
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

// ── nginx front door: a gateway location must never swallow a page of the site. ──────────────────────
// nginx picks an exact `location = /x` first, else the LONGEST matching prefix (these configs use no regex
// locations). A bare `location /llm` is a prefix match, so it also captured /llms.txt and sent it to the LLM
// gateway (a JSON 404 in production). Checked against both the reference config and the vhost that
// setup-nginx.sh actually renders for a server.
function locations(conf) {
  assert.doesNotMatch(conf, /location\s+~/, "regex locations are not modelled here — extend route() first");
  return [...conf.matchAll(/location\s+(=\s+)?(\S+)\s*\{/g)].map((m) => ({ exact: !!m[1], path: m[2] }));
}
function route(uri, locs) {
  const exact = locs.find((l) => l.exact && l.path === uri);
  if (exact) return exact.path;
  const hits = locs.filter((l) => !l.exact && uri.startsWith(l.path)).sort((a, b) => b.path.length - a.path.length);
  return hits[0]?.path ?? null;
}
const NGINX_CONFIGS = () => [
  ["platform/deploy/nginx/cagis.conf", read("platform/deploy/nginx/cagis.conf")],
  ["platform/deploy/nginx/cagis.compose.conf", read("platform/deploy/nginx/cagis.compose.conf")],
  ["setup-nginx.sh (rendered)", renderVhost()],
];
// The vhost is built in UNQUOTED heredocs, so a stray backtick or $(…) in a comment runs as a command and
// silently blanks part of the config — any stderr while rendering is a bug.
function renderVhost() {
  const r = spawnSync("bash", [join(ROOT, "setup-nginx.sh"), "example.com", "--no-tls", "--gateways", "--dry-run"], { encoding: "utf8" });
  assert.equal(r.status, 0, `setup-nginx.sh --dry-run failed: ${r.stderr}`);
  // The script's own warnings ("  ! …") go to stderr by design; anything else there is a shell error.
  const stray = r.stderr.split("\n").filter((l) => l.trim() && !/^\s*! /.test(l));
  assert.deepEqual(stray, [], `setup-nginx.sh hit a shell error while rendering: ${stray.join(" | ")}`);
  return r.stdout;
}
// Every path the web app serves at the root: public/ files, top-level app routes (route groups flattened),
// metadata routes, the installer copied in at build time, and Next's own assets.
function sitePaths() {
  const web = join(ROOT, "platform/apps/web");
  const out = new Set(["/", "/install.sh", "/robots.txt", "/sitemap.xml", "/icon.svg", "/opengraph-image", "/_next/static/chunk.js"]);
  for (const f of readdirSync(join(web, "public"))) out.add(`/${f}`);
  const walk = (dir) => {
    for (const e of readdirSync(dir)) {
      if (!statSync(join(dir, e)).isDirectory() || e.startsWith("_")) continue;
      if (e.startsWith("(")) walk(join(dir, e)); else out.add(`/${e}`);
    }
  };
  walk(join(web, "app"));
  return [...out];
}

test("nginx: every page and static file of the site reaches the web app, not a gateway", () => {
  const paths = sitePaths();
  assert.ok(paths.includes("/llms.txt") && paths.includes("/open-source"), "the site paths were discovered");
  for (const [name, conf] of NGINX_CONFIGS()) {
    const locs = locations(conf);
    for (const p of paths) assert.equal(route(p, locs), "/", `${name}: ${p} is routed to location ${route(p, locs)}`);
  }
});

test("nginx: the gateway and API paths still reach their backends", () => {
  for (const [name, conf] of NGINX_CONFIGS()) {
    const locs = locations(conf);
    const at = (uri) => route(uri, locs);
    assert.match(at("/api/healthz"), /^\/api\/$/, name);
    assert.match(at("/llm/v1/messages"), /^\/llm\/?$/, `${name}: Anthropic-dialect calls`);
    assert.match(at("/llm/v1/chat/completions"), /^\/llm\/?$/, `${name}: OpenAI-dialect calls`);
    assert.match(at("/llm/healthz"), /^\/llm\/?$/, name);
    assert.match(at("/mcp"), /^\/mcp\/?$/, `${name}: the bare connector URL users paste into claude.ai`);
    assert.match(at("/mcp/authorize"), /^\/mcp\/?$/, name);
  }
});

// ── Kubernetes image ─────────────────────────────────────────────────────────────────────────────────
// kustomization.yaml rewrites the manifests' `cagis:stack` ref to the published image, and the publish
// workflow both pushes that image and advances the pin. The two must name the SAME image, or a cluster
// deploys something the pipeline never built (or the pin job quietly rewrites the name back).
const PUBLISHED_IMAGE = "ghcr.io/cagis-ai/cagis";

function kustomizeImage() {
  const kz = read("platform/deploy/k8s/kustomization.yaml");
  const entry = kz.match(/^\s*-\s*name:\s*cagis\s*\n\s*newName:\s*(\S+)\s*\n\s*newTag:\s*(\S+)/m);
  assert.ok(entry, "kustomization.yaml has an images entry named cagis with newName and newTag");
  return { newName: entry[1], newTag: entry[2] };
}

test("k8s: kustomization deploys the project's own published image, pinned to an immutable commit tag", () => {
  const { newName, newTag } = kustomizeImage();
  assert.equal(newName, PUBLISHED_IMAGE);
  // A moving tag (latest) leaves the manifest byte-identical across builds, so ArgoCD never rolls.
  assert.match(newTag, /^sha-[0-9a-f]{40}$/);
});

test("k8s: the publish workflow pushes the image the manifest deploys, and pins that same name", () => {
  const wf = read(".github/workflows/docker-publish.yml");
  assert.equal(wf.match(/^\s*IMAGE:\s*(\S+)\s*$/m)?.[1], kustomizeImage().newName, "workflow IMAGE matches newName");
  // The `tags: |` block scalar: every following line indented deeper than the key.
  const lines = wf.split("\n");
  const at = lines.findIndex((l) => /^\s*tags:\s*\|\s*$/.test(l));
  const indent = at >= 0 ? lines[at].search(/\S/) : 0;
  const tags = [];
  for (let i = at + 1; at >= 0 && i < lines.length && (lines[i].trim() === "" || lines[i].search(/\S/) > indent); i++) {
    if (lines[i].trim()) tags.push(lines[i].trim());
  }
  assert.ok(tags.length > 0, "the build step lists the tags it pushes");
  for (const t of tags) assert.match(t, /^\$\{\{ env\.IMAGE \}\}:/, `pushed tag ${t} uses IMAGE`);
  assert.ok(tags.some((t) => t.endsWith(":sha-${{ github.sha }}")), "pushes the immutable sha-<commit> tag the pin uses");
  assert.match(wf, /newName = "'"\$IMAGE"'"/, "the pin job writes IMAGE as newName");
  // GHCR accepts the workflow's own token only with packages: write on the job that pushes.
  assert.match(wf, /registry:\s*ghcr\.io[\s\S]*?password:\s*\$\{\{ secrets\.GITHUB_TOKEN \}\}/);
  assert.match(wf.split(/^\s{2}pin-and-deploy:/m)[0], /packages:\s*write/);
});

test("no deploy file or workflow still points at the old personal Docker Hub image", () => {
  const r = spawnSync("git", ["grep", "-l", "-E", "rkamle369|hragents", "--", ".", ":!scripts/stack-scripts.test.mjs"], {
    cwd: ROOT, encoding: "utf8",
  });
  // git grep: 0 = matches found, 1 = none, anything else = git itself failed (not a pass).
  assert.equal(r.status, 1, `files still naming the old image:\n${r.stdout}${r.stderr}`);
});

// ── Docker Compose (Mode B) ──────────────────────────────────────────────────────────────────────────
// Compose bootstraps with DB_SYNC=1, and Sequelize sync() creates missing tables but never adds a column to
// an existing one. An install upgraded in place keeps its Postgres volume, so without migrate.sql new models
// run against old tables (a 500, or a "recorded" row that was never written). Like the k8s migrate
// initContainer, the api service must apply the idempotent migrate.sql on EVERY boot, before it serves.
// (platform/apps/api/test/integration/compose-boot.int.test.mjs boots this command against an old schema.)
function composeService(name) {
  const lines = read("docker-compose.stack.yml").split("\n");
  const start = lines.indexOf(`  ${name}:`);
  assert.ok(start >= 0, `docker-compose.stack.yml defines the ${name} service`);
  const block = [];
  for (let i = start + 1; i < lines.length && (!lines[i].trim() || lines[i].startsWith("    ")); i++) block.push(lines[i]);
  return block.join("\n");
}

test("compose: the api service applies migrate.sql on every boot, before the API starts", () => {
  const api = composeService("api");
  const own = api.match(/^\s+command:\s*(\[.*\])\s*$/m);
  assert.ok(own, "the api service sets its own command: the image CMD starts the API without migrating");
  const script = JSON.parse(own[1]).join(" ");
  const migrateAt = script.indexOf("node platform/apps/api/dist/migrate.js");
  const mainAt = script.indexOf("node platform/apps/api/dist/main.js");
  assert.ok(migrateAt >= 0, "it runs the migrator");
  assert.ok(mainAt > migrateAt, "the migration runs before the API");
  assert.match(script, /migrate\.js\s*&&/, "a failed migration stops the boot (fail loud, like the k8s initContainer), never a half-migrated API");
  assert.match(script, /\bexec node platform\/apps\/api\/dist\/main\.js/, "exec: the API replaces the shell, so `docker compose stop` reaches it");
  // migrate.js resolves migrate.sql relative to itself; the runtime image must ship it there.
  assert.match(read("Dockerfile"), /^COPY --from=builder \/app\/platform \.\/platform$/m, "platform/deploy/migrate.sql is in the image");
});

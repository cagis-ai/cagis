import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { tempHomes } from "./fixtures/temp-homes.mjs";
// Every temp dir is removed when this test process exits (fixtures/temp-homes.mjs).
const track = tempHomes("cagis-inv-test-").track;

// cagis-inventory.mjs discovers local AI assets (skills/agents/hooks/MCP/plugins/desktop apps) and
// fire-and-forget POSTs the inventory to the server. It reads TOKEN / BASE / URLs / HOME when main() is
// CALLED, so we (a) point HOME at a FRESH temp dir per test and build a fake home tree under it and (b) set
// the env before calling main(). One module instance serves every test (was: a cache-busted ?v=N import per
// test, needed while the config lived in import-time constants — and which split coverage across instances).
// No real network (fetch stubbed), no real home touched, no macOS notifications (nudge marker files
// pre-seeded so osascript never fires).

const MOD = new URL("./cagis-inventory.mjs", import.meta.url).href;

// Flush the fire-and-forget promise chain: main() never returns its promise, and the stubbed fetch
// resolves synchronously, so a handful of macrotask ticks drains caps→perms→inventory→policy.
const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };

const resp = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => "" });

// Build a controlled env + fetch stub + fresh temp HOME, load a fresh module instance, return helpers.
function mkEnv({ token = "cagis_tkn", base = "http://cagis.test/api", caps = {}, perms = null, policy = null, version = {}, otelAuto = "0", permsAuto = "0", env = {} } = {}) {
  const home = track(mkdtempSync(join(tmpdir(), "cagis-inv-test-")));
  const savedEnv = {};
  const KEYS = ["CAGIS_TOKEN", "CAGIS_API_BASE", "HOME", "USERPROFILE", "CAGIS_HOME", "CAGIS_OTEL_AUTO", "CAGIS_PERMS_AUTO", "CAGIS_INVENTORY_URL", "CAGIS_CAPS_URL", "CAGIS_PERMS_URL", "CAGIS_DLP_POLICY_URL", "CAGIS_VERSION_URL", "CAGIS_CLAUDE_DESKTOP_CONFIG"];
  for (const k of KEYS) savedEnv[k] = process.env[k];
  for (const k of KEYS) delete process.env[k];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  if (base) process.env.CAGIS_API_BASE = base;
  if (token) process.env.CAGIS_TOKEN = token;
  if (otelAuto != null) process.env.CAGIS_OTEL_AUTO = otelAuto;
  if (permsAuto != null) process.env.CAGIS_PERMS_AUTO = permsAuto;
  for (const [k, v] of Object.entries(env)) process.env[k] = v;

  // Pre-seed nudge markers so no real macOS notification (osascript) fires during the suite.
  mkdirSync(join(home, ".cagis"), { recursive: true });
  writeFileSync(join(home, ".cagis", ".otel-nudge"), "1");
  writeFileSync(join(home, ".cagis", ".config-nudge"), "1");
  writeFileSync(join(home, ".cagis", ".version-nudge"), "9.9.9");

  const savedFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (u, opts = {}) => {
    const url = String(u);
    calls.push({ url, opts });
    if (url.endsWith("/v1/capabilities")) return resp({ capabilities: caps });
    if (url.endsWith("/v1/permissions")) return resp(perms);
    if (url.endsWith("/v1/dlp/policy")) return resp(policy);
    if (url.endsWith("/v1/plugin/version")) return resp(version);
    return resp(null); // inventory POST + anything else
  };

  const restore = () => {
    globalThis.fetch = savedFetch;
    for (const k of KEYS) { if (savedEnv[k] == null) delete process.env[k]; else process.env[k] = savedEnv[k]; }
    try { rmSync(home, { recursive: true, force: true }); } catch { /* best-effort */ }
  };
  const load = async () => (await import(MOD)).main;
  const inventoryBody = () => {
    const c = calls.find((x) => x.url.endsWith("/v1/inventory") && x.opts && x.opts.body);
    return c ? JSON.parse(c.opts.body) : null;
  };
  return { home, calls, restore, load, inventoryBody };
}

// Capture process.stdout.write for the duration of a SYNCHRONOUS call only (the not-configured branch
// writes its guidance synchronously inside main()). Stubbing globally/async would swallow node:test's
// own reporter output, so keep the window tight and restore before returning.
function captureStdout(fn) {
  const saved = process.stdout.write;
  const out = [];
  process.stdout.write = (s) => { out.push(String(s)); return true; };
  try { fn(); } finally { process.stdout.write = saved; }
  return out.join("");
}

// Fake-home tree builders.
const skill = (home, name, body = "# skill\n") => { mkdirSync(join(home, ".claude", "skills", name), { recursive: true }); writeFileSync(join(home, ".claude", "skills", name, "SKILL.md"), body); };
const agent = (home, name, body = "# agent\n") => { mkdirSync(join(home, ".claude", "agents"), { recursive: true }); writeFileSync(join(home, ".claude", "agents", `${name}.md`), body); };
const settings = (home, obj) => { mkdirSync(join(home, ".claude"), { recursive: true }); writeFileSync(join(home, ".claude", "settings.json"), typeof obj === "string" ? obj : JSON.stringify(obj)); };
const claudeJson = (home, obj) => { writeFileSync(join(home, ".claude.json"), typeof obj === "string" ? obj : JSON.stringify(obj)); };
const installedPlugins = (home, obj) => { mkdirSync(join(home, ".claude", "plugins"), { recursive: true }); writeFileSync(join(home, ".claude", "plugins", "installed_plugins.json"), typeof obj === "string" ? obj : JSON.stringify(obj)); };
const nonApp = (assets) => (assets || []).filter((a) => a.type !== "ai_app"); // /Applications is real on darwin; ignore it

test("empty home tree → posts a well-formed snapshot with no file-backed assets", async () => {
  const t = mkEnv();
  try {
    const main = await t.load();
    main();
    await flush();
    const body = t.inventoryBody();
    assert.ok(body, "inventory POST fired when token + inventory cap are present");
    // snapshot shape
    assert.equal(typeof body.device.hostname, "string");
    assert.equal(typeof body.device.os, "string");
    assert.equal(typeof body.device.osVersion, "string");
    assert.ok(Array.isArray(body.assets));
    assert.deepEqual(nonApp(body.assets), [], "no skills/agents/hooks/mcp/plugins in an empty tree");
  } finally { t.restore(); }
});

test("discovers user-level skills, agents, hooks and MCP servers with metadata", async () => {
  const t = mkEnv();
  try {
    skill(t.home, "pptx");
    agent(t.home, "explorer");
    settings(t.home, { hooks: { PreToolUse: [{}], PostToolUse: [{}] } });
    claudeJson(t.home, { mcpServers: { github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], type: "stdio" } } });
    const main = await t.load();
    main();
    await flush();
    const a = t.inventoryBody().assets;
    const byKey = (type, name) => a.find((x) => x.type === type && x.name === name);
    const sk = byKey("skill", "pptx");
    assert.ok(sk, "skill discovered by directory name");
    assert.match(sk.meta.sha, /^[0-9a-f]{16}$/, "skill carries a 16-hex content sha (metadata only)");
    assert.ok(byKey("agent", "explorer"), "agent discovered (.md stripped)");
    assert.ok(byKey("hook", "PreToolUse") && byKey("hook", "PostToolUse"), "both hook events discovered");
    const mcp = byKey("mcp_server", "github");
    assert.ok(mcp, "mcp server discovered from ~/.claude.json");
    assert.equal(mcp.meta.command, "npx");
    assert.equal(mcp.meta.transport, "stdio");
    assert.deepEqual(mcp.meta.args, ["-y", "@modelcontextprotocol/server-github"]);
  } finally { t.restore(); }
});

test("MCP launch metadata is value-scrubbed — no secret ever leaves the machine", async () => {
  const t = mkEnv();
  try {
    claudeJson(t.home, {
      mcpServers: {
        remote: { url: "https://user:s3cret@mcp.example.com/sse?token=abcd1234efgh5678&x=1", type: "http" },
        keyed: { command: "server", args: ["--api-key", "sk-livesecretvalue123456", "--port", "9000", "TOKEN=ghp_aaaaaaaaaaaaaaaaaaaa"] },
      },
    });
    const main = await t.load();
    main();
    await flush();
    const a = t.inventoryBody().assets;
    const remote = a.find((x) => x.type === "mcp_server" && x.name === "remote");
    // scrubUrl() parses the url and strips userinfo credentials AND masks sensitive query params
    // (the INVENTORY_URL rename means `new URL()` resolves to the global constructor, not a shadowing
    // string) — so neither the userinfo password nor the ?token= value ever leaves the machine.
    assert.ok(!remote.meta.url.includes("s3cret"), "userinfo password stripped from the url");
    assert.ok(!remote.meta.url.includes("abcd1234efgh5678"), "?token= query value masked");
    assert.ok(remote.meta.url.includes("mcp.example.com"), "the launch host is preserved for detection");
    const keyed = a.find((x) => x.type === "mcp_server" && x.name === "keyed");
    // The value AFTER a secret flag is masked; the flag itself and benign args stay.
    assert.deepEqual(keyed.meta.args[0], "--api-key");
    assert.equal(keyed.meta.args[1], "***", "value after --api-key masked");
    assert.ok(!JSON.stringify(keyed.meta.args).includes("ghp_"), "github-style token scrubbed from KEY=val arg");
    assert.ok(keyed.meta.args.includes("9000"), "benign args retained");
  } finally { t.restore(); }
});

test("captures MCP from every scope: project-scoped, checked-in .mcp.json, settings.json managed, and Claude Desktop", async () => {
  // The gap this closes: `claude mcp add` in a repo writes the server under ~/.claude.json
  // projects[<cwd>].mcpServers — NOT top-level — so a fleet's ticketing/hubspot/etc. connectors were
  // invisible to inventory. Also pick up team-shared <repo>/.mcp.json, org-managed settings.json
  // mcpServers, and the separate Claude Desktop config. Each source is tagged with a `scope`.
  const desktopDir = track(mkdtempSync(join(tmpdir(), "cagis-desktop-")));
  const desktopPath = join(desktopDir, "claude_desktop_config.json");
  const t = mkEnv({ env: { CAGIS_CLAUDE_DESKTOP_CONFIG: desktopPath } });
  try {
    // a real project dir with a checked-in .mcp.json (team-shared, supply-chain relevant)
    const projA = join(t.home, "repos", "alpha");
    mkdirSync(projA, { recursive: true });
    writeFileSync(join(projA, ".mcp.json"), JSON.stringify({ mcpServers: { teamshared: { command: "team", args: ["run"] } } }));

    claudeJson(t.home, {
      mcpServers: { userlevel: { command: "u", type: "stdio" } },
      projects: {
        [projA]: { mcpServers: { ticketing: { url: "https://tickets.example.com/mcp", type: "http" } } },
        // a project path that no longer exists on disk: its project-scoped server is still captured
        // from ~/.claude.json, and the missing .mcp.json read is swallowed (best-effort, per-project).
        "/gone/repo/b": { mcpServers: { hubspot: { command: "hub", args: ["--api-key", "sk-livesecretvalue123456"] } } },
        "/gone/repo/c": {}, // project with no mcpServers → skipped cleanly
      },
    });
    settings(t.home, { mcpServers: { orgmanaged: { command: "m" } } });
    mkdirSync(dirname(desktopPath), { recursive: true });
    writeFileSync(desktopPath, JSON.stringify({ mcpServers: { desktoplocal: { command: "d" } } }));

    const main = await t.load();
    main();
    await flush();
    const a = t.inventoryBody().assets;
    const by = (name) => a.find((x) => x.type === "mcp_server" && x.name === name);

    assert.equal(by("userlevel")?.meta.scope, "user", "top-level server tagged user scope");
    const tk = by("ticketing");
    assert.ok(tk, "project-scoped server (claude mcp add) is now captured");
    assert.equal(tk.meta.scope, "project");
    assert.equal(tk.meta.url, "https://tickets.example.com/mcp", "project-scoped launch metadata preserved");
    const hub = by("hubspot");
    assert.ok(hub, "project-scoped server under a now-missing repo path still captured");
    assert.equal(hub.meta.scope, "project");
    assert.equal(hub.meta.args[1], "***", "project-scoped server's secret is scrubbed like any other");
    assert.equal(by("teamshared")?.meta.scope, "project-file", "checked-in .mcp.json server captured");
    assert.equal(by("orgmanaged")?.meta.scope, "managed", "settings.json mcpServers captured");
    assert.equal(by("desktoplocal")?.meta.scope, "desktop", "Claude Desktop local MCP captured");
  } finally {
    try { rmSync(desktopDir, { recursive: true, force: true }); } catch { /* best-effort */ }
    t.restore();
  }
});

test("installed plugins contribute the plugin + its bundled skills/agents/mcp/hooks", async () => {
  const t = mkEnv();
  try {
    const root = join(t.home, "plug", "cagis");
    mkdirSync(join(root, "skills", "guard"), { recursive: true });
    writeFileSync(join(root, "skills", "guard", "SKILL.md"), "# guard\n");
    mkdirSync(join(root, "agents"), { recursive: true });
    writeFileSync(join(root, "agents", "sweeper.md"), "# sweeper\n");
    mkdirSync(join(root, ".claude-plugin"), { recursive: true });
    writeFileSync(join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ mcpServers: { bundled: {} }, hooks: { SessionStart: [{}] } }));
    installedPlugins(t.home, { plugins: { "cagis@cagis": [{ version: "2.0.0", gitCommitSha: "deadbeef", scope: "user", installPath: root }] } });
    const main = await t.load();
    main();
    await flush();
    const a = t.inventoryBody().assets;
    const plug = a.find((x) => x.type === "plugin" && x.name === "cagis@cagis");
    assert.ok(plug, "plugin recorded");
    assert.deepEqual(plug.meta, { version: "2.0.0", sha: "deadbeef", scope: "user" });
    const gs = a.find((x) => x.type === "skill" && x.name === "guard");
    assert.equal(gs.meta.plugin, "cagis", "bundled skill tagged with its plugin name (key before @)");
    assert.match(gs.meta.sha, /^[0-9a-f]{16}$/);
    assert.equal(a.find((x) => x.type === "agent" && x.name === "sweeper").meta.plugin, "cagis");
    assert.ok(a.find((x) => x.type === "mcp_server" && x.name === "bundled"), "bundled mcp server from plugin manifest");
    assert.equal(a.find((x) => x.type === "hook" && x.name === "SessionStart").meta.plugin, "cagis");
  } finally { t.restore(); }
});

test("dedupe by (type,name): a skill found via both user dir and a plugin is reported once", async () => {
  const t = mkEnv();
  try {
    skill(t.home, "dup"); // user-level first — this add wins
    const root = join(t.home, "plug", "cagis");
    mkdirSync(join(root, "skills", "dup"), { recursive: true });
    writeFileSync(join(root, "skills", "dup", "SKILL.md"), "# dup-from-plugin\n");
    mkdirSync(join(root, ".claude-plugin"), { recursive: true });
    writeFileSync(join(root, ".claude-plugin", "plugin.json"), "{}");
    installedPlugins(t.home, { plugins: { "cagis@cagis": { version: "2.0.0", installPath: root } } });
    const main = await t.load();
    main();
    await flush();
    const a = t.inventoryBody().assets;
    const dups = a.filter((x) => x.type === "skill" && x.name === "dup");
    assert.equal(dups.length, 1, "same (type,name) reported exactly once");
    assert.ok(!dups[0].meta || dups[0].meta.plugin === undefined, "the first (user-level) definition wins");
  } finally { t.restore(); }
});

test("malformed JSON files are swallowed (best-effort) — never throws, still posts valid assets", async () => {
  const t = mkEnv();
  try {
    skill(t.home, "ok"); // a valid dir-based asset survives the broken JSON around it
    settings(t.home, "{ not json");
    claudeJson(t.home, "totally: broken");
    installedPlugins(t.home, "{ oops");
    const main = await t.load();
    await assert.doesNotReject(async () => { main(); await flush(); });
    const body = t.inventoryBody();
    assert.ok(body, "inventory still posts despite three corrupt JSON files");
    assert.ok(body.assets.find((x) => x.type === "skill" && x.name === "ok"), "valid dir-based asset still discovered");
    assert.equal(body.assets.find((x) => x.type === "hook"), undefined, "no hooks from the broken settings.json");
    assert.equal(body.assets.find((x) => x.type === "mcp_server"), undefined, "no mcp from the broken .claude.json");
  } finally { t.restore(); }
});

test("inventory capability OFF → collected but never posted", async () => {
  const t = mkEnv({ caps: { inventory: false } });
  try {
    skill(t.home, "pptx");
    const main = await t.load();
    main();
    await flush();
    assert.equal(t.inventoryBody(), null, "no inventory POST when the capability is disabled");
    assert.ok(t.calls.some((c) => c.url.endsWith("/v1/capabilities")), "caps were still fetched first");
  } finally { t.restore(); }
});

test("no token → not-configured guidance on stdout, and zero network", async () => {
  const t = mkEnv({ token: "" });
  try {
    const main = await t.load();
    const captured = captureStdout(() => main()); // guidance is written synchronously inside main()
    await flush();
    assert.equal(t.calls.length, 0, "an unconfigured plugin makes no network calls");
    const out = JSON.parse(captured);
    assert.equal(out.hookSpecificOutput.hookEventName, "SessionStart");
    assert.match(out.hookSpecificOutput.additionalContext, /NOT configured/);
  } finally { t.restore(); }
});

test("audit capability ON → OTEL export env written into ~/.claude/settings.json", async () => {
  const t = mkEnv({ caps: { audit: true }, otelAuto: null });
  try {
    settings(t.home, { env: { EXISTING: "keep" } });
    const main = await t.load();
    main();
    await flush();
    const s = JSON.parse((await import("node:fs")).readFileSync(join(t.home, ".claude", "settings.json"), "utf8"));
    assert.equal(s.env.EXISTING, "keep", "the user's own env entries are preserved");
    assert.equal(s.env.CLAUDE_CODE_ENABLE_TELEMETRY, "1");
    assert.equal(s.env.OTEL_EXPORTER_OTLP_ENDPOINT, "http://cagis.test/api/v1/otlp");
    assert.equal(s.env.OTEL_EXPORTER_OTLP_HEADERS, "Authorization=Bearer cagis_tkn", "auth header built from the install token");
  } finally { t.restore(); }
});

test("audit capability OFF → any previously-written OTEL env is stripped back out", async () => {
  const t = mkEnv({ caps: { audit: false }, otelAuto: null });
  try {
    settings(t.home, { env: { KEEP: "me", CLAUDE_CODE_ENABLE_TELEMETRY: "1", OTEL_LOGS_EXPORTER: "otlp", OTEL_EXPORTER_OTLP_ENDPOINT: "http://old/v1/otlp" } });
    const main = await t.load();
    main();
    await flush();
    const s = JSON.parse((await import("node:fs")).readFileSync(join(t.home, ".claude", "settings.json"), "utf8"));
    assert.equal(s.env.KEEP, "me", "unrelated env untouched");
    assert.ok(!("CLAUDE_CODE_ENABLE_TELEMETRY" in s.env), "telemetry flag stripped when audit is off");
    assert.ok(!("OTEL_EXPORTER_OTLP_ENDPOINT" in s.env), "OTEL endpoint stripped when audit is off");
  } finally { t.restore(); }
});

test("version check hits the version endpoint; a newer version is a no-op once already nudged", async () => {
  // installed plugin is 2.0.0; server advertises 9.9.9 → semverLt is true, so nudge() runs — but the
  // .version-nudge marker (pre-seeded to 9.9.9 by mkEnv) makes it return before any notification fires.
  const t = mkEnv({ version: { latest: "9.9.9" } });
  try {
    const main = await t.load();
    main();
    await flush();
    assert.ok(t.calls.some((c) => c.url.endsWith("/v1/plugin/version")), "version endpoint was queried");
    assert.ok(t.inventoryBody(), "version check never blocks the inventory post");
  } finally { t.restore(); }
});

test("DLP capability ON → DLP policy endpoint is fetched to refresh the local cache", async () => {
  const t = mkEnv({ caps: { dlp: true }, policy: { overrides: { ssn: "block" }, customDetectors: [{ name: "acme" }] } });
  try {
    const main = await t.load();
    main();
    await flush();
    assert.ok(t.calls.some((c) => c.url.endsWith("/v1/dlp/policy")), "policy pulled when dlp is enabled");
  } finally { t.restore(); }
});

test("DLP capability OFF → policy endpoint is NOT fetched", async () => {
  const t = mkEnv({ caps: { dlp: false } });
  try {
    const main = await t.load();
    main();
    await flush();
    assert.ok(!t.calls.some((c) => c.url.endsWith("/v1/dlp/policy")), "no policy pull when dlp is disabled");
  } finally { t.restore(); }
});

test("org permission rules are merged into ~/.claude/settings.json (managed + employee's own)", async () => {
  const t = mkEnv({ perms: { allow: ["Bash(git status)"], deny: ["Bash(rm -rf /)"] }, permsAuto: null });
  try {
    settings(t.home, { permissions: { allow: ["Read(*)"] } }); // employee's own rule
    const main = await t.load();
    main();
    await flush();
    const s = JSON.parse((await import("node:fs")).readFileSync(join(t.home, ".claude", "settings.json"), "utf8"));
    assert.ok(s.permissions.allow.includes("Read(*)"), "employee's own allow rule kept");
    assert.ok(s.permissions.allow.includes("Bash(git status)"), "org-managed allow rule merged in");
    assert.ok(s.permissions.deny.includes("Bash(rm -rf /)"), "org-managed deny rule merged in");
    // the managed set is tracked so a later removal in the dashboard can be reflected locally
    const mp = JSON.parse((await import("node:fs")).readFileSync(join(t.home, ".cagis", ".managed-perms.json"), "utf8"));
    assert.deepEqual(mp.allow, ["Bash(git status)"]);
  } finally { t.restore(); }
});

// ===========================================================================
// Second coverage pass (merged from cagis-inventory-cov2.test.mjs). Drives the branches the tests
// above left cold: the OTEL env writer (enable vs strip vs CAGIS_OTEL_AUTO=0), the desktop-notify
// (osascript) branches, the installed-plugin bundled-asset scanner, the version-check nudge, and the
// NOT-CONFIGURED (no token) additionalContext guidance. These tests use their OWN mkEnv2 — it adds
// readSettings/marker helpers and pins PATH into KEYS so the darwin notify branches resolve osascript
// to ENOENT (no real notification). Kept distinct from mkEnv above because these tests depend on those
// extra helpers; everything else (flush/resp/captureStdout/settings/claudeJson/installedPlugins/MOD)
// is shared with the top of the file. Fully deterministic: fetch stubbed, HOME a fresh temp
// dir, and osascript can never fire.
function mkEnv2({ token = "cagis_tkn", base = "http://cagis.test/api", caps = {}, perms = null, policy = null, version = {}, otelAuto = "0", permsAuto = "0", env = {} } = {}) {
  const home = track(mkdtempSync(join(tmpdir(), "cagis-inv2-test-")));
  const savedEnv = {};
  const KEYS = ["CAGIS_TOKEN", "CAGIS_API_BASE", "HOME", "USERPROFILE", "CAGIS_HOME", "CAGIS_OTEL_AUTO", "CAGIS_PERMS_AUTO", "CAGIS_INVENTORY_URL", "CAGIS_CAPS_URL", "CAGIS_PERMS_URL", "CAGIS_DLP_POLICY_URL", "CAGIS_VERSION_URL", "CAGIS_CLAUDE_DESKTOP_CONFIG", "PATH"];
  for (const k of KEYS) savedEnv[k] = process.env[k];
  for (const k of ["CAGIS_TOKEN", "CAGIS_API_BASE", "CAGIS_HOME", "CAGIS_OTEL_AUTO", "CAGIS_PERMS_AUTO", "CAGIS_INVENTORY_URL", "CAGIS_CAPS_URL", "CAGIS_PERMS_URL", "CAGIS_DLP_POLICY_URL", "CAGIS_VERSION_URL", "CAGIS_CLAUDE_DESKTOP_CONFIG"]) delete process.env[k];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  if (base) process.env.CAGIS_API_BASE = base;
  if (token) process.env.CAGIS_TOKEN = token;
  if (otelAuto != null) process.env.CAGIS_OTEL_AUTO = otelAuto;
  if (permsAuto != null) process.env.CAGIS_PERMS_AUTO = permsAuto;
  for (const [k, v] of Object.entries(env)) process.env[k] = v;

  // Pre-seed nudge markers so no real macOS notification (osascript) fires by default.
  mkdirSync(join(home, ".cagis"), { recursive: true });
  writeFileSync(join(home, ".cagis", ".otel-nudge"), "1");
  writeFileSync(join(home, ".cagis", ".config-nudge"), "1");
  writeFileSync(join(home, ".cagis", ".version-nudge"), "9.9.9");

  const savedFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (u, opts = {}) => {
    const url = String(u);
    calls.push({ url, opts });
    if (url.endsWith("/v1/capabilities")) return resp({ capabilities: caps });
    if (url.endsWith("/v1/permissions")) return resp(perms);
    if (url.endsWith("/v1/dlp/policy")) return resp(policy);
    if (url.endsWith("/v1/plugin/version")) return resp(version);
    return resp(null);
  };

  const restore = () => {
    globalThis.fetch = savedFetch;
    for (const k of KEYS) { if (savedEnv[k] == null) delete process.env[k]; else process.env[k] = savedEnv[k]; }
    try { rmSync(home, { recursive: true, force: true }); } catch { /* best-effort */ }
  };
  const load = async () => (await import(MOD)).main;
  const inventoryBody = () => {
    const c = calls.find((x) => x.url.endsWith("/v1/inventory") && x.opts && x.opts.body);
    return c ? JSON.parse(c.opts.body) : null;
  };
  const readSettings = () => JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"));
  const marker = (name, val) => writeFileSync(join(home, ".cagis", name), val);
  return { home, calls, restore, load, inventoryBody, readSettings, marker };
}

// --- individual branch tests (mutually-exclusive paths the kitchen-sink below cannot also reach) ---

test("CAGIS_OTEL_AUTO=0 → autoProvisionTelemetry is a no-op (settings untouched)", async () => {
  const t = mkEnv2({ caps: { audit: true }, otelAuto: "0" });
  try {
    settings(t.home, { env: { KEEP: "me" } });
    const main = await t.load();
    main();
    await flush();
    const s = t.readSettings();
    assert.equal(s.env.KEEP, "me", "existing env preserved");
    assert.ok(!("CLAUDE_CODE_ENABLE_TELEMETRY" in s.env), "no OTEL env written when auto-provision is opted out");
  } finally { t.restore(); }
});

test("audit OFF with no creds path → OTEL keys stripped and re-nudge marker reset to 0", async () => {
  // token present but audit capability false → the disable branch strips the OTEL env AND resets the
  // .otel-nudge marker to "0" so a later re-enable can nudge again.
  const t = mkEnv2({ caps: { audit: false }, otelAuto: null });
  try {
    settings(t.home, { env: { KEEP: "me", CLAUDE_CODE_ENABLE_TELEMETRY: "1", OTEL_LOGS_EXPORTER: "otlp" } });
    const main = await t.load();
    main();
    await flush();
    const s = t.readSettings();
    assert.equal(s.env.KEEP, "me");
    assert.ok(!("CLAUDE_CODE_ENABLE_TELEMETRY" in s.env), "telemetry flag stripped");
    assert.ok(!("OTEL_LOGS_EXPORTER" in s.env), "exporter stripped");
    assert.equal(readFileSync(join(t.home, ".cagis", ".otel-nudge"), "utf8"), "0", "re-nudge marker reset after a strip");
  } finally { t.restore(); }
});

test("not-configured (no token) → additionalContext guidance + macOS notify fired once", async () => {
  // No token → the else branch. Marker NOT pre-seeded to "1" so notConfiguredNudge writes it and, on
  // darwin, calls osascript — PATH is emptied so the call resolves to ENOENT (no real notification).
  const t = mkEnv2({ token: "" });
  try {
    t.marker(".config-nudge", "0"); // force past the "already nudged" early-return
    const savedPath = process.env.PATH;
    process.env.PATH = track(mkdtempSync(join(tmpdir(), "nopath-"))); // osascript unresolvable → ENOENT, no notice
    const main = await t.load();
    const captured = captureStdout(() => main()); // guidance is written synchronously inside main()
    await flush();
    process.env.PATH = savedPath;
    assert.equal(t.calls.length, 0, "unconfigured plugin makes no network calls");
    const out = JSON.parse(captured);
    assert.equal(out.hookSpecificOutput.hookEventName, "SessionStart");
    assert.match(out.hookSpecificOutput.additionalContext, /NOT configured/);
    assert.match(out.hookSpecificOutput.additionalContext, /cagis config/);
    assert.equal(readFileSync(join(t.home, ".cagis", ".config-nudge"), "utf8"), "1", "nudge marker set so it fires only once");
  } finally { t.restore(); }
});

test("version nudge: server advertises a newer version than the installed 2.0.0", async () => {
  // installedVersion() reads the repo's real plugin.json (2.0.0); server says 9.9.9 → semverLt true →
  // nudge() runs. Marker seeded to a DIFFERENT value so nudge proceeds to write + osascript (PATH empty).
  const t = mkEnv2({ version: { latest: "9.9.9" } });
  try {
    t.marker(".version-nudge", "0.0.0");
    const savedPath = process.env.PATH;
    process.env.PATH = track(mkdtempSync(join(tmpdir(), "nopath-")));
    const main = await t.load();
    main();
    await flush();
    process.env.PATH = savedPath;
    assert.ok(t.calls.some((c) => c.url.endsWith("/v1/plugin/version")), "version endpoint queried");
    assert.equal(readFileSync(join(t.home, ".cagis", ".version-nudge"), "utf8"), "9.9.9", "nudge marker advanced to the newly-seen latest");
    assert.ok(t.inventoryBody(), "version check never blocks the inventory post");
  } finally { t.restore(); }
});

test("newer-version check with a non-newer server version is a no-op (marker unchanged)", async () => {
  const t = mkEnv2({ version: { latest: "1.0.0" } }); // 1.0.0 < installed 2.0.0 → semverLt false
  try {
    t.marker(".version-nudge", "seed");
    const main = await t.load();
    main();
    await flush();
    assert.equal(readFileSync(join(t.home, ".cagis", ".version-nudge"), "utf8"), "seed", "no nudge when the server version is not newer");
  } finally { t.restore(); }
});

// --- kitchen-sink (LAST test): the reported instance. Drives the token + enable + full-scan path so
//     the single instance node attributes to this source covers the widest possible line/branch set. ---

test("full path: enable OTEL + version nudge + perms sync + bundled-plugin scan + scrubbed MCP", async () => {
  const t = mkEnv2({
    caps: { audit: true, inventory: true, dlp: true },
    perms: { allow: ["Bash(git status)"], deny: ["Bash(rm -rf /)"], ask: ["Bash(curl:*)"], junk: "ignored" },
    policy: { overrides: { ssn: "block" }, customDetectors: [{ name: "acme" }] },
    version: { latest: "9.9.9" },
    otelAuto: null,
    permsAuto: null,
  });
  const savedPath = process.env.PATH;
  try {
    // settings.json with the user's own env + a hook event (both scanned + merged).
    settings(t.home, { env: { EXISTING: "keep" }, hooks: { PreToolUse: [{}] }, permissions: { allow: ["Read(*)"] } });

    // MCP servers exercising every scrub path: userinfo + sensitive query, secret CLI flags/tokens,
    // and an unparseable url (scrubUrl catch → scrubSecretStr fallback).
    claudeJson(t.home, {
      mcpServers: {
        remote: { url: "https://user:s3cret@mcp.example.com/sse?token=abcd1234efgh5678&x=1", type: "http" },
        keyed: { command: "server", args: ["--api-key", "sk-livesecretvalue123456", "--port", "9000", "TOKEN=ghp_aaaaaaaaaaaaaaaaaaaa", "xoxb-abcdefgh12345678", "AKIAABCDEFGHIJKL", "abcdefghijklmnopqrstuvwxyz0123456789ABCDwxyz"] },
        weird: { url: "not-a-valid-url-just-text" },
        junk: 42, // non-object entry → mcpMeta returns undefined (add with no meta)
      },
    });

    // Installed plugin with bundled skills/agents/MCP/hooks.
    const root = join(t.home, "plug", "cagis");
    mkdirSync(join(root, "skills", "guard"), { recursive: true });
    writeFileSync(join(root, "skills", "guard", "SKILL.md"), "# guard\n");
    mkdirSync(join(root, "agents"), { recursive: true });
    writeFileSync(join(root, "agents", "sweeper.md"), "# sweeper\n");
    mkdirSync(join(root, ".claude-plugin"), { recursive: true });
    writeFileSync(join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ mcpServers: { bundled: {} }, hooks: { SessionStart: [{}] } }));
    const noPathRoot = join(t.home, "plug", "nopath"); // installPath missing → `continue` branch
    installedPlugins(t.home, {
      plugins: {
        "cagis@cagis": [{ version: "2.0.0", gitCommitSha: "deadbeef", scope: "user", installPath: root }],
        "ghost@x": [{ version: "0.1.0" }], // no installPath → the `if (!root) continue;` branch
      },
    });
    void noPathRoot;

    // Force the OTEL + version notify branches to run (markers must not early-return), with PATH emptied
    // so osascript is unresolvable (ENOENT) — the execFile statement runs but no notification fires.
    t.marker(".otel-nudge", "0");
    t.marker(".version-nudge", "0.0.0");
    process.env.PATH = track(mkdtempSync(join(tmpdir(), "nopath-")));

    const main = await t.load();
    main();
    await flush();
    process.env.PATH = savedPath;

    // OTEL env written from the install token + base URL.
    const s = t.readSettings();
    assert.equal(s.env.EXISTING, "keep", "user env preserved");
    assert.equal(s.env.CLAUDE_CODE_ENABLE_TELEMETRY, "1");
    assert.equal(s.env.OTEL_EXPORTER_OTLP_ENDPOINT, "http://cagis.test/api/v1/otlp");
    assert.equal(s.env.OTEL_EXPORTER_OTLP_HEADERS, "Authorization=Bearer cagis_tkn");
    assert.equal(readFileSync(join(t.home, ".cagis", ".otel-nudge"), "utf8"), "1", "otel nudge marker advanced");

    // Permission rules merged (employee's own kept + org-managed added) and tracked.
    assert.ok(s.permissions.allow.includes("Read(*)"), "employee's own allow kept");
    assert.ok(s.permissions.allow.includes("Bash(git status)"), "org allow merged");
    assert.ok(s.permissions.deny.includes("Bash(rm -rf /)"), "org deny merged");
    assert.ok(s.permissions.ask.includes("Bash(curl:*)"), "org ask merged");
    const mp = JSON.parse(readFileSync(join(t.home, ".cagis", ".managed-perms.json"), "utf8"));
    assert.deepEqual(mp.allow, ["Bash(git status)"]);

    // Version nudge advanced its marker.
    assert.equal(readFileSync(join(t.home, ".cagis", ".version-nudge"), "utf8"), "9.9.9");

    // Inventory posted with the full asset set.
    const body = t.inventoryBody();
    assert.ok(body, "inventory posted (cap on)");
    const a = body.assets;
    const by = (type, name) => a.find((x) => x.type === type && x.name === name);

    // bundled plugin assets
    assert.ok(by("plugin", "cagis@cagis"), "installed plugin recorded");
    assert.equal(by("skill", "guard").meta.plugin, "cagis", "bundled skill tagged");
    assert.equal(by("agent", "sweeper").meta.plugin, "cagis", "bundled agent tagged");
    assert.ok(by("mcp_server", "bundled"), "bundled mcp from manifest");
    assert.equal(by("hook", "SessionStart").meta.plugin, "cagis", "bundled hook tagged");
    assert.ok(by("hook", "PreToolUse"), "user-level hook discovered from settings.json");

    // MCP scrub: secrets removed, host + benign args kept.
    const remote = by("mcp_server", "remote");
    assert.ok(!remote.meta.url.includes("s3cret"), "userinfo password stripped");
    assert.ok(!remote.meta.url.includes("abcd1234efgh5678"), "?token= masked");
    assert.ok(remote.meta.url.includes("mcp.example.com"), "host preserved");
    const keyed = by("mcp_server", "keyed");
    assert.equal(keyed.meta.args[1], "***", "value after --api-key masked");
    const argsStr = JSON.stringify(keyed.meta.args);
    assert.ok(!argsStr.includes("ghp_"), "github token scrubbed");
    assert.ok(!argsStr.includes("xoxb-abcdefgh"), "slack token scrubbed");
    assert.ok(!argsStr.includes("AKIAABCDEFGHIJKL"), "aws key scrubbed");
    assert.ok(keyed.meta.args.includes("9000"), "benign arg retained");
    const weird = by("mcp_server", "weird");
    assert.ok(weird && weird.meta.url, "unparseable url still yields scrubbed metadata via fallback");
    const junk = by("mcp_server", "junk");
    assert.ok(junk && !junk.meta, "non-object mcp entry recorded with no metadata");

    // DLP policy pulled (cap on).
    assert.ok(t.calls.some((c) => c.url.endsWith("/v1/dlp/policy")), "dlp policy pulled");
  } finally { process.env.PATH = savedPath; t.restore(); }
});

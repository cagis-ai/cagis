// Additional UsersService + WebhooksService unit tests — run on `node --test` against the COMPILED
// services (dist/), with MOCK Sequelize models injected via the constructor. No DB, no network.
//
// This file lifts the two services over the ≥95% line-coverage floor by exercising the methods and
// branches the sibling suites (users-service.test.mjs / webhooks-service.test.mjs) leave uncovered:
//   UsersService  — getRoutingForGateway precedence, overrideBudgets, effectiveCapabilities,
//                   rotateToken/revealToken crypto roundtrip, setPassword/setEmail/updateRole,
//                   findById/findByTokenHash, remove, team budget getters/setters, user routing setter,
//                   normEmail valid path, updateTeam non-unique-error rethrow.
//   WebhooksService — normEvents narrowing, mask() shape, update()'s config-recompute + secret-rotation
//                   + url-repoint + no-op branches, remove(), test() probe (no health mutation).
//
// Deterministic only: we assert invariants / roundtrips / thrown errors and capture update() args with a
// spy — never the value of a randomly-generated token/secret. Requires `npm run build` (dist/ must exist).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createHmac } from "node:crypto";

// SESSION_SECRET keys the AES envelope used by encrypt/decryptSecret — set it before importing crypto.
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "test-session-secret-services-more-0123456789";

const require = createRequire(import.meta.url);
const { UsersService } = require("../dist/users/users.service.js");
const { WebhooksService, WEBHOOK_EVENTS } = require("../dist/webhooks/webhooks.service.js");
const { encryptSecret, decryptSecret } = require("../dist/common/crypto.js");
const ssrfMod = require("../dist/common/ssrf.js");

// ─────────────────────────────────── users mock plumbing ───────────────────────────────────
// A plain object standing in for a Sequelize model: each method returns a canned value (or the result
// of a canned function) and records its calls so a test can assert exactly what was written.
function usersModel(o = {}) {
  const calls = { findByPk: [], findOne: [], findAll: [], create: [], update: [], destroy: [], count: 0 };
  const canned = (v, ...args) => (typeof v === "function" ? v(...args) : v);
  return {
    _calls: calls,
    findByPk: async (id) => { calls.findByPk.push(id); return canned(o.findByPk, id) ?? null; },
    findOne: async (q) => { calls.findOne.push(q); return canned(o.findOne, q) ?? null; },
    findAll: async (q) => { calls.findAll.push(q); return canned(o.findAll, q) ?? []; },
    create: async (v) => { calls.create.push(v); return canned(o.create, v) ?? v; },
    update: async (patch, opts) => { calls.update.push({ patch, opts }); return canned(o.update, patch, opts) ?? [1]; },
    destroy: async (opts) => { calls.destroy.push(opts); return canned(o.destroy, opts) ?? 1; },
    count: async () => o.count ?? 0,
  };
}
function svc({ users = {}, orgs = {}, teams = {}, packages = {} } = {}) {
  const u = usersModel(users), o = usersModel(orgs), t = usersModel(teams), p = usersModel(packages);
  const s = new UsersService(u, o, t, p); // packages mock defaults to no-package → all-on tier baseline
  return Object.assign(s, { _users: u, _orgs: o, _teams: t, _packages: p });
}

// ═══════════════════════════════ UsersService ═══════════════════════════════

// ── getRoutingForGateway: most-specific non-null level wins (user → team → org) ──
test("getRoutingForGateway: user policy wins over team+org and its key is decrypted", async () => {
  const s = svc({
    users: { findOne: () => ({ id: "u1", routingPolicy: { enabled: true, providers: { p: { keyEnc: encryptSecret("user-key") } } } }) },
    teams: { findOne: () => ({ id: "t1", routingPolicy: { enabled: true, providers: { p: { keyEnc: encryptSecret("team-key") } } } }) },
    orgs: { findByPk: () => ({ routingPolicy: { enabled: true, providers: { p: { keyEnc: encryptSecret("org-key") } } } }) },
  });
  const g = await s.getRoutingForGateway("org1", "u1", "t1");
  assert.equal(g.enabled, true);
  assert.equal(g.providers.p.key, "user-key");
});

test("getRoutingForGateway: falls to team when user policy is null, then to org", async () => {
  const teamWins = svc({
    users: { findOne: () => ({ id: "u1", routingPolicy: null }) },
    teams: { findOne: () => ({ id: "t1", routingPolicy: { enabled: true, providers: { p: { keyEnc: encryptSecret("team-key") } } } }) },
    orgs: { findByPk: () => ({ routingPolicy: { enabled: true, providers: { p: { keyEnc: encryptSecret("org-key") } } } }) },
  });
  assert.equal((await teamWins.getRoutingForGateway("org1", "u1", "t1")).providers.p.key, "team-key");

  const orgWins = svc({
    users: { findOne: () => ({ id: "u1", routingPolicy: null }) },
    teams: { findOne: () => ({ id: "t1", routingPolicy: null }) },
    orgs: { findByPk: () => ({ routingPolicy: { enabled: true, providers: { p: { keyEnc: encryptSecret("org-key") } } } }) },
  });
  assert.equal((await orgWins.getRoutingForGateway("org1", "u1", "t1")).providers.p.key, "org-key");
});

test("getRoutingForGateway: nothing configured anywhere → { enabled: false }", async () => {
  const s = svc({ orgs: { findByPk: () => ({ routingPolicy: null }) } });
  assert.deepEqual(await s.getRoutingForGateway("org1", null, null), { enabled: false });
});

// ── overrideBudgets: {team,user}, each null unless that level set a budgetPolicy ──
test("overrideBudgets: returns normalized team+user overrides, null where unset", async () => {
  const s = svc({
    users: { findOne: () => ({ id: "u1", budgetPolicy: { enabled: true, monthlyUsdLimit: 50 } }) },
    teams: { findOne: () => ({ id: "t1", budgetPolicy: null }) },
  });
  const o = await s.overrideBudgets("org1", "u1", "t1");
  assert.equal(o.user.monthlyUsdLimit, 50);
  assert.equal(o.user.onExceed, "block", "normalized default");
  assert.equal(o.team, null, "team level had no override");
});

test("overrideBudgets: no ids → both null (no lookups)", async () => {
  const s = svc();
  assert.deepEqual(await s.overrideBudgets("org1", null, null), { team: null, user: null });
  assert.equal(s._users._calls.findOne.length, 0);
  assert.equal(s._teams._calls.findOne.length, 0);
});

// ── effectiveCapabilities: a cap is on only if BOTH org and user allow it ──
test("effectiveCapabilities: org-disabled OR user-disabled → off; both-allow → on", async () => {
  const s = svc({ orgs: { findByPk: () => ({ capabilities: { gate: false } }) } });
  const caps = await s.effectiveCapabilities({ orgId: "org1", capabilities: { dlp: false } });
  assert.equal(caps.gate, false, "org disabled");
  assert.equal(caps.dlp, false, "user disabled");
  assert.equal(caps.audit, true, "both allow");
});

// ── rotateToken / revealToken: hash + AES-encrypted copy, roundtrip ──
test("rotateToken: writes an auth hash AND an encrypted copy; the copy decrypts to the returned token", async () => {
  const s = svc({ users: {} });
  const token = await s.rotateToken("u1");
  assert.equal(typeof token, "string");
  const patch = s._users._calls.update.at(-1).patch;
  assert.ok(patch.apiTokenHash, "hash stored for auth lookups");
  assert.ok(patch.apiTokenEnc, "encrypted copy stored for reveal");
  assert.notEqual(patch.apiTokenEnc, token, "the stored copy is ciphertext, not the raw token");
  assert.notEqual(patch.apiTokenHash, token, "the hash is not the raw token");
  assert.equal(decryptSecret(patch.apiTokenEnc), token, "encrypted copy roundtrips to the raw token");
  assert.deepEqual(s._users._calls.update.at(-1).opts, { where: { id: "u1" } });
});

test("revealToken: null when no encrypted copy; decrypts the copy when present; null on corrupt blob", async () => {
  assert.equal(await svc({ users: { findByPk: () => ({ apiTokenEnc: null }) } }).revealToken("u1"), null);
  const enc = encryptSecret("cagis_reveal_me_123");
  assert.equal(await svc({ users: { findByPk: () => ({ apiTokenEnc: enc }) } }).revealToken("u1"), "cagis_reveal_me_123");
  assert.equal(await svc({ users: { findByPk: () => ({ apiTokenEnc: "garbage" }) } }).revealToken("u1"), null);
});

// ── setPassword / setEmail / updateRole ──
test("setPassword: writes a passwordHash (never the plaintext), scoped by id", async () => {
  const s = svc({ users: {} });
  await s.setPassword("u1", "hunter2");
  const { patch, opts } = s._users._calls.update.at(-1);
  assert.ok(patch.passwordHash, "hash written");
  assert.notEqual(patch.passwordHash, "hunter2", "plaintext never stored");
  assert.deepEqual(opts, { where: { id: "u1" } });
});

test("setEmail: normalizes + stores a valid email (normEmail happy path) and returns the public view", async () => {
  const s = svc({ users: { findByPk: () => ({ id: "u1", username: "neo", email: "neo@x.com", role: "member" }) } });
  const out = await s.setEmail("u1", "  Neo@X.com  ");
  assert.equal(s._users._calls.update.at(-1).patch.email, "Neo@X.com", "trimmed, validated, stored");
  assert.equal("passwordHash" in out, false, "public view omits secrets");
  assert.equal(out.username, "neo");
});

test("setEmail: a malformed email is rejected at the boundary (BadRequest), nothing written", async () => {
  const s = svc({ users: {} });
  await assert.rejects(() => s.setEmail("u1", "not-an-email"), /Invalid email address/);
  assert.equal(s._users._calls.update.length, 0);
});

test("updateRole: persists the role and returns the refreshed public view", async () => {
  const s = svc({ users: { findByPk: () => ({ id: "u1", username: "a", role: "admin" }) } });
  const out = await s.updateRole("u1", "admin");
  assert.equal(s._users._calls.update.at(-1).patch.role, "admin");
  assert.equal(out.role, "admin");
});

// ── findById / findByTokenHash / remove ──
test("findById: delegates to users.findByPk(id)", async () => {
  const s = svc({ users: { findByPk: () => ({ id: "u1" }) } });
  const u = await s.findById("u1");
  assert.equal(u.id, "u1");
  assert.deepEqual(s._users._calls.findByPk, ["u1"]);
});

test("findByTokenHash: looks up by apiTokenHash", async () => {
  const s = svc({ users: { findOne: () => ({ id: "u9" }) } });
  const u = await s.findByTokenHash("abc123");
  assert.equal(u.id, "u9");
  assert.deepEqual(s._users._calls.findOne.at(-1), { where: { apiTokenHash: "abc123" } });
});

test("remove: destroys the user scoped by id", async () => {
  const s = svc({ users: {} });
  await s.remove("u1");
  assert.deepEqual(s._users._calls.destroy.at(-1), { where: { id: "u1" } });
});

// ── team budget getter/setter + user routing setter ──
test("getTeamBudgetPolicy: normalizes stored budget and flags inherits", async () => {
  const set = svc({ teams: { findOne: () => ({ id: "t1", budgetPolicy: { enabled: true, monthlyUsdLimit: 200 } }) } });
  const b = await set.getTeamBudgetPolicy("org1", "t1");
  assert.equal(b.monthlyUsdLimit, 200);
  assert.equal(b.onExceed, "block");
  assert.equal(b.inherits, false, "team has its own budget");

  const inh = svc({ teams: { findOne: () => ({ id: "t1", budgetPolicy: null }) } });
  const b2 = await inh.getTeamBudgetPolicy("org1", "t1");
  assert.equal(b2.inherits, true, "null budget → inherits");
  assert.equal(b2.enabled, false);
});

test("getTeamBudgetPolicy: unknown team → NotFound", async () => {
  await assert.rejects(() => svc({ teams: { findOne: () => null } }).getTeamBudgetPolicy("org1", "t404"), /team not found/);
});

test("setTeamBudgetPolicy: persists a real cap at team level (org-scoped write)", async () => {
  const s = svc({ teams: { findOne: () => ({ id: "t1", budgetPolicy: null }) } });
  await s.setTeamBudgetPolicy("org1", "t1", { enabled: true, monthlyUsdLimit: 300, onExceed: "warn" });
  const { patch, opts } = s._teams._calls.update.at(-1);
  assert.equal(patch.budgetPolicy.monthlyUsdLimit, 300);
  assert.equal(patch.budgetPolicy.onExceed, "warn");
  assert.deepEqual(opts, { where: { id: "t1", orgId: "org1" } });
});

test("setTeamBudgetPolicy: an empty override collapses to null (re-inherits from org)", async () => {
  const s = svc({ teams: { findOne: () => ({ id: "t1", budgetPolicy: { enabled: true } }) } });
  await s.setTeamBudgetPolicy("org1", "t1", { enabled: false });
  assert.equal(s._teams._calls.update.at(-1).patch.budgetPolicy, null);
});

test("setUserRoutingPolicy: encrypts a fresh key and writes the normalized policy (user-scoped)", async () => {
  const s = svc({ users: { findOne: () => ({ id: "u1", role: "member", routingPolicy: null }) } });
  const out = await s.setUserRoutingPolicy("org1", "u1", { enabled: true, primary: "anthropic", providers: { p: { type: "anthropic", key: "sk-user-secret" } } });
  const { patch, opts } = s._users._calls.update.at(-1);
  assert.ok(patch.routingPolicy.providers.p.keyEnc, "fresh key encrypted");
  assert.equal("key" in patch.routingPolicy.providers.p, false, "raw key never stored");
  assert.equal(decryptSecret(patch.routingPolicy.providers.p.keyEnc), "sk-user-secret", "keyEnc roundtrips");
  assert.deepEqual(opts, { where: { id: "u1", orgId: "org1" } });
  assert.equal("inherits" in out, true, "returns the masked self view");
});

test("setUserRoutingPolicy: a super_admin user is invisible → NotFound (never a policy target)", async () => {
  const s = svc({ users: { findOne: () => ({ id: "u1", role: "super_admin", routingPolicy: null }) } });
  await assert.rejects(() => s.setUserRoutingPolicy("org1", "u1", { enabled: true }), /user not found/);
});

// ── updateTeam: a non-unique DB error is re-thrown, not masked as Conflict ──
test("updateTeam: a non-unique update error propagates unchanged (not a Conflict)", async () => {
  const s = svc({ teams: { findOne: () => ({ id: "t1", orgId: "org1" }), update: () => { throw new Error("disk on fire"); } } });
  await assert.rejects(() => s.updateTeam("org1", "t1", { name: "Renamed" }), /disk on fire/);
});

// ═══════════════════════════════ WebhooksService ═══════════════════════════════

// Belt-and-suspenders: neither create/update nor test() touch global fetch (delivery uses ssrfSafeFetch),
// but stub it so nothing can silently reach the network. Restored at the end of the run.
const origFetch = globalThis.fetch;
globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => "" });
test.after(() => { globalThis.fetch = origFetch; });

// Swap ssrfMod.ssrfSafeFetch for the duration of fn — webhooks.service calls it as ssrf_1.ssrfSafeFetch
// on this same cached module object, so replacing the property intercepts delivery.
async function withFetch(stub, fn) {
  const orig = ssrfMod.ssrfSafeFetch;
  ssrfMod.ssrfSafeFetch = stub;
  try { return await fn(); } finally { ssrfMod.ssrfSafeFetch = orig; }
}
async function withAllowPrivate(on, fn) {
  const prev = process.env.CAGIS_WEBHOOK_ALLOW_PRIVATE;
  if (on) process.env.CAGIS_WEBHOOK_ALLOW_PRIVATE = "1"; else delete process.env.CAGIS_WEBHOOK_ALLOW_PRIVATE;
  try { return await fn(); } finally {
    if (prev === undefined) delete process.env.CAGIS_WEBHOOK_ALLOW_PRIVATE;
    else process.env.CAGIS_WEBHOOK_ALLOW_PRIVATE = prev;
  }
}

// Mock Webhook model with call tracking. `o` supplies canned return values / functions.
function hooksModel(o = {}) {
  const calls = { count: 0, findAll: 0, findOne: 0, create: [], update: [], destroy: 0 };
  const val = (v) => (typeof v === "function" ? v() : v);
  return {
    _calls: calls,
    count: async () => { calls.count++; return o.count ?? 0; },
    findAll: async () => { calls.findAll++; return val(o.findAll) ?? []; },
    findOne: async () => { calls.findOne++; return val(o.findOne) ?? null; },
    create: async (row) => { calls.create.push(row); return { ...row }; },
    update: async (patch, opts) => { calls.update.push({ patch, opts }); return [1]; },
    destroy: async () => { calls.destroy++; return o.destroy ?? 0; },
  };
}
const PUBLIC_URL = "https://93.184.216.34/collect"; // IP literal → guardUrl validates without DNS
const GUID = "12345678-1234-1234-1234-1234567890ab";

// ── normEvents: undefined/null/non-array → ALL; explicit array filtered to known; empty stays empty ──
test("normEvents: omitted → ALL known events; null/non-array → ALL", async () => {
  const m = hooksModel({ count: 0 });
  await new WebhooksService(m).create("o", { url: PUBLIC_URL });
  assert.deepEqual(m._calls.create[0].events, [...WEBHOOK_EVENTS]);
  const m2 = hooksModel({ count: 0 });
  await new WebhooksService(m2).create("o", { url: PUBLIC_URL, events: null });
  assert.deepEqual(m2._calls.create[0].events, [...WEBHOOK_EVENTS]);
  const m3 = hooksModel({ count: 0 });
  await new WebhooksService(m3).create("o", { url: PUBLIC_URL, events: "request.blocked" });
  assert.deepEqual(m3._calls.create[0].events, [...WEBHOOK_EVENTS], "a non-array is treated as omitted");
});

test("normEvents: explicit array is filtered to known events; an explicit empty stays empty (never broadened)", async () => {
  const m = hooksModel({ count: 0 });
  await new WebhooksService(m).create("o", { url: PUBLIC_URL, events: ["pii.detected", "bogus", "pii.detected"] });
  assert.deepEqual(m._calls.create[0].events, ["pii.detected"], "deduped + unknown dropped");
  const m2 = hooksModel({ count: 0 });
  await new WebhooksService(m2).create("o", { url: PUBLIC_URL, events: [] });
  assert.deepEqual(m2._calls.create[0].events, [], "empty subscription stays empty");
});

// ── mask(): hasSecret from secretEnc; defaults for missing fields (via list) ──
test("mask: hasSecret reflects secretEnc; missing fields default; secretEnc never leaks", async () => {
  const rows = [
    { id: "a", orgId: "o", kind: "generic", url: PUBLIC_URL, config: null, events: null, enabled: true, secretEnc: "iv:tag:ct", createdAt: new Date(0) },
    { id: "b", orgId: "o", kind: "datadog", url: "https://x", config: { service: "s" }, events: ["pii.detected"], enabled: false, secretEnc: null, failureCount: 4, createdAt: new Date(0) },
  ];
  const out = await new WebhooksService(hooksModel({ findAll: rows })).list("o");
  assert.equal(out.webhooks[0].hasSecret, true);
  assert.deepEqual(out.webhooks[0].events, [], "null events → []");
  assert.deepEqual(out.webhooks[0].config, {}, "null config → {}");
  assert.equal(out.webhooks[0].failureCount, 0, "missing failureCount → 0");
  assert.equal(out.webhooks[0].description, "");
  assert.equal(out.webhooks[0].lastStatus, null);
  assert.equal(out.webhooks[1].hasSecret, false);
  assert.equal(out.webhooks[1].failureCount, 4);
  for (const w of out.webhooks) assert.ok(!("secretEnc" in w));
});

// ── update(): not found → NotFound ──
test("update: unknown webhook → NotFoundException", async () => {
  await assert.rejects(() => new WebhooksService(hooksModel({ findOne: null })).update("o", "missing", { enabled: false }), /webhook not found/);
});

// ── update(): config recompute per kind (the whole `if (body.config !== undefined)` block) ──
test("update generic: a config patch is sanitized + stored; no url recompute for generic", async () => {
  const row = { id: "w1", orgId: "o", kind: "generic", url: PUBLIC_URL, config: { keep: "x" } };
  const m = hooksModel({ findOne: () => row });
  await new WebhooksService(m).update("o", "w1", { config: { anything: 1 } });
  const patch = m._calls.update[0].patch;
  assert.deepEqual(patch.config, {}, "generic has no config schema → sanitizes to {}");
  assert.equal("url" in patch, false, "generic config change never recomputes the url");
});

test("update syslog: a config patch recomputes the derived tls://host:port url + guards the host", async () => {
  const row = { id: "w1", orgId: "o", kind: "syslog", url: "tls://93.184.216.34:6514", config: { host: "93.184.216.34" } };
  const m = hooksModel({ findOne: () => row });
  await new WebhooksService(m).update("o", "w1", { config: { port: 6514, tls: true } });
  const patch = m._calls.update[0].patch;
  assert.equal(patch.url, "tls://93.184.216.34:6514", "url recomputed from merged host+port");
  assert.equal(patch.config.host, "93.184.216.34");
});

test("update syslog: a config patch that clears the host → BadRequest (syslog host is required)", async () => {
  const row = { id: "w1", orgId: "o", kind: "syslog", url: "tls://93.184.216.34:6514", config: {} };
  const m = hooksModel({ findOne: () => row });
  await assert.rejects(() => new WebhooksService(m).update("o", "w1", { config: { tls: false } }), /syslog host is required/);
  assert.equal(m._calls.update.length, 0, "nothing persisted when the merged config has no host");
});

test("update sentinel: a config patch re-derives the ingest url from the workspace GUID", async () => {
  await withAllowPrivate(true, async () => {
    const row = { id: "w1", orgId: "o", kind: "sentinel", url: `https://${GUID}.ods.opinsights.azure.com/api/logs`, config: { workspaceId: GUID } };
    const m = hooksModel({ findOne: () => row });
    await new WebhooksService(m).update("o", "w1", { config: { logType: "MyLog" } });
    const patch = m._calls.update[0].patch;
    assert.ok(patch.url.startsWith(`https://${GUID}.ods.opinsights.azure.com/api/logs`), "url derived from GUID, not from a raw url");
    assert.equal(patch.config.logType, "MyLog");
  });
});

test("update sentinel: a config patch with an invalid workspace GUID → BadRequest, nothing written", async () => {
  const row = { id: "w1", orgId: "o", kind: "sentinel", url: `https://${GUID}.ods.opinsights.azure.com/api/logs`, config: { workspaceId: GUID } };
  const m = hooksModel({ findOne: () => row });
  await assert.rejects(() => new WebhooksService(m).update("o", "w1", { config: { workspaceId: "not-a-guid" } }), /workspace ID/);
  assert.equal(m._calls.update.length, 0);
});

// ── update(): url repoint (success), event/enabled/description patch, no-op, secret rotation ──
test("update generic: repoints to a new public url + patches events/enabled/description in one call", async () => {
  const row = { id: "w1", orgId: "o", kind: "generic", url: PUBLIC_URL, config: {} };
  const m = hooksModel({ findOne: () => row });
  await new WebhooksService(m).update("o", "w1", { url: "https://93.184.216.34/other", events: ["pii.detected", "bogus"], enabled: false, description: "  hi  " });
  const patch = m._calls.update[0].patch;
  assert.equal(patch.url, "https://93.184.216.34/other", "generic url override honored after the SSRF guard");
  assert.deepEqual(patch.events, ["pii.detected"], "events re-normalized");
  assert.equal(patch.enabled, false);
  assert.equal(patch.description, "hi", "description trimmed");
});

test("update: an empty patch is a no-op — no write, but returns the (masked) fresh row", async () => {
  const row = { id: "w1", orgId: "o", kind: "generic", url: PUBLIC_URL, config: {}, events: [...WEBHOOK_EVENTS], enabled: true };
  const m = hooksModel({ findOne: () => row });
  const res = await new WebhooksService(m).update("o", "w1", {});
  assert.equal(m._calls.update.length, 0, "nothing to patch → no update issued");
  assert.equal(res.webhook.id, "w1");
});

test("update generic: rotateSecret mints + returns a new signing secret, re-encrypted", async () => {
  const row = { id: "w1", orgId: "o", kind: "generic", url: PUBLIC_URL, config: {}, events: [...WEBHOOK_EVENTS] };
  const m = hooksModel({ findOne: () => row });
  const res = await new WebhooksService(m).update("o", "w1", { rotateSecret: true });
  assert.ok(res.signingSecret, "a fresh signing secret is returned once");
  assert.equal(decryptSecret(m._calls.update[0].patch.secretEnc), res.signingSecret, "stored ciphertext decrypts to it");
});

test("update splunk_hec: a supplied token rotates the encrypted vendor key (no signing secret)", async () => {
  const row = { id: "w1", orgId: "o", kind: "splunk_hec", url: PUBLIC_URL, config: {} };
  const m = hooksModel({ findOne: () => row });
  const res = await new WebhooksService(m).update("o", "w1", { token: "NEW-HEC-TOKEN" });
  assert.equal(decryptSecret(m._calls.update[0].patch.secretEnc), "NEW-HEC-TOKEN");
  assert.ok(!res.signingSecret, "SIEM connectors reveal nothing");
});

// ── guardUrl / guardSyslogHost on-prem (allowPrivate) branches ──
test("guardUrl (allowPrivate): a malformed repoint url → BadRequest (not a valid URL)", async () => {
  await withAllowPrivate(true, async () => {
    const row = { id: "w1", orgId: "o", kind: "generic", url: PUBLIC_URL, config: {} };
    const m = hooksModel({ findOne: () => row });
    await assert.rejects(() => new WebhooksService(m).update("o", "w1", { url: "notaurl" }), /not a valid URL/);
    assert.equal(m._calls.update.length, 0);
  });
});

test("guardSyslogHost (allowPrivate): an internal syslog host is accepted on-prem", async () => {
  await withAllowPrivate(true, async () => {
    const m = hooksModel({ count: 0 });
    await new WebhooksService(m).create("o", { kind: "syslog", config: { host: "10.0.0.5", tls: false } });
    assert.equal(m._calls.create[0].url, "tcp://10.0.0.5:514", "private host allowed under the on-prem flag");
  });
});

// ── remove() ──
test("remove: not found → NotFoundException; success → { ok: true }", async () => {
  await assert.rejects(() => new WebhooksService(hooksModel({ destroy: 0 })).remove("o", "x"), /webhook not found/);
  assert.deepEqual(await new WebhooksService(hooksModel({ destroy: 1 })).remove("o", "x"), { ok: true });
});

// ── test(): probe sends ONE synthetic event via deliverOne WITHOUT mutating health counters ──
test("test(): missing row → NotFound", async () => {
  await assert.rejects(() => new WebhooksService(hooksModel({ findOne: null })).test("o", "x"), /webhook not found/);
});

test("test(): delivers one probe and never writes health counters (success case)", async () => {
  const row = { id: "w", orgId: "o", kind: "generic", url: PUBLIC_URL, secretEnc: encryptSecret("s"), config: {}, events: [...WEBHOOK_EVENTS], enabled: true, failureCount: 9 };
  const m = hooksModel({ findOne: () => row });
  let seen = null;
  const res = await withFetch(async (url, opts) => { seen = { url, opts }; return { ok: true, status: 200 }; }, async () => new WebhooksService(m).test("o", "w"));
  assert.equal(res.ok, true);
  assert.equal(res.status, "200");
  assert.equal(seen.url, PUBLIC_URL, "one synthetic delivery attempted");
  const p = JSON.parse(seen.opts.body);
  assert.equal(p.type, "request.blocked");
  assert.equal(p.data.test, true);
  assert.equal(m._calls.update.length, 0, "a probe must not touch the real failure counter");
});

test("test(): a failing probe reports the http status but still writes no health (failure case)", async () => {
  const row = { id: "w", orgId: "o", kind: "generic", url: PUBLIC_URL, secretEnc: null, config: {}, events: [...WEBHOOK_EVENTS], enabled: true, failureCount: 3 };
  const m = hooksModel({ findOne: () => row });
  const res = await withFetch(async () => ({ ok: false, status: 500 }), async () => new WebhooksService(m).test("o", "w"));
  assert.equal(res.ok, false);
  assert.equal(res.status, "http 500");
  assert.equal(m._calls.update.length, 0);
});

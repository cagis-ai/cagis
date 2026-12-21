// API controller unit tests — run on `node --test` against the COMPILED controllers (dist/), with
// mocked services. No jest/DB: exercises the in-method auth-scoping, validation, audit recording,
// and rate-limiting logic (the guard *decorators* are covered separately by the live e2e). Requires
// `npm run build` first (dist/ must exist). Wired into deploy-staging.sh AFTER the API build.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

const { PolicyController } = require("../dist/policy/policy.controller.js");
const { UsersController } = require("../dist/users/users.controller.js");
const { HealthController } = require("../dist/health.controller.js");
const { assertGatewayService, isGatewayService } = require("../dist/common/gateway-secret.js");
const { JwtGuard } = require("../dist/auth/jwt.guard.js");

const admin = { role: "tenant_admin", orgId: "org1", sub: "u1", username: "admin" };
const member = { role: "member", orgId: "org1", sub: "u2", username: "bob" };
const noop = { record: async () => {} };

test("assertGatewayService: throws without/with-wrong secret, passes when it matches", () => {
  process.env.CAGIS_GATEWAY_SECRET = "svc-secret-123";
  assert.throws(() => assertGatewayService({ headers: {} }));
  assert.throws(() => assertGatewayService({ headers: { "x-cagis-service": "wrong-length" } }));
  assert.doesNotThrow(() => assertGatewayService({ headers: { "x-cagis-service": "svc-secret-123" } }));
});

test("isGatewayService: the same timing-safe check as a boolean (never throws); fails closed with no secret configured", () => {
  const saved = process.env.CAGIS_GATEWAY_SECRET;
  try {
    process.env.CAGIS_GATEWAY_SECRET = "svc-secret-123";
    assert.equal(isGatewayService({ headers: { "x-cagis-service": "svc-secret-123" } }), true);
    assert.equal(isGatewayService({ headers: { "x-cagis-service": "svc-secret-124" } }), false);
    assert.equal(isGatewayService({ headers: { "x-cagis-service": "short" } }), false);
    assert.equal(isGatewayService({ headers: {} }), false);
    assert.equal(isGatewayService({}), false, "a request object with no headers");
    assert.equal(isGatewayService(undefined), false);
    delete process.env.CAGIS_GATEWAY_SECRET;
    assert.equal(isGatewayService({ headers: { "x-cagis-service": "" } }), false, "an unset secret never matches an empty header");
  } finally {
    if (saved === undefined) delete process.env.CAGIS_GATEWAY_SECRET; else process.env.CAGIS_GATEWAY_SECRET = saved;
  }
});

test("PolicyController: non-admin is forbidden from admin mutations", async () => {
  const c = new PolicyController({}, noop);
  await assert.rejects(() => c.setDefault({ user: member }, { defaultEffect: "deny" }));
});

test("PolicyController.setRisk: rejects an invalid risk level", async () => {
  const c = new PolicyController({ setRiskEffect: async () => {} }, noop);
  await assert.rejects(() => c.setRisk({ user: admin }, { risk: "extreme", effect: "deny" }));
});

test("PolicyController.setRisk (valid): calls the service + writes an audit entry", async () => {
  let set = null, audited = null;
  const c = new PolicyController(
    { setRiskEffect: async (org, risk, effect) => { set = { org, risk, effect }; } },
    { record: async (org, _actor, action) => { audited = { org, action }; } },
  );
  const r = await c.setRisk({ user: admin }, { risk: "high", effect: "deny" });
  assert.deepEqual(set, { org: "org1", risk: "high", effect: "deny" });
  assert.equal(audited.action, "policy.risk");
  assert.equal(r.ok, true);
});

test("UsersController.setPlan: non-admin forbidden", async () => {
  const c = new UsersController({ setPlan: async () => "enterprise" }, noop);
  await assert.rejects(() => c.setPlan({ user: member }, { plan: "enterprise" }));
});

test("UsersController: token reveal is rate-limited (per-target cap → 429)", async () => {
  const c = new UsersController({ revealToken: async () => "cagis_tok" }, noop);
  let ok = 0, throttled = 0;
  for (let i = 0; i < 12; i++) {
    try { await c.revealMyToken({ user: { role: "member", orgId: "org1", sub: "rl-target", username: "x" } }); ok++; }
    catch { throttled++; }
  }
  assert.ok(ok >= 1 && ok <= 6, `~5 allowed before throttle, got ${ok}`);
  assert.ok(throttled >= 1, "expected reveals beyond the cap to be throttled (429)");
});

// --- JwtGuard: only SESSION tokens authenticate; transient SSO-state tokens (same SESSION_SECRET,
// tagged k:"sso", carrying no subject) must be rejected as bearer credentials (token confusion). ---
function guardWith(payload) {
  const g = new JwtGuard({ verify: () => payload });
  const req = { headers: { authorization: "Bearer x" } };
  const ctx = { switchToHttp: () => ({ getRequest: () => req }) };
  return { g, ctx, req };
}
const UUID_SUB = "27a855c8-d3dc-4e93-b623-733b218b6d5f";
test("JwtGuard: accepts a session token (UUID sub, no type tag)", () => {
  const { g, ctx, req } = guardWith({ sub: UUID_SUB, role: "member", orgId: "o1" });
  assert.equal(g.canActivate(ctx), true);
  assert.equal(req.user.sub, UUID_SUB);
});
test("JwtGuard: rejects the SSO state cookie (k:'sso', no sub)", () => {
  const { g, ctx } = guardWith({ k: "sso", o: "slug", n: "n", v: "v", s: "s" });
  assert.throws(() => g.canActivate(ctx));
});
test("JwtGuard: rejects any token missing sub", () => {
  const { g, ctx } = guardWith({ role: "member", orgId: "o1" });
  assert.throws(() => g.canActivate(ctx));
});
test("JwtGuard: rejects a non-UUID sub (would hit a uuid-cast 500 on findByPk)", () => {
  // A validly-signed token whose sub isn't a UUID must 401 up front, not reach findByPk(sub) on the
  // UUID id column (where the Postgres cast throws → 500). QA-found robustness gap.
  for (const sub of ["u1", "admin", "1; DROP TABLE users", "../etc", ""]) {
    const { g, ctx } = guardWith({ sub, role: "member", orgId: "o1" });
    assert.throws(() => g.canActivate(ctx), `sub=${JSON.stringify(sub)} must be rejected`);
  }
});

// --- Shared SSRF guard (common/ssrf) — used by SSO discovery/token fetches AND client webhooks. ---
const { assertPublicHttps, isPrivateAddr } = require("../dist/common/ssrf.js");
test("SSRF guard: isPrivateAddr flags loopback / metadata / private ranges", () => {
  for (const ip of ["127.0.0.1", "169.254.169.254", "10.0.0.5", "192.168.1.1", "172.16.0.1", "100.100.0.1", "::1", "fc00::1", "fe80::1"]) assert.equal(isPrivateAddr(ip), true, `${ip} should be private`);
  for (const ip of ["8.8.8.8", "1.1.1.1", "93.184.216.34"]) assert.equal(isPrivateAddr(ip), false, `${ip} should be public`);
});
test("SSRF guard: IPv4-mapped/compat/NAT64 IPv6 forms don't bypass the private check", () => {
  // hex hextet forms that route to private IPv4 targets — the exact reported bypass
  for (const ip of ["::ffff:a9fe:a9fe", "::ffff:7f00:1", "::ffff:0a00:1", "64:ff9b::a9fe:a9fe", "::ffff:169.254.169.254", "::127.0.0.1"]) assert.equal(isPrivateAddr(ip), true, `${ip} embeds a private IPv4 and must be blocked`);
  // mapped PUBLIC IPv4 stays public
  assert.equal(isPrivateAddr("::ffff:0808:0808"), false, "::ffff:8.8.8.8 is public");
});
test("SSRF guard: assertPublicHttps rejects non-https, loopback, private, metadata", async () => {
  await assert.rejects(assertPublicHttps("http://example.com", "x"));      // http scheme
  await assert.rejects(assertPublicHttps("https://169.254.169.254", "x")); // cloud metadata
  await assert.rejects(assertPublicHttps("https://10.0.0.5", "x"));         // RFC1918
  await assert.rejects(assertPublicHttps("https://localhost", "x"));        // localhost
});

// healthz.commit is the ONE deploy-verification contract: `curl .../healthz | jq .commit` must equal the
// deployed short SHA. The k8s path bakes GIT_SHA via the Dockerfile; the shell/systemd path stamps it into
// the API .env at deploy time (deploy.sh). This guards the contract both rely on so a refactor can't
// silently reduce every deploy to the unverifiable "dev" fallback again.
test("HealthController.health: commit reflects GIT_SHA (short 12), else 'dev'", async () => {
  const c = new HealthController({ count: async () => 3 });
  const saved = { sha: process.env.GIT_SHA, built: process.env.BUILD_TIME };
  try {
    process.env.GIT_SHA = "0123456789abcdef0123456789abcdef01234567"; // full 40-char sha
    process.env.BUILD_TIME = "2026-09-10T00:00:00Z";
    let r = await c.health();
    assert.equal(r.ok, true);
    assert.equal(r.db, "connected");
    assert.equal(r.orgs, 3);
    assert.equal(r.commit, "0123456789ab");        // sliced to 12 — the merged short SHA an operator checks
    assert.equal(r.builtAt, "2026-09-10T00:00:00Z");

    delete process.env.GIT_SHA;
    delete process.env.BUILD_TIME;
    r = await c.health();
    assert.equal(r.commit, "dev");                 // unset → the "unverifiable" sentinel
    assert.equal(r.builtAt, null);
  } finally {
    if (saved.sha === undefined) delete process.env.GIT_SHA; else process.env.GIT_SHA = saved.sha;
    if (saved.built === undefined) delete process.env.BUILD_TIME; else process.env.BUILD_TIME = saved.built;
  }
});

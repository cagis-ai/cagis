// WebhooksService unit tests — run on `node --test` against the COMPILED service (dist/), with a
// MOCK Sequelize model injected via the constructor. Exercises the non-network logic: SSRF guarding
// at config time, secret encrypt-on-write / signing-secret-once semantics, event-subscription
// normalization + filtering, the per-org subscribe cache, the circuit breaker, payload shaping per
// kind, HMAC signing, and failure counting. The outbound sender (ssrfSafeFetch / sendSyslog) is
// stubbed on the shared module object so deliver() never touches the network and we can assert the
// exact request it would have made. Requires `npm run build` first (dist/ must exist).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createHmac } from "node:crypto";

const require = createRequire(import.meta.url);

// Stable key so encrypt→decrypt round-trips deterministically (aesKey = sha256(SESSION_SECRET)).
process.env.SESSION_SECRET = "test-session-secret-0123456789abcdef";

const { WebhooksService, WEBHOOK_EVENTS } = require("../dist/webhooks/webhooks.service.js");
const { encryptSecret, decryptSecret } = require("../dist/common/crypto.js");
const ssrfMod = require("../dist/common/ssrf.js");
const siemMod = require("../dist/webhooks/siem.js");

// Belt-and-suspenders: the code path uses ssrfSafeFetch (raw http), not global fetch, but stub it too
// so nothing can silently reach the network.
globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => "" });

// ---- helpers ---------------------------------------------------------------

// Swap ssrfMod.ssrfSafeFetch for the duration of fn (webhooks.service calls it as ssrf_1.ssrfSafeFetch
// on this same cached module object, so replacing the property intercepts every delivery).
async function withFetch(stub, fn) {
  const orig = ssrfMod.ssrfSafeFetch;
  ssrfMod.ssrfSafeFetch = stub;
  try { return await fn(); } finally { ssrfMod.ssrfSafeFetch = orig; }
}
async function withSyslog(stub, fn) {
  const orig = siemMod.sendSyslog;
  siemMod.sendSyslog = stub;
  try { return await fn(); } finally { siemMod.sendSyslog = orig; }
}
async function withAllowPrivate(on, fn) {
  const prev = process.env.CAGIS_WEBHOOK_ALLOW_PRIVATE;
  if (on) process.env.CAGIS_WEBHOOK_ALLOW_PRIVATE = "1"; else delete process.env.CAGIS_WEBHOOK_ALLOW_PRIVATE;
  try { return await fn(); } finally {
    if (prev === undefined) delete process.env.CAGIS_WEBHOOK_ALLOW_PRIVATE;
    else process.env.CAGIS_WEBHOOK_ALLOW_PRIVATE = prev;
  }
}

// Mock model with call tracking. `o` supplies canned return values / functions.
function makeModel(o = {}) {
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

// ============================ create() ======================================

test("create: enforces MAX_PER_ORG (10) — 11th is rejected", async () => {
  const svc = new WebhooksService(makeModel({ count: 10 }));
  await assert.rejects(() => svc.create("org1", { url: PUBLIC_URL }), /at most 10 webhooks per org/);
});

test("create generic: encrypts secret, returns the signing secret exactly once", async () => {
  const m = makeModel({ count: 0 });
  const svc = new WebhooksService(m);
  const res = await svc.create("org1", { url: PUBLIC_URL });
  assert.ok(res.signingSecret, "signing secret returned on create");
  const stored = m._calls.create[0];
  assert.ok(stored.secretEnc, "secret stored encrypted");
  assert.notEqual(stored.secretEnc, res.signingSecret, "stored value is ciphertext, not the plaintext");
  assert.equal(decryptSecret(stored.secretEnc), res.signingSecret, "ciphertext decrypts to the returned secret");
  // mask() must never leak the ciphertext, only hasSecret
  assert.ok(!("secretEnc" in res.webhook));
  assert.equal(res.webhook.hasSecret, true);
  assert.equal(res.webhook.kind, "generic");
});

test("create: SSRF — a loopback https URL is rejected before any write", async () => {
  const m = makeModel({ count: 0 });
  const svc = new WebhooksService(m);
  await assert.rejects(() => svc.create("org1", { url: "https://127.0.0.1/x" }), /non-public address/);
  assert.equal(m._calls.create.length, 0, "no row written when SSRF guard trips");
});

test("create: SSRF — link-local / cloud-metadata address is rejected", async () => {
  const svc = new WebhooksService(makeModel({ count: 0 }));
  await assert.rejects(() => svc.create("org1", { url: "https://169.254.169.254/latest" }), /non-public address/);
  await assert.rejects(() => svc.create("org1", { url: "https://10.1.2.3/x" }), /non-public address/);
});

test("create: SSRF — a non-https URL is rejected by default (must use https)", async () => {
  const svc = new WebhooksService(makeModel({ count: 0 }));
  await assert.rejects(() => svc.create("org1", { url: "http://93.184.216.34/x" }), /must use https/);
});

test("create: a missing collector URL is rejected", async () => {
  const svc = new WebhooksService(makeModel({ count: 0 }));
  await assert.rejects(() => svc.create("org1", { url: "   " }), /collector URL is required/);
});

test("create: normEvents dedupes + drops unknown event types; unknown-only → empty subscription", async () => {
  const m = makeModel({ count: 0 });
  const svc = new WebhooksService(m);
  await svc.create("org1", { url: PUBLIC_URL, events: ["request.blocked", "bogus", "request.blocked", "pii.detected"] });
  assert.deepEqual(m._calls.create[0].events, ["request.blocked", "pii.detected"]);
  // an explicit array that filters to empty stays empty (never silently broadened to ALL)
  const m2 = makeModel({ count: 0 });
  await new WebhooksService(m2).create("o", { url: PUBLIC_URL, events: ["nope"] });
  assert.deepEqual(m2._calls.create[0].events, []);
});

test("create: omitted events → subscribes to ALL known events", async () => {
  const m = makeModel({ count: 0 });
  await new WebhooksService(m).create("o", { url: PUBLIC_URL });
  assert.deepEqual(m._calls.create[0].events, [...WEBHOOK_EVENTS]);
});

test("create: description is trimmed + bounded to 120 chars; enabled defaults true", async () => {
  const m = makeModel({ count: 0 });
  await new WebhooksService(m).create("o", { url: PUBLIC_URL, description: "  " + "x".repeat(200) + "  " });
  assert.equal(m._calls.create[0].description.length, 120);
  assert.equal(m._calls.create[0].enabled, true);
  const m2 = makeModel({ count: 0 });
  await new WebhooksService(m2).create("o", { url: PUBLIC_URL, enabled: false });
  assert.equal(m2._calls.create[0].enabled, false);
});

test("create splunk_hec: requires a token, encrypts it, returns NO signing secret", async () => {
  await withAllowPrivate(true, async () => {
    const m0 = makeModel({ count: 0 });
    await assert.rejects(() => new WebhooksService(m0).create("o", { kind: "splunk_hec", url: PUBLIC_URL }), /Splunk HEC token is required/);
    const m = makeModel({ count: 0 });
    const res = await new WebhooksService(m).create("o", { kind: "splunk_hec", url: PUBLIC_URL, token: "HEC-XYZ" });
    assert.ok(!res.signingSecret, "SIEM connectors reveal nothing");
    assert.equal(decryptSecret(m._calls.create[0].secretEnc), "HEC-XYZ");
  });
});

test("create syslog: requires host, derives tls://host:6514 URL, guards the host", async () => {
  const m0 = makeModel({ count: 0 });
  await assert.rejects(() => new WebhooksService(m0).create("o", { kind: "syslog", config: {} }), /syslog host is required/);
  // private syslog host rejected by default
  await assert.rejects(() => new WebhooksService(makeModel({ count: 0 })).create("o", { kind: "syslog", config: { host: "10.0.0.9" } }), /non-public address/);
  const m = makeModel({ count: 0 });
  await new WebhooksService(m).create("o", { kind: "syslog", config: { host: "93.184.216.34" } });
  assert.equal(m._calls.create[0].url, "tls://93.184.216.34:6514");
  // tls:false → tcp scheme + default 514
  const m2 = makeModel({ count: 0 });
  await new WebhooksService(m2).create("o", { kind: "syslog", config: { host: "93.184.216.34", tls: false } });
  assert.equal(m2._calls.create[0].url, "tcp://93.184.216.34:514");
});

test("create sentinel: requires a valid workspace GUID + a key; derives the ingest URL", async () => {
  await withAllowPrivate(true, async () => {
    await assert.rejects(() => new WebhooksService(makeModel({ count: 0 })).create("o", { kind: "sentinel", config: { workspaceId: "not-a-guid" }, token: "k" }), /workspace ID/);
    const m = makeModel({ count: 0 });
    const guid = "12345678-1234-1234-1234-1234567890ab";
    await new WebhooksService(m).create("o", { kind: "sentinel", config: { workspaceId: guid }, token: "cGVwcGVy" });
    assert.ok(m._calls.create[0].url.startsWith(`https://${guid}.ods.opinsights.azure.com/api/logs`));
    assert.equal(decryptSecret(m._calls.create[0].secretEnc), "cGVwcGVy");
  });
});

// ============================ update() ======================================

test("update: not found → NotFoundException", async () => {
  const svc = new WebhooksService(makeModel({ findOne: null }));
  await assert.rejects(() => svc.update("org1", "missing", { enabled: false }), /webhook not found/);
});

test("update generic: rotateSecret mints + returns a new signing secret, re-encrypted", async () => {
  const row = { id: "w1", orgId: "org1", kind: "generic", url: PUBLIC_URL, config: {}, events: [...WEBHOOK_EVENTS] };
  const m = makeModel({ findOne: () => row });
  const res = await new WebhooksService(m).update("org1", "w1", { rotateSecret: true });
  assert.ok(res.signingSecret);
  const patch = m._calls.update[0].patch;
  assert.equal(decryptSecret(patch.secretEnc), res.signingSecret);
});

test("update: guards a repointed URL — cannot repoint a generic hook at a private address", async () => {
  const row = { id: "w1", orgId: "org1", kind: "generic", url: PUBLIC_URL, config: {} };
  const m = makeModel({ findOne: () => row });
  await assert.rejects(() => new WebhooksService(m).update("org1", "w1", { url: "https://192.168.1.1/x" }), /non-public address/);
  assert.equal(m._calls.update.length, 0, "no update persisted when the new URL fails the guard");
});

test("update sentinel: a raw url override is IGNORED (derived-URL kind, no arbitrary host)", async () => {
  await withAllowPrivate(true, async () => {
    const guid = "12345678-1234-1234-1234-1234567890ab";
    const row = { id: "w1", orgId: "org1", kind: "sentinel", url: `https://${guid}.ods.opinsights.azure.com/api/logs`, config: { workspaceId: guid } };
    const m = makeModel({ findOne: () => row });
    await new WebhooksService(m).update("org1", "w1", { url: "https://evil.example/pwn" });
    // url override is only honored for generic/splunk/datadog/elastic — sentinel's url is never patched from a raw url
    const patched = m._calls.update.map((u) => u.patch.url).filter(Boolean);
    assert.ok(!patched.includes("https://evil.example/pwn"), "sentinel URL cannot be repointed via a raw url field");
  });
});

test("update splunk_hec: a supplied token rotates the encrypted vendor key", async () => {
  const row = { id: "w1", orgId: "org1", kind: "splunk_hec", url: PUBLIC_URL, config: {} };
  const m = makeModel({ findOne: () => row });
  await new WebhooksService(m).update("org1", "w1", { token: "NEW-HEC" });
  assert.equal(decryptSecret(m._calls.update[0].patch.secretEnc), "NEW-HEC");
});

// ============================ remove() ======================================

test("remove: not found → NotFoundException; success → { ok: true }", async () => {
  await assert.rejects(() => new WebhooksService(makeModel({ destroy: 0 })).remove("o", "x"), /webhook not found/);
  const res = await new WebhooksService(makeModel({ destroy: 1 })).remove("o", "x");
  assert.deepEqual(res, { ok: true });
});

// ============================ list() / mask() ===============================

test("list: masks rows (hasSecret, defaulted fields) and never leaks secretEnc", async () => {
  const rows = [
    { id: "a", orgId: "o", kind: "generic", url: PUBLIC_URL, config: null, events: ["request.blocked"], enabled: true, secretEnc: "iv:tag:ct", failureCount: 3, createdAt: new Date(0) },
    { id: "b", orgId: "o", kind: "datadog", url: "https://x", config: { service: "s" }, events: null, enabled: false, secretEnc: null, createdAt: new Date(0) },
  ];
  const out = await new WebhooksService(makeModel({ findAll: rows })).list("o");
  assert.deepEqual(out.events, [...WEBHOOK_EVENTS]);
  assert.equal(out.webhooks[0].hasSecret, true);
  assert.equal(out.webhooks[0].failureCount, 3);
  assert.deepEqual(out.webhooks[0].events, ["request.blocked"]);
  assert.equal(out.webhooks[1].hasSecret, false);
  assert.equal(out.webhooks[1].failureCount, 0, "failureCount defaults to 0");
  assert.deepEqual(out.webhooks[1].events, [], "null events masked to []");
  for (const w of out.webhooks) assert.ok(!("secretEnc" in w));
});

// ============================ deliver() =====================================

const evt = { orgId: "o" };

test("deliver: no orgId → no-op, never queries", async () => {
  const m = makeModel({ findAll: [] });
  await new WebhooksService(m).deliver("", "request.blocked", {});
  assert.equal(m._calls.findAll, 0);
});

test("deliver: skips a hook that does NOT subscribe to the event (no outbound call)", async () => {
  const rows = [{ id: "w", orgId: "o", kind: "generic", url: PUBLIC_URL, secretEnc: null, events: ["pii.detected"], enabled: true, failureCount: 0 }];
  const m = makeModel({ findAll: rows });
  let calls = 0;
  await withFetch(async () => { calls++; return { ok: true, status: 200 }; }, async () => {
    await new WebhooksService(m).deliver("o", "request.blocked", { tool: "Bash" });
  });
  assert.equal(calls, 0, "unsubscribed hook is never delivered to");
  assert.equal(m._calls.update.length, 0, "no health write for a skipped hook");
});

test("deliver generic: POSTs a valid HMAC-signed payload + records success (failureCount 0)", async () => {
  const secretEnc = encryptSecret("sign-me");
  const rows = [{ id: "w", orgId: "o", kind: "generic", url: PUBLIC_URL, secretEnc, config: {}, events: ["request.blocked"], enabled: true, failureCount: 0 }];
  const m = makeModel({ findAll: rows });
  let seen = null;
  await withFetch(async (url, opts) => { seen = { url, opts }; return { ok: true, status: 200 }; }, async () => {
    await new WebhooksService(m).deliver("o", "request.blocked", { tool: "Bash", decision: "deny" });
  });
  assert.ok(seen, "delivery attempted");
  assert.equal(seen.url, PUBLIC_URL);
  assert.equal(seen.opts.method, "POST");
  const sig = seen.opts.headers["x-cagis-signature"];
  const mt = sig.match(/^t=(\d+),v1=([0-9a-f]{64})$/);
  assert.ok(mt, "signature header shape");
  const expect = createHmac("sha256", "sign-me").update(`${mt[1]}.${seen.opts.body}`).digest("hex");
  assert.equal(mt[2], expect, "HMAC verifies against the decrypted signing secret");
  // payload envelope shape
  const p = JSON.parse(seen.opts.body);
  assert.equal(p.type, "request.blocked");
  assert.equal(p.orgId, "o");
  assert.deepEqual(p.data, { tool: "Bash", decision: "deny" });
  // health recorded: success resets failureCount to 0
  const patch = m._calls.update.at(-1).patch;
  assert.equal(patch.failureCount, 0);
  assert.ok(patch.lastDeliveryAt instanceof Date);
});

test("deliver: a failed POST increments failureCount atomically (literal, not 0)", async () => {
  const rows = [{ id: "w", orgId: "o", kind: "generic", url: PUBLIC_URL, secretEnc: null, config: {}, events: ["request.blocked"], enabled: true, failureCount: 2 }];
  const m = makeModel({ findAll: rows });
  await withFetch(async () => ({ ok: false, status: 503 }), async () => {
    await new WebhooksService(m).deliver("o", "request.blocked", {});
  });
  const patch = m._calls.update.at(-1).patch;
  assert.equal(patch.lastStatus, "http 503");
  assert.notEqual(patch.failureCount, 0, "failure must not reset the counter");
  assert.equal(typeof patch.failureCount, "object", "increment is a Sequelize literal, not a client-computed number");
});

test("deliver: a thrown sender maps to a timeout/blocked status and still counts the failure", async () => {
  const rows = [{ id: "w", orgId: "o", kind: "generic", url: PUBLIC_URL, secretEnc: null, config: {}, events: ["request.blocked"], enabled: true, failureCount: 0 }];
  const m = makeModel({ findAll: rows });
  await withFetch(async () => { throw new Error("connect ETIMEDOUT timeout"); }, async () => {
    await new WebhooksService(m).deliver("o", "request.blocked", {});
  });
  assert.equal(m._calls.update.at(-1).patch.lastStatus, "timeout");
});

test("deliver: circuit breaker skips a chronically-failing endpoint during cooldown", async () => {
  const rows = [{ id: "w", orgId: "o", kind: "generic", url: PUBLIC_URL, secretEnc: null, config: {}, events: ["request.blocked"], enabled: true, failureCount: 15, lastDeliveryAt: new Date(Date.now() - 1000) }];
  const m = makeModel({ findAll: rows });
  let calls = 0;
  await withFetch(async () => { calls++; return { ok: true, status: 200 }; }, async () => {
    await new WebhooksService(m).deliver("o", "request.blocked", {});
  });
  assert.equal(calls, 0, "breaker open → no probe within cooldown");
});

test("deliver: circuit breaker allows a probe once the cooldown has elapsed", async () => {
  const rows = [{ id: "w", orgId: "o", kind: "generic", url: PUBLIC_URL, secretEnc: null, config: {}, events: ["request.blocked"], enabled: true, failureCount: 15, lastDeliveryAt: new Date(Date.now() - 11 * 60 * 1000) }];
  const m = makeModel({ findAll: rows });
  let calls = 0;
  await withFetch(async () => { calls++; return { ok: true, status: 200 }; }, async () => {
    await new WebhooksService(m).deliver("o", "request.blocked", {});
  });
  assert.equal(calls, 1, "breaker half-open → one probe after cooldown");
});

test("deliver: subscribe cache short-circuits a second call for an unsubscribed type (no 2nd query)", async () => {
  const rows = [{ id: "w", orgId: "o", kind: "generic", url: PUBLIC_URL, secretEnc: null, config: {}, events: ["pii.detected"], enabled: true, failureCount: 0 }];
  const m = makeModel({ findAll: rows });
  const svc = new WebhooksService(m);
  await svc.deliver("o", "request.blocked", {}); // primes the cache (union = {pii.detected})
  await svc.deliver("o", "request.blocked", {}); // cache hit → returns before findAll
  assert.equal(m._calls.findAll, 1, "second unsubscribed deliver is served from cache");
});

test("deliver: never throws even if the query blows up (hot-path safety)", async () => {
  const svc = new WebhooksService({ findAll: async () => { throw new Error("db down"); } });
  await assert.doesNotReject(() => svc.deliver("o", "request.blocked", {}));
});

test("deliver syslog: routes through the SSRF-guarded syslog sender + records health", async () => {
  const rows = [{ id: "w", orgId: "o", kind: "syslog", url: "tls://93.184.216.34:6514", secretEnc: null, config: { host: "93.184.216.34", port: 6514, tls: true }, events: ["request.blocked"], enabled: true, failureCount: 0 }];
  const m = makeModel({ findAll: rows });
  let seenHost = null;
  await withSyslog(async (host) => { seenHost = host; return { ok: true, status: "sent" }; }, async () => {
    await new WebhooksService(m).deliver("o", "request.blocked", { decision: "deny" });
  });
  assert.equal(seenHost, "93.184.216.34");
  assert.equal(m._calls.update.at(-1).patch.failureCount, 0);
});

// ============================ test() (connectivity probe) ===================

test("test(): probes without mutating health counters; not-found still throws", async () => {
  await assert.rejects(() => new WebhooksService(makeModel({ findOne: null })).test("o", "x"), /webhook not found/);
  const row = { id: "w", orgId: "o", kind: "generic", url: PUBLIC_URL, secretEnc: null, config: {}, events: [...WEBHOOK_EVENTS], enabled: true, failureCount: 9 };
  const m = makeModel({ findOne: () => row });
  const res = await withFetch(async () => ({ ok: false, status: 500 }), async () => new WebhooksService(m).test("o", "w"));
  assert.equal(res.ok, false);
  assert.equal(res.status, "http 500");
  assert.equal(m._calls.update.length, 0, "a probe must not touch the real failure counter");
});

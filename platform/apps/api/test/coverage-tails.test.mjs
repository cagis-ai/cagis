// Coverage tails: two small subjects, real negative/corner cases.
//   (1) dist/common/rate-limit.js — the >5000-key PRUNE/GC branch (the crude GC that bounds memory).
//   (2) dist/webhooks/siem.js — SIEM delivery-kind / sanitize branches + the syslog sender (stubbed
//       to a LOCAL loopback socket so nothing leaves the box; deterministic clock for the GC test).
// ESM under test/, run by `node --test`. Subjects imported from COMPILED dist.
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

const { RateLimiter } = require("../dist/common/rate-limit.js");
const siem = require("../dist/webhooks/siem.js");

// ---------------------------------------------------------------------------
// (1) RateLimiter — normal window behavior + the >5000-key prune (dist 22-26).
// ---------------------------------------------------------------------------

test("RateLimiter: allows up to max within the window, then denies (false)", () => {
  const rl = new RateLimiter(3, 60_000);
  assert.equal(rl.allow("a"), true);
  assert.equal(rl.allow("a"), true);
  assert.equal(rl.allow("a"), true);
  assert.equal(rl.allow("a"), false, "4th hit in-window is denied");
  // A distinct key has its own bucket and is unaffected.
  assert.equal(rl.allow("b"), true);
});

test("RateLimiter: expired hits fall out of the window (filter path)", () => {
  const realNow = Date.now;
  try {
    let clock = 1_000_000;
    globalThis.Date.now = () => clock;
    const rl = new RateLimiter(1, 100);
    assert.equal(rl.allow("k"), true);
    assert.equal(rl.allow("k"), false, "second hit inside window denied");
    clock += 1000; // advance past the 100ms window
    assert.equal(rl.allow("k"), true, "old hit expired → allowed again");
  } finally {
    globalThis.Date.now = realNow;
  }
});

test("RateLimiter: >5000 distinct keys triggers the prune and bounds memory (dist 22-26)", () => {
  const realNow = Date.now;
  try {
    let clock = 5_000_000;
    globalThis.Date.now = () => clock;
    const rl = new RateLimiter(5, 100);

    // Fill 5001 distinct keys at t=clock. Size crosses 5000 so the prune loop RUNS, but every
    // bucket's last hit == clock (fresh, not < cut) so nothing is deleted yet — map keeps growing.
    for (let i = 0; i <= 5000; i++) assert.equal(rl.allow("hot-" + i), true);
    assert.equal(rl.hits.size, 5001, "all fresh keys retained (prune found nothing stale)");

    // Jump far past the window so every existing bucket is now stale (last hit < cut). The next
    // insert pushes size to 5002 (>5000) → the prune loop deletes all 5001 stale buckets in one pass.
    clock += 10_000;
    assert.equal(rl.allow("fresh"), true, "still functions after GC");
    assert.ok(
      rl.hits.size <= 2,
      `prune reclaimed stale buckets, expected ~1 left, got ${rl.hits.size}`,
    );
  } finally {
    globalThis.Date.now = realNow;
  }
});

// ---------------------------------------------------------------------------
// (2) siem.js — token labels (dist 34-35), kind predicates, sanitize + build.
// ---------------------------------------------------------------------------

test("siemTokenLabel: per-kind credential prompts incl. sentinel/elastic (dist 34-35)", () => {
  assert.match(siem.siemTokenLabel("splunk_hec"), /Splunk HEC token/);
  assert.match(siem.siemTokenLabel("datadog"), /Datadog API key/);
  assert.match(siem.siemTokenLabel("sentinel"), /Log Analytics primary\/secondary key/);
  assert.match(siem.siemTokenLabel("elastic"), /Elasticsearch API key/);
  assert.equal(siem.siemTokenLabel("generic"), "a vendor credential is required");
  assert.equal(siem.siemTokenLabel("syslog"), "a vendor credential is required");
});

test("isKind / isSiemHttpKind: allow-list boundaries", () => {
  assert.equal(siem.isKind("splunk_hec"), true);
  assert.equal(siem.isKind("nope"), false);
  assert.equal(siem.isKind(null), false);
  for (const k of ["splunk_hec", "datadog", "sentinel", "elastic"]) assert.equal(siem.isSiemHttpKind(k), true);
  assert.equal(siem.isSiemHttpKind("syslog"), false, "syslog is not an HTTP SIEM kind");
  assert.equal(siem.isSiemHttpKind("generic"), false);
});

test("isWorkspaceId / sentinelUrl: GUID gate + sovereign-cloud domain allowlist", () => {
  assert.equal(siem.isWorkspaceId("12345678-1234-1234-1234-123456789012"), true);
  assert.equal(siem.isWorkspaceId("not-a-guid"), false);
  assert.equal(siem.isWorkspaceId(42), false);
  const ws = "ABCDEF01-2345-6789-ABCD-EF0123456789";
  assert.match(siem.sentinelUrl(ws), /^https:\/\/abcdef01-.*\.ods\.opinsights\.azure\.com\/api\/logs\?api-version=2016-04-01$/);
  assert.match(siem.sentinelUrl(ws, "gov"), /ods\.opinsights\.azure\.us/);
  assert.match(siem.sentinelUrl(ws, "bogus"), /ods\.opinsights\.azure\.com/, "unknown cloud → commercial default");
});

test("sanitizeConfig: strips unknown keys, bounds lengths, enforces charsets per kind", () => {
  // splunk_hec: only sourcetype/index/source survive; secret-ish extras dropped.
  assert.deepEqual(
    siem.sanitizeConfig("splunk_hec", { sourcetype: "st", index: "ix", source: "src", token: "SECRET" }),
    { sourcetype: "st", index: "ix", source: "src" },
  );
  // datadog: tags length bounded to 200; empty/undefined pruned.
  const dd = siem.sanitizeConfig("datadog", { service: "svc", tags: "t".repeat(500), extra: 1 });
  assert.equal(dd.service, "svc");
  assert.equal(dd.tags.length, 200);
  // sentinel: logType charset-stripped (+_CL later), unknown cloud dropped, workspaceId bounded to 36.
  const sc = siem.sanitizeConfig("sentinel", { logType: "My-Log!!##", cloud: "gov", workspaceId: "w".repeat(50) });
  assert.equal(sc.logType, "MyLog");
  assert.equal(sc.cloud, "gov");
  assert.equal(sc.workspaceId.length, 36);
  assert.equal(siem.sanitizeConfig("sentinel", { cloud: "bogus" }).cloud, undefined, "unknown cloud dropped");
  // elastic: index lowercased, illegal chars removed, leading dots/underscores stripped (kills "..").
  assert.equal(siem.sanitizeConfig("elastic", { index: "My/Bad*Index" }).index, "mybadindex");
  assert.equal(siem.sanitizeConfig("elastic", { index: "..." }).index, undefined, "dot-only index rejected");
  assert.equal(siem.sanitizeConfig("elastic", { index: "___lead" }).index, "lead");
  // syslog: numeric port validation + tls defaults true, invalid port dropped.
  assert.deepEqual(
    siem.sanitizeConfig("syslog", { host: "h", port: "70000", appName: "app" }),
    { host: "h", tls: true, appName: "app" },
  );
  assert.equal(siem.sanitizeConfig("syslog", { host: "h", port: 6514, tls: false }).port, 6514);
  assert.equal(siem.sanitizeConfig("syslog", { host: "h", tls: false }).tls, false);
  // unknown kind → empty object.
  assert.deepEqual(siem.sanitizeConfig("mystery", { anything: 1 }), {});
  // non-object config coerced to {}.
  assert.deepEqual(siem.sanitizeConfig("splunk_hec", null), {});
});

test("buildHttpDelivery: each vendor's auth header + native envelope", () => {
  const base = { config: {}, type: "policy.blocked", eventId: "evt1", payload: { data: { decision: "deny", tool: "bash", reason: "r" }, occurredAt: "2026-01-01T00:00:00Z" } };
  const splunk = siem.buildHttpDelivery("splunk_hec", { ...base, secret: "HECTOK" });
  assert.equal(splunk.headers.authorization, "Splunk HECTOK");
  assert.equal(JSON.parse(splunk.body).sourcetype, "cagis:governance");

  const dd = siem.buildHttpDelivery("datadog", { ...base, secret: "APIKEY" });
  assert.equal(dd.headers["dd-api-key"], "APIKEY");
  assert.equal(JSON.parse(dd.body)[0].message, "deny bash r", "message composed from decision/tool/reason");

  const sen = siem.buildHttpDelivery("sentinel", { ...base, secret: Buffer.from("k").toString("base64"), config: { workspaceId: "WS", logType: "LT" } });
  assert.match(sen.headers.authorization, /^SharedKey WS:/);
  assert.equal(sen.headers["log-type"], "LT");
  assert.ok(sen.headers["content-length"], "content-length set (part of the SharedKey string-to-sign)");

  const es = siem.buildHttpDelivery("elastic", { ...base, secret: "ESKEY", config: { index: "idx", pipeline: "pipe" }, url: "https://es.example.com" });
  assert.equal(es.headers.authorization, "ApiKey ESKEY");
  assert.equal(es.url, "https://es.example.com/idx/_doc?pipeline=pipe");

  // elastic with an unparseable url falls back to the (empty) base url.
  const esBad = siem.buildHttpDelivery("elastic", { ...base, secret: "K", config: {}, url: "" });
  assert.equal(esBad.url, "");

  // generic: HMAC signature header.
  const gen = siem.buildHttpDelivery("generic", { ...base, secret: "shh" });
  assert.match(gen.headers["x-cagis-signature"], /^t=\d+,v1=[0-9a-f]{64}$/);
  assert.equal(gen.headers["x-cagis-event"], "policy.blocked");
});

test("buildSyslogMessage: RFC5424 PRI from decision + charset-scrubbed app/msgid", () => {
  // deny → severity 3, facility local0(16) → PRI = 16*8 + 3 = 131.
  const deny = siem.buildSyslogMessage({ appName: "my app" }, { type: "policy.blocked", payload: { data: { decision: "deny" } } });
  assert.match(deny, /^<131>1 /);
  assert.ok(!//.test(deny), "control chars scrubbed from app name");
  // ask → 4 → PRI 132; decision inferred from a "flagged" type when no explicit decision.
  const ask = siem.buildSyslogMessage({}, { type: "dlp.flagged", payload: { data: {} } });
  assert.match(ask, /^<132>1 /);
  // no decision, no keyword → info(6) → PRI = local0(16)*8 + 6 = 134.
  const info = siem.buildSyslogMessage({}, { type: "session.start", payload: {} });
  assert.match(info, /^<134>1 /);
});

// ---------------------------------------------------------------------------
// sendSyslog — reject branches + the success path against a LOCAL loopback
// collector (dist 180-206). allowPrivate:true keeps the SSRF guard from
// blocking 127.0.0.1; tls:false uses net.connect so no cert is needed.
// ---------------------------------------------------------------------------

test("sendSyslog: rejects a missing host and an IP-literal private host", async () => {
  await assert.rejects(siem.sendSyslog("", 514, { tls: false, message: "x" }), /host is required/);
  await assert.rejects(
    siem.sendSyslog("127.0.0.1", 514, { tls: false, message: "x" }),
    /non-public address/,
    "private IP literal blocked when allowPrivate is not set",
  );
});

test("sendSyslog: connects, octet-frames, writes and closes against a local collector", async () => {
  const received = [];
  let onGotData;
  const gotData = new Promise((res) => { onGotData = res; });
  const server = net.createServer((sock) => {
    sock.on("data", (d) => { received.push(d.toString("utf8")); onGotData(); });
  });
  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  const port = server.address().port;
  try {
    const message = siem.buildSyslogMessage({}, { type: "policy.blocked", payload: { data: { decision: "deny" } } });
    const r = await siem.sendSyslog("127.0.0.1", port, { tls: false, message, allowPrivate: true, timeoutMs: 2000 });
    assert.deepEqual(r, { ok: true, status: "sent" });
    // Wait until the collector has actually received the frame, then verify RFC 6587 octet framing.
    await gotData;
    const wire = received.join("");
    const frameBytes = Buffer.byteLength(message, "utf8");
    assert.ok(wire.startsWith(`${frameBytes} `), "message prefixed with its octet count + space");
    assert.ok(wire.includes("<131>1 "), "syslog PRI/message delivered to the collector");
  } finally {
    await new Promise((res) => server.close(res));
  }
});

test("sendSyslog: idle-timeout teardown fires after a successful send (settled backstop, dist 200-204)", async () => {
  // A collector that accepts + reads but NEVER closes its side leaves the client socket half-open after
  // its own end(). With a short timeoutMs the idle timeout fires post-settle → the destroy backstop runs.
  let onGotData;
  const gotData = new Promise((res) => { onGotData = res; });
  const sockets = [];
  // allowHalfOpen keeps the collector from FIN-ing back when the client half-closes, so the client
  // stays open + idle and its setTimeout backstop actually fires (FIN_WAIT_2 fd-leak scenario).
  const server = net.createServer({ allowHalfOpen: true }, (sock) => {
    sockets.push(sock);
    sock.on("data", () => onGotData());
    sock.on("error", () => {}); // ignore the eventual reset when the client destroys the fd
    // deliberately never end/close this side
  });
  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  const port = server.address().port;
  try {
    const r = await siem.sendSyslog("127.0.0.1", port, { tls: false, message: "hello", allowPrivate: true, timeoutMs: 40 });
    assert.deepEqual(r, { ok: true, status: "sent" }, "send succeeds before the idle backstop fires");
    await gotData;
    // Let the 40ms idle timeout elapse so the settled-branch destroy() executes without rejecting.
    await new Promise((res) => setTimeout(res, 90));
  } finally {
    for (const s of sockets) { try { s.destroy(); } catch { /* ignore */ } }
    await new Promise((res) => server.close(res));
  }
});

test("sendSyslog: a refused connection rejects (error/fail path)", async () => {
  // Bind then immediately close to obtain a port nothing is listening on → ECONNREFUSED.
  const tmp = net.createServer();
  await new Promise((res) => tmp.listen(0, "127.0.0.1", res));
  const deadPort = tmp.address().port;
  await new Promise((res) => tmp.close(res));
  await assert.rejects(
    siem.sendSyslog("127.0.0.1", deadPort, { tls: false, message: "x", allowPrivate: true, timeoutMs: 1500 }),
    "connection to a closed port must reject",
  );
});

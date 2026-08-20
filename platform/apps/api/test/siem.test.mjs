// SIEM connector formatting + syslog SSRF guard — runs on `node --test` against dist/.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { buildHttpDelivery, buildSyslogMessage, sanitizeConfig, sendSyslog } from "../dist/webhooks/siem.js";

const payload = { id: "ev_1", type: "request.blocked", orgId: "o1", occurredAt: "2026-08-19T00:00:00.000Z", data: { tool: "Bash", decision: "deny", reason: "Threat reverse_shell (high)", risk: "high" } };

test("generic: HMAC-signed JSON with a verifiable signature", () => {
  const { headers, body } = buildHttpDelivery("generic", { secret: "s3cret", config: {}, type: payload.type, eventId: payload.id, payload });
  assert.equal(body, JSON.stringify(payload));
  assert.equal(headers["x-cagis-event"], "request.blocked");
  const m = headers["x-cagis-signature"].match(/^t=(\d+),v1=([0-9a-f]{64})$/);
  assert.ok(m, "signature header shape");
  const expect = createHmac("sha256", "s3cret").update(`${m[1]}.${body}`).digest("hex");
  assert.equal(m[2], expect, "signature verifies");
});

test("splunk_hec: Splunk token auth + HEC event envelope", () => {
  const { headers, body } = buildHttpDelivery("splunk_hec", { secret: "HEC-TOKEN", config: { sourcetype: "cagis:gov", index: "main" }, type: payload.type, eventId: payload.id, payload });
  assert.equal(headers.authorization, "Splunk HEC-TOKEN");
  const j = JSON.parse(body);
  assert.equal(j.sourcetype, "cagis:gov");
  assert.equal(j.index, "main");
  assert.deepEqual(j.event, payload);
  assert.equal(typeof j.time, "number");
  // index omitted when not configured; sourcetype defaults
  const j2 = JSON.parse(buildHttpDelivery("splunk_hec", { secret: "t", config: {}, type: payload.type, eventId: "e", payload }).body);
  assert.equal(j2.sourcetype, "cagis:governance");
  assert.ok(!("index" in j2));
});

test("datadog: DD-API-KEY header + logs array", () => {
  const { headers, body } = buildHttpDelivery("datadog", { secret: "DD-KEY", config: { service: "svc", tags: "env:prod" }, type: payload.type, eventId: payload.id, payload });
  assert.equal(headers["dd-api-key"], "DD-KEY");
  const arr = JSON.parse(body);
  assert.ok(Array.isArray(arr) && arr.length === 1);
  assert.equal(arr[0].ddsource, "cagis");
  assert.equal(arr[0].service, "svc");
  assert.equal(arr[0].ddtags, "env:prod");
  assert.deepEqual(arr[0].event, payload);
  assert.ok(arr[0].message.includes("deny"));
});

test("syslog: RFC5424 shape + severity from decision", () => {
  const deny = buildSyslogMessage({ appName: "cagis" }, { type: "request.blocked", payload });
  // facility local0 (16) → deny = severity 3 → PRI 131
  const m = deny.match(/^<(\d+)>1 (\S+) cagis cagis - (\S+) - (.+)$/);
  assert.ok(m, "RFC5424 header shape");
  assert.equal(m[1], "131");
  assert.equal(m[3], "request.blocked");
  assert.deepEqual(JSON.parse(m[4]), payload);
  // an allow → severity 6 → PRI 134
  const allow = buildSyslogMessage({}, { type: "decision.logged", payload: { ...payload, data: { decision: "allow" } } });
  assert.match(allow, /^<134>1 /);
});

test("sanitizeConfig strips unknown keys and coerces per kind", () => {
  assert.deepEqual(sanitizeConfig("splunk_hec", { sourcetype: "x", index: "y", evil: "z" }), { sourcetype: "x", index: "y" });
  assert.deepEqual(sanitizeConfig("datadog", { service: "s", tags: "t", secret: "no" }), { service: "s", tags: "t" });
  const sy = sanitizeConfig("syslog", { host: "h.example.com", port: "6514", tls: false, appName: "a", junk: 1 });
  assert.deepEqual(sy, { host: "h.example.com", port: 6514, tls: false, appName: "a" });
  assert.equal(sanitizeConfig("syslog", { host: "h", port: "notanumber" }).port, undefined);
  assert.equal(sanitizeConfig("syslog", { host: "h" }).tls, true); // TLS default on
});

test("syslog SSRF guard: a private/link-local host is rejected fast (no socket)", async () => {
  await assert.rejects(() => sendSyslog("10.0.0.5", 6514, { message: "x", allowPrivate: false }), /non-public/);
  await assert.rejects(() => sendSyslog("169.254.169.254", 514, { message: "x", allowPrivate: false }), /non-public/);
  await assert.rejects(() => sendSyslog("", 6514, { message: "x", allowPrivate: false }), /required/);
});

// SIEM connector formatting + syslog SSRF guard — runs on `node --test` against dist/.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { buildHttpDelivery, buildSyslogMessage, sanitizeConfig, sendSyslog, sentinelUrl, isWorkspaceId } from "../dist/webhooks/siem.js";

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

test("sentinel: Azure Monitor SharedKey signature + Log-Type header + JSON-array body", () => {
  // A known base64 key; the signature is verifiable from the canonical string-to-sign.
  const key = Buffer.from("super-secret-workspace-key").toString("base64");
  const cfg = { workspaceId: "11111111-2222-3333-4444-555555555555", logType: "CAGISGovernance" };
  const { headers, body } = buildHttpDelivery("sentinel", { secret: key, config: cfg, type: payload.type, eventId: payload.id, payload });
  const arr = JSON.parse(body);
  assert.ok(Array.isArray(arr) && arr.length === 1);
  assert.deepEqual(arr[0], payload); // Azure ingests an array of records
  assert.equal(headers["log-type"], "CAGISGovernance");
  assert.equal(headers["x-ms-date"], headers["x-ms-date"]); // present
  assert.match(headers["x-ms-date"], /GMT$/);
  assert.equal(headers["time-generated-field"], "occurredAt");
  // Content-Length is part of the signed string-to-sign, so it must be sent and equal the signed value
  // (our node-http transport would otherwise chunk the body and omit it → Azure 403 on every delivery).
  assert.equal(headers["content-length"], String(Buffer.byteLength(body, "utf8")), "Content-Length header equals the signed byte length");
  const m = headers.authorization.match(/^SharedKey (\S+):(.+)$/);
  assert.ok(m, "SharedKey <wsid>:<sig> shape");
  assert.equal(m[1], cfg.workspaceId);
  // recompute the signature over the exact content-length + canonical headers
  const contentLength = Buffer.byteLength(body, "utf8");
  const sts = `POST\n${contentLength}\napplication/json\nx-ms-date:${headers["x-ms-date"]}\n/api/logs`;
  const expect = createHmac("sha256", Buffer.from(key, "base64")).update(sts, "utf8").digest("base64");
  assert.equal(m[2], expect, "SharedKey signature verifies against the canonical string-to-sign");
  // default Log-Type
  const h2 = buildHttpDelivery("sentinel", { secret: key, config: { workspaceId: cfg.workspaceId }, type: payload.type, eventId: "e", payload }).headers;
  assert.equal(h2["log-type"], "CAGISGovernance");
});

test("sentinel: workspace-id validation + derived ingest URL per sovereign cloud", () => {
  assert.ok(isWorkspaceId("11111111-2222-3333-4444-555555555555"));
  assert.ok(!isWorkspaceId("not-a-guid"));
  assert.ok(!isWorkspaceId("11111111-2222-3333-4444-55555555555")); // 11 in last group
  assert.equal(sentinelUrl("ABCDEF00-0000-0000-0000-000000000000"), "https://abcdef00-0000-0000-0000-000000000000.ods.opinsights.azure.com/api/logs?api-version=2016-04-01");
  assert.match(sentinelUrl("11111111-2222-3333-4444-555555555555", "gov"), /\.ods\.opinsights\.azure\.us\//);
  assert.match(sentinelUrl("11111111-2222-3333-4444-555555555555", "china"), /\.ods\.opinsights\.azure\.cn\//);
  assert.match(sentinelUrl("11111111-2222-3333-4444-555555555555", "bogus"), /\.ods\.opinsights\.azure\.com\//); // unknown → commercial
});

test("elastic: ApiKey auth + composed _doc URL (same origin) + @timestamp", () => {
  const base = "https://abc.es.us-east-1.aws.elastic-cloud.com:443";
  const { headers, body, url } = buildHttpDelivery("elastic", { secret: "ID:KEY==", config: { index: "cagis-gov", pipeline: "enrich" }, type: payload.type, eventId: payload.id, payload, url: base });
  assert.equal(headers.authorization, "ApiKey ID:KEY==");
  assert.equal(url, "https://abc.es.us-east-1.aws.elastic-cloud.com/cagis-gov/_doc?pipeline=enrich");
  assert.equal(new URL(url).origin, new URL(base).origin, "composed target keeps the guarded origin (no SSRF widening)");
  const doc = JSON.parse(body);
  assert.equal(doc["@timestamp"], payload.occurredAt);
  assert.equal(doc.id, payload.id);
  // default index when omitted; no pipeline query
  const r2 = buildHttpDelivery("elastic", { secret: "k", config: {}, type: payload.type, eventId: "e", payload, url: "https://es.acme.com" });
  assert.equal(r2.url, "https://es.acme.com/cagis-governance/_doc");
});

test("sanitizeConfig strips unknown keys and coerces per kind", () => {
  assert.deepEqual(sanitizeConfig("splunk_hec", { sourcetype: "x", index: "y", evil: "z" }), { sourcetype: "x", index: "y" });
  assert.deepEqual(sanitizeConfig("datadog", { service: "s", tags: "t", secret: "no" }), { service: "s", tags: "t" });
  // sentinel: keeps workspaceId + sanitized logType (charset) + allowlisted cloud; drops junk + bad cloud
  assert.deepEqual(sanitizeConfig("sentinel", { workspaceId: "11111111-2222-3333-4444-555555555555", logType: "My Log!", cloud: "gov", junk: 1 }), { workspaceId: "11111111-2222-3333-4444-555555555555", logType: "MyLog", cloud: "gov" });
  assert.equal(sanitizeConfig("sentinel", { workspaceId: "w", cloud: "aws" }).cloud, undefined); // non-Azure cloud dropped
  // elastic: lowercases + strips illegal index chars + leading -_+., keeps pipeline
  assert.deepEqual(sanitizeConfig("elastic", { index: "_Bad/Index Name", pipeline: "p-1", nope: 2 }), { index: "badindexname", pipeline: "p-1" });
  // dot-only index names (path-traversal via URL normalization) collapse to undefined → default
  assert.equal(sanitizeConfig("elastic", { index: ".." }).index, undefined);
  assert.equal(sanitizeConfig("elastic", { index: "..." }).index, undefined);
  assert.equal(sanitizeConfig("elastic", { index: ".hidden" }).index, "hidden"); // leading dot stripped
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

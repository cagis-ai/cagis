// Unit test — the generic webhook's outbound AUTH KEY: CAGIS can authenticate to a customer's endpoint
// with a configurable header (default Authorization: Bearer <key>), separate from the HMAC signing
// secret. Pure functions from dist/webhooks/siem.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildHttpDelivery, sanitizeConfig } from "../dist/webhooks/siem.js";

const base = { secret: "sign_secret", type: "request.blocked", eventId: "e1", payload: { id: "e1", data: { x: 1 } } };

test("generic: an auth key is sent as 'Authorization: Bearer <key>' by default", () => {
  const built = buildHttpDelivery("generic", { ...base, authKey: "sk_live_abc123", config: { authHeader: "Authorization", authScheme: "Bearer" } });
  assert.equal(built.headers["Authorization"], "Bearer sk_live_abc123");
  // The HMAC signature is still emitted — the auth key is additive, not a replacement.
  assert.match(built.headers["x-cagis-signature"], /^t=\d+,v1=[0-9a-f]+$/);
});

test("generic: a custom header name + no scheme sends the raw key", () => {
  const built = buildHttpDelivery("generic", { ...base, authKey: "raw-key-1", config: { authHeader: "X-Api-Key" } });
  assert.equal(built.headers["X-Api-Key"], "raw-key-1");
  assert.ok(!("Authorization" in built.headers));
});

test("generic: no auth key → no auth header (unchanged signed contract)", () => {
  const built = buildHttpDelivery("generic", { ...base, config: {} });
  assert.ok(!("Authorization" in built.headers));
  assert.equal(built.headers["content-type"], "application/json");
});

test("generic: an auth key with no configured header defaults to Authorization", () => {
  const built = buildHttpDelivery("generic", { ...base, authKey: "k", config: { authScheme: "Token" } });
  assert.equal(built.headers["Authorization"], "Token k");
});

test("sanitizeConfig(generic) keeps a valid header name + scheme and drops junk", () => {
  const ok = sanitizeConfig("generic", { authHeader: "X-Api-Key", authScheme: "Bearer" });
  assert.equal(ok.authHeader, "X-Api-Key");
  assert.equal(ok.authScheme, "Bearer");
  const bad = sanitizeConfig("generic", { authHeader: "Bad Header!", authScheme: "!!!" });
  assert.equal(bad.authHeader, undefined, "an invalid HTTP header name is dropped");
  assert.equal(bad.authScheme, undefined, "an all-unsafe scheme strips to empty → dropped");
});

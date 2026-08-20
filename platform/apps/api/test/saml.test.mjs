// SAML SP pure-helper tests (email extraction + cert normalization) — runs on `node --test` vs dist/.
// The signed-assertion validation + full flow are covered live in the e2e (against a real IdP keypair).
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractEmailFromProfile, normalizeCert, NAMEID_EMAIL } from "../dist/auth/saml.service.js";

test("extractEmailFromProfile: emailAddress-format NameID is the email", () => {
  assert.equal(extractEmailFromProfile({ nameIDFormat: NAMEID_EMAIL, nameID: "Alice@Acme.com" }), "Alice@Acme.com");
});

test("extractEmailFromProfile: falls back to common attribute keys", () => {
  assert.equal(extractEmailFromProfile({ nameID: "abc-persistent-id", attributes: { mail: "bob@acme.com" } }), "bob@acme.com");
  assert.equal(extractEmailFromProfile({ attributes: { "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress": "carol@acme.com" } }), "carol@acme.com");
  assert.equal(extractEmailFromProfile({ attributes: { email: ["dan@acme.com", "alt@acme.com"] } }), "dan@acme.com"); // array → first
});

test("extractEmailFromProfile: email-shaped NameID even without a declared format", () => {
  assert.equal(extractEmailFromProfile({ nameID: "erin@acme.com" }), "erin@acme.com");
});

test("extractEmailFromProfile: nothing email-like → empty string (caller rejects)", () => {
  assert.equal(extractEmailFromProfile({ nameID: "persistent-opaque-id", attributes: { department: "eng" } }), "");
  assert.equal(extractEmailFromProfile({}), "");
});

test("normalizeCert: strips PEM armor + whitespace to bare base64", () => {
  const pem = "-----BEGIN CERTIFICATE-----\nMIIB\nAgeK\n-----END CERTIFICATE-----\n";
  assert.equal(normalizeCert(pem), "MIIBAgeK");
  assert.equal(normalizeCert("  MIIBAgeK  "), "MIIBAgeK"); // already-bare, trimmed
  assert.equal(normalizeCert(""), "");
  assert.equal(normalizeCert(null), "");
});

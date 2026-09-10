// SamlService unit tests — run on `node --test` vs the COMPILED dist/. No live IdP: the @node-saml
// SAML instance is stubbed (via overriding the private samlFor()) so we exercise the service's OWN
// logic — in-memory InResponseTo cache, config parse/validation + enable gate, entityID/ACS derivation,
// relay-state signing/verify, domain allow-list, and NameID→ssoSub subject binding (JIT/link/takeover).
// The signed-assertion crypto itself is covered live in the e2e against a real IdP keypair.
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "test-session-secret-32-bytes-long-xx";
process.env.SSO_REDIRECT_BASE = "https://cagis.example.com/"; // trailing slash → must be trimmed

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

const { SamlService, NAMEID_EMAIL } = require("../dist/auth/saml.service.js");

// A real, parseable self-signed X.509 (so the setConfig enable-gate cert validation actually passes).
const REAL_CERT_PEM = `-----BEGIN CERTIFICATE-----
MIIDBzCCAe+gAwIBAgIULLHdCtTExrcC7uw7MSSzLmV/XuYwDQYJKoZIhvcNAQEL
BQAwEzERMA8GA1UEAwwIdGVzdC1pZHAwHhcNMjYwOTEwMDYxMDQyWhcNMzYwOTA3
MDYxMDQyWjATMREwDwYDVQQDDAh0ZXN0LWlkcDCCASIwDQYJKoZIhvcNAQEBBQAD
ggEPADCCAQoCggEBAJd2jA1kn5eHWHrJQNSqDhIQrfzijdy/FBtyyvM3NLeVoHO2
T579w7NmNGPUuLvqcxVj280mTHgy0oWQH5XIWYVwq7+19wWN4B2Zo8im3iO7rDdd
llMk19M7PX6kXUJ8KeIlFYlbiXHBUEpG++/Nd9cWNJmV3KHmDuN6zCKYLTLV4X7k
T0QgwZhIka6b18zoiVtNtYZKlZ3GEyJgeYOCnToS9pvgsWHDKidDX7h/xzPIvDgv
Yk3LPDy2PbsPkJ3wrgvpg1lpqySa43F4hESWOFANCkJSImc71J6Ln0v3zvlGYZBg
mre2/P+FcbMti8vzPc9T6hd22C7HFhm88yi6rvcCAwEAAaNTMFEwHQYDVR0OBBYE
FBqQHpaXC5w7HhVAkeiKGE1BXdApMB8GA1UdIwQYMBaAFBqQHpaXC5w7HhVAkeiK
GE1BXdApMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEBAClc9FoL
LWCGqhDGGHBaptSfa6jn5zvycf51soPuWRtL/hZu0CtHufzEQ6lwAJGTIpMt6xuC
Z1fpU0St14N0gserfrdc7qomEbYLhuuEQNuGiBVv7sgjSwZpeFOsYViQZHKOeWGh
REqjEHfbdy06ufPSAcMPmcNTm9bIpRIgXEFdi7U9N7MF70HkPf9U3qDMuQtgBxpZ
tCvqmxwwLW45gqUNCvKC1GgwLhHqefKIaSw/ib8KPp+nGrFM8cYwkOQ1QQjMUZBi
58HESXjms/2HHLM7rriw9UAh7Pkvwfl/s1hLrU5K1PouW+M3j8mRi3Kcq871wjti
08F96+HhCakUa3w=
-----END CERTIFICATE-----`;

// ---- mock builders --------------------------------------------------------
function mockJwt(overrides = {}) {
  return {
    signed: [],
    sign(payload, opts) { this.signed.push({ payload, opts }); return "signed." + JSON.stringify(payload); },
    verify(token) { throw new Error("not-configured"); },
    ...overrides,
  };
}
// A user store keyed by (orgId + email) and (orgId + username), backing the two findOne shapes acs() uses.
function mockUsers(seed = []) {
  const rows = seed.slice();
  return {
    rows, created: [], updated: [],
    async findOne({ where }) {
      if (where.email !== undefined) return rows.find(r => r.orgId === where.orgId && r.email === where.email) || null;
      if (where.username !== undefined) return rows.find(r => r.orgId === where.orgId && r.username === where.username) || null;
      return null;
    },
    async create(rec) { this.created.push(rec); rows.push(rec); return rec; },
    async update(patch, { where }) { this.updated.push({ patch, where }); const r = rows.find(x => x.id === where.id); if (r) Object.assign(r, patch); return [1]; },
  };
}
function mockOrgs({ byPk = {}, bySlug = {} } = {}) {
  return {
    updated: [],
    async findByPk(id) { return byPk[id] || null; },
    async findOne({ where }) { return bySlug[String(where.slug || "").trim()] || null; },
    async update(patch, { where }) { this.updated.push({ patch, where }); return [1]; },
  };
}
function svc({ orgs, users, jwt } = {}) {
  return new SamlService(orgs || mockOrgs(), users || mockUsers(), jwt || mockJwt());
}

// ============ entityID / ACS / metadata-URL derivation (from SSO_REDIRECT_BASE) ============
test("spEntityId + ACS/metadata URLs derive from SSO_REDIRECT_BASE with the trailing slash trimmed", async () => {
  const s = svc();
  assert.equal(s.spEntityId(), "https://cagis.example.com/auth/saml/metadata");
  const cfg = await s.getConfig("nope"); // org missing → defaults, but the SP fields are pure config
  assert.equal(cfg.acsUrl, "https://cagis.example.com/auth/saml/acs");
  assert.equal(cfg.metadataUrl, "https://cagis.example.com/auth/saml/metadata");
  assert.equal(cfg.spEntityId, "https://cagis.example.com/auth/saml/metadata");
});

test("spEntityId honours an explicit SAML_SP_ENTITY_ID override", () => {
  const prev = process.env.SAML_SP_ENTITY_ID;
  process.env.SAML_SP_ENTITY_ID = "https://sp.override/entity";
  try { assert.equal(svc().spEntityId(), "https://sp.override/entity"); }
  finally { if (prev === undefined) delete process.env.SAML_SP_ENTITY_ID; else process.env.SAML_SP_ENTITY_ID = prev; }
});

// ============ InResponseTo cache (getAsync/saveAsync/removeAsync + sweep/expiry) ============
test("InResponseToCache: save then get returns the value; second save of same key returns null", async () => {
  const cache = svc().cache;
  const item = await cache.saveAsync("req-1", "val-1");
  assert.equal(item.value, "val-1");
  assert.equal(typeof item.createdAt, "number");
  assert.equal(await cache.getAsync("req-1"), "val-1");
  assert.equal(await cache.saveAsync("req-1", "val-2"), null); // duplicate id not overwritten
  assert.equal(await cache.getAsync("req-1"), "val-1");
});

test("InResponseToCache: removeAsync returns the key when present, null when absent (idempotent consume)", async () => {
  const cache = svc().cache;
  await cache.saveAsync("req-x", "v");
  assert.equal(await cache.removeAsync("req-x"), "req-x");
  assert.equal(await cache.getAsync("req-x"), null);
  assert.equal(await cache.removeAsync("req-x"), null); // already gone → replay of a consumed id fails
});

test("InResponseToCache: an expired entry is swept and reads back as null", async () => {
  const cache = svc().cache;
  await cache.saveAsync("stale", "v");
  cache.m.get("stale").exp = Date.now() - 1; // force expiry
  assert.equal(await cache.getAsync("stale"), null); // sweep drops it
  assert.equal(cache.m.has("stale"), false);
});

test("InResponseToCache: getAsync of an unknown key is null", async () => {
  assert.equal(await svc().cache.getAsync("never-seen"), null);
});

// ============ getConfig ============
test("getConfig: missing org → safe disabled defaults", async () => {
  const cfg = await svc().getConfig("missing");
  assert.equal(cfg.enabled, false);
  assert.deepEqual(cfg.allowedDomains, []);
  assert.equal(cfg.hasCert, false);
  assert.equal(cfg.nameIdFormat, NAMEID_EMAIL);
});

test("getConfig: reflects stored samlConfig and never leaks the cert (hasCert boolean only)", async () => {
  const orgs = mockOrgs({ byPk: { o1: { id: "o1", samlConfig: {
    enabled: true, idpEntityId: "https://idp/meta", idpSsoUrl: "https://idp/sso",
    idpCert: "SECRETBASE64", allowedDomains: ["acme.com"], buttonLabel: "Acme SSO",
    wantAuthnResponseSigned: true, allowEmailLinking: true,
  } } } });
  const cfg = await svc({ orgs }).getConfig("o1");
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.hasCert, true);
  assert.equal("idpCert" in cfg, false); // raw cert never returned
  assert.deepEqual(cfg.allowedDomains, ["acme.com"]);
  assert.equal(cfg.buttonLabel, "Acme SSO");
  assert.equal(cfg.wantAuthnResponseSigned, true);
  assert.equal(cfg.allowEmailLinking, true);
});

// ============ setConfig — validation + enable gate ============
test("setConfig: non-https IdP SSO URL is rejected", async () => {
  await assert.rejects(() => svc().setConfig("o1", { idpSsoUrl: "http://idp/sso" }), /https:\/\/ URL/);
});

test("setConfig: a certificate chain (multiple PEM blocks) is rejected", async () => {
  const chain = REAL_CERT_PEM + "\n" + REAL_CERT_PEM;
  await assert.rejects(() => svc().setConfig("o1", { idpCert: chain }), /certificate chain is not supported/);
});

test("setConfig: a too-short / non-base64 cert is rejected", async () => {
  await assert.rejects(() => svc().setConfig("o1", { idpCert: "-----BEGIN CERTIFICATE-----\nABC\n-----END CERTIFICATE-----" }), /not valid base64\/PEM/);
});

test("setConfig: base64-shaped but non-X.509 cert is rejected", async () => {
  await assert.rejects(() => svc().setConfig("o1", { idpCert: "A".repeat(120) }), /not a valid X\.509 certificate/);
});

test("setConfig: a masked cert (•••) leaves the stored cert untouched (no re-validation)", async () => {
  const orgs = mockOrgs({ byPk: { o1: { id: "o1", samlConfig: { idpCert: "EXISTINGBASE64BODY", enabled: false } } } });
  const s = svc({ orgs });
  await s.setConfig("o1", { idpCert: "••••••••", buttonLabel: "x" });
  assert.equal(orgs.updated[0].patch.samlConfig.idpCert, "EXISTINGBASE64BODY");
});

test("setConfig: enabling without entityId/SSO/cert is rejected", async () => {
  await assert.rejects(() => svc().setConfig("o1", { enabled: true, allowedDomains: ["acme.com"] }),
    /requires the IdP entity ID, SSO URL, and signing certificate/);
});

test("setConfig: enabling without any allowed domain is rejected (the JIT gate)", async () => {
  await assert.rejects(() => svc().setConfig("o1", {
    enabled: true, idpEntityId: "https://idp/meta", idpSsoUrl: "https://idp/sso", idpCert: REAL_CERT_PEM, allowedDomains: [],
  }), /at least one allowed email domain/);
});

test("setConfig: a valid enable persists a normalized config (domains deduped/lowercased/@-stripped) + validates cert", async () => {
  const orgs = mockOrgs({ byPk: { o1: { id: "o1", samlConfig: {} } } });
  const s = svc({ orgs });
  await s.setConfig("o1", {
    enabled: true, idpEntityId: "  https://idp/meta  ", idpSsoUrl: " https://idp/sso ", idpCert: REAL_CERT_PEM,
    allowedDomains: ["@Acme.com", "acme.com", "  BETA.io ", ""], buttonLabel: "Acme", nameIdFormat: NAMEID_EMAIL,
    wantAuthnResponseSigned: true,
  });
  const saved = orgs.updated[0].patch.samlConfig;
  assert.equal(saved.enabled, true);
  assert.equal(saved.idpEntityId, "https://idp/meta"); // trimmed
  assert.equal(saved.idpSsoUrl, "https://idp/sso");
  assert.deepEqual(saved.allowedDomains, ["acme.com", "beta.io"]); // deduped, lowercased, @ + empties dropped
  assert.equal(typeof saved.idpCert, "string");
  assert.ok(saved.idpCert.length > 64 && !saved.idpCert.includes("BEGIN"));
});

test("setConfig: a partial update (only enabled:false) preserves the stored IdP config", async () => {
  const orgs = mockOrgs({ byPk: { o1: { id: "o1", samlConfig: {
    enabled: true, idpEntityId: "https://idp/meta", idpSsoUrl: "https://idp/sso", idpCert: "STOREDBODY", allowedDomains: ["acme.com"],
  } } } });
  await svc({ orgs }).setConfig("o1", { enabled: false });
  const saved = orgs.updated[0].patch.samlConfig;
  assert.equal(saved.enabled, false);
  assert.equal(saved.idpEntityId, "https://idp/meta"); // not blanked
  assert.equal(saved.idpCert, "STOREDBODY");
  assert.deepEqual(saved.allowedDomains, ["acme.com"]);
});

// ============ login (SP-initiated start) ============
test("login: org missing or SAML disabled → BadRequest", async () => {
  await assert.rejects(() => svc().login("ghost"), /SAML is not enabled/);
  const orgs = mockOrgs({ bySlug: { acme: { id: "o1", slug: "acme", samlConfig: { enabled: false } } } });
  await assert.rejects(() => svc({ orgs }).login("acme"), /SAML is not enabled/);
});

test("login: enabled → signs a scoped 10m relay-state token and returns the IdP redirect URL", async () => {
  const org = { id: "o1", slug: "acme", samlConfig: { enabled: true, idpSsoUrl: "https://idp/sso", idpCert: "c", idpEntityId: "https://idp/meta" } };
  const orgs = mockOrgs({ bySlug: { acme: org } });
  const jwt = mockJwt({ sign(payload, opts) { this.signed.push({ payload, opts }); return "RELAY_TOKEN"; } });
  const s = svc({ orgs, jwt });
  let gotRelay;
  s.samlFor = () => ({ async getAuthorizeUrlAsync(relay) { gotRelay = relay; return "https://idp/sso?SAMLRequest=..&RelayState=" + relay; } });
  const { location } = await s.login("acme");
  assert.equal(gotRelay, "RELAY_TOKEN");
  assert.ok(location.startsWith("https://idp/sso?SAMLRequest="));
  assert.deepEqual(jwt.signed[0].payload, { k: "saml", o: "acme" });
  assert.equal(jwt.signed[0].opts.expiresIn, "10m");
});

// ============ acs (assertion consume → session) ============
const ENABLED_ORG = { id: "o1", slug: "acme", samlConfig: {
  enabled: true, idpEntityId: "https://idp/meta", idpCert: "c", allowedDomains: ["acme.com"],
} };
function acsSvc({ profile, validateThrows = false, users, jwtVerify, orgCfg } = {}) {
  const org = orgCfg || ENABLED_ORG;
  const orgs = mockOrgs({ bySlug: { [org.slug]: org } });
  const jwt = mockJwt({
    verify: jwtVerify || (() => ({ k: "saml", o: org.slug })),
    sign(payload) { this.signed.push({ payload }); return "SESSION." + payload.sub; },
  });
  const s = svc({ orgs, users: users || mockUsers(), jwt });
  s.samlFor = () => ({
    async validatePostResponseAsync() { if (validateThrows) throw new Error("XSW/signature bad"); return { profile }; },
  });
  return { s, jwt, orgs };
}
const B64_RESP = Buffer.from("<Response InResponseTo=\"req-abc\"></Response>", "utf8").toString("base64");

test("acs: missing SAMLResponse → Unauthorized", async () => {
  const { s } = acsSvc({ profile: {} });
  await assert.rejects(() => s.acs("", "relay"), /missing SAMLResponse/);
});

test("acs: an unverifiable relay state → Unauthorized (invalid or expired)", async () => {
  const { s } = acsSvc({ profile: {}, jwtVerify: () => { throw new Error("bad sig"); } });
  await assert.rejects(() => s.acs(B64_RESP, "tampered"), /invalid or expired SAML relay state/);
});

test("acs: relay state with the wrong tag/slug → Unauthorized (mismatch)", async () => {
  const { s } = acsSvc({ profile: {}, jwtVerify: () => ({ k: "sso", o: "" }) });
  await assert.rejects(() => s.acs(B64_RESP, "relay"), /SAML relay state mismatch/);
});

test("acs: relay resolves an org where SAML is disabled → Unauthorized", async () => {
  const org = { id: "o1", slug: "acme", samlConfig: { enabled: false } };
  const { s } = acsSvc({ profile: {}, orgCfg: org });
  await assert.rejects(() => s.acs(B64_RESP, "relay"), /SAML is not enabled/);
});

test("acs: node-saml validation failure → opaque Unauthorized (no internal detail leaked)", async () => {
  const { s } = acsSvc({ validateThrows: true, profile: null });
  await assert.rejects(() => s.acs(B64_RESP, "relay"), (e) => {
    assert.match(e.message, /could not be validated/);
    assert.doesNotMatch(e.message, /XSW|signature/); // library diagnostics must NOT reflect out
    return true;
  });
});

test("acs: a validated-but-empty profile → Unauthorized (no assertion profile)", async () => {
  const { s } = acsSvc({ profile: null });
  await assert.rejects(() => s.acs(B64_RESP, "relay"), /no assertion profile/);
});

test("acs: assertion issuer not matching the configured IdP → Unauthorized (tenant boundary)", async () => {
  const { s } = acsSvc({ profile: { issuer: "https://evil/idp", nameID: "a@acme.com", nameIDFormat: NAMEID_EMAIL } });
  await assert.rejects(() => s.acs(B64_RESP, "relay"), /issuer does not match/);
});

test("acs: no NameID in the assertion → Unauthorized", async () => {
  const { s } = acsSvc({ profile: { issuer: "https://idp/meta", nameID: "" } });
  await assert.rejects(() => s.acs(B64_RESP, "relay"), /no NameID/);
});

test("acs: no email derivable from the assertion → Unauthorized", async () => {
  const { s } = acsSvc({ profile: { issuer: "https://idp/meta", nameID: "opaque-persistent-id", attributes: { dept: "eng" } } });
  await assert.rejects(() => s.acs(B64_RESP, "relay"), /did not include an email/);
});

test("acs: email in a non-allowlisted domain → Unauthorized (JIT gate)", async () => {
  const { s } = acsSvc({ profile: { issuer: "https://idp/meta", nameID: "eve@evil.com", nameIDFormat: NAMEID_EMAIL } });
  await assert.rejects(() => s.acs(B64_RESP, "relay"), /domain @evil\.com is not allowed/);
});

test("acs: new user is JIT-provisioned in THIS org, bound to saml:<NameID>, and gets a session token", async () => {
  const users = mockUsers([]);
  const { s, jwt } = acsSvc({ users, profile: { issuer: "https://idp/meta", nameID: "Alice@Acme.com", nameIDFormat: NAMEID_EMAIL } });
  const { token } = await s.acs(B64_RESP, "relay");
  assert.equal(users.created.length, 1);
  const u = users.created[0];
  assert.equal(u.orgId, "o1");
  assert.equal(u.email, "alice@acme.com");          // lowercased
  assert.equal(u.role, "member");                    // JIT is always a member
  assert.equal(u.ssoSub, "saml:Alice@Acme.com");     // bound to the exact NameID
  assert.equal(u.username, "alice");
  assert.equal(jwt.signed.at(-1).payload.sub, u.id);
  assert.equal(token, "SESSION." + u.id);
});

test("acs: returning user already bound to the same saml subject logs in (no create)", async () => {
  const users = mockUsers([{ id: "u1", orgId: "o1", email: "bob@acme.com", username: "bob", role: "member", ssoSub: "saml:bob@acme.com" }]);
  const { s } = acsSvc({ users, profile: { issuer: "https://idp/meta", nameID: "bob@acme.com", nameIDFormat: NAMEID_EMAIL } });
  const { token } = await s.acs(B64_RESP, "relay");
  assert.equal(users.created.length, 0);
  assert.equal(users.updated.length, 0);
  assert.equal(token, "SESSION.u1");
});

test("acs: an account bound to a DIFFERENT SSO identity → Unauthorized (takeover guard)", async () => {
  const users = mockUsers([{ id: "u1", orgId: "o1", email: "bob@acme.com", username: "bob", ssoSub: "oidc:other" }]);
  const { s } = acsSvc({ users, profile: { issuer: "https://idp/meta", nameID: "bob@acme.com", nameIDFormat: NAMEID_EMAIL } });
  await assert.rejects(() => s.acs(B64_RESP, "relay"), /linked to a different SSO identity/);
});

test("acs: a pre-existing UNBOUND account with allowEmailLinking OFF → Unauthorized (no silent link)", async () => {
  const users = mockUsers([{ id: "u1", orgId: "o1", email: "bob@acme.com", username: "bob", ssoSub: null }]);
  const { s } = acsSvc({ users, profile: { issuer: "https://idp/meta", nameID: "bob@acme.com", nameIDFormat: NAMEID_EMAIL } });
  await assert.rejects(() => s.acs(B64_RESP, "relay"), /administrator must enable email-based account linking/);
  assert.equal(users.updated.length, 0);
});

test("acs: a pre-existing UNBOUND account with allowEmailLinking ON binds the saml subject + logs in", async () => {
  const users = mockUsers([{ id: "u1", orgId: "o1", email: "bob@acme.com", username: "bob", ssoSub: null }]);
  const org = { id: "o1", slug: "acme", samlConfig: { enabled: true, idpEntityId: "https://idp/meta", idpCert: "c", allowedDomains: ["acme.com"], allowEmailLinking: true } };
  const { s } = acsSvc({ users, orgCfg: org, profile: { issuer: "https://idp/meta", nameID: "bob@acme.com", nameIDFormat: NAMEID_EMAIL } });
  const { token } = await s.acs(B64_RESP, "relay");
  assert.equal(users.updated.length, 1);
  assert.deepEqual(users.updated[0].patch, { ssoSub: "saml:bob@acme.com" });
  assert.equal(token, "SESSION.u1");
});

test("acs: a username collision on JIT provisioning disambiguates with a numeric suffix", async () => {
  const users = mockUsers([{ id: "u1", orgId: "o1", email: "other@acme.com", username: "alice", ssoSub: "saml:x" }]);
  const { s } = acsSvc({ users, profile: { issuer: "https://idp/meta", nameID: "alice@acme.com", nameIDFormat: NAMEID_EMAIL } });
  await s.acs(B64_RESP, "relay");
  assert.equal(users.created[0].username, "alice2"); // "alice" taken → alice2
});

test("acs: the top-level InResponseTo is consumed so a replay of the same response fails next time", async () => {
  const users = mockUsers([]);
  const { s } = acsSvc({ users, profile: { issuer: "https://idp/meta", nameID: "alice@acme.com", nameIDFormat: NAMEID_EMAIL } });
  await s.cache.saveAsync("req-abc", "outstanding"); // simulate the id issued at /login
  await s.acs(B64_RESP, "relay");
  assert.equal(await s.cache.getAsync("req-abc"), null); // consumed
});

// ============ samlFor (per-org node-saml instance build — in-memory, no IdP) ============
test("samlFor: builds a per-org node-saml instance from the stored config (no live IdP)", () => {
  const norm = REAL_CERT_PEM.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const inst = svc().samlFor({ idpSsoUrl: "https://idp/sso", idpCert: norm, idpEntityId: "https://idp/meta", wantAuthnResponseSigned: true });
  assert.equal(typeof inst.getAuthorizeUrlAsync, "function");
  assert.equal(typeof inst.validatePostResponseAsync, "function");
});

// ============ metadata ============
test("metadata: renders SP metadata XML carrying our entityID + ACS location", async () => {
  const xml = await svc().metadata();
  assert.equal(typeof xml, "string");
  assert.match(xml, /EntityDescriptor/);
  assert.match(xml, /https:\/\/cagis\.example\.com\/auth\/saml\/metadata/); // entityID
  assert.match(xml, /https:\/\/cagis\.example\.com\/auth\/saml\/acs/);      // ACS location
});

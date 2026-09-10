// Unit tests for the tenant-package resolvers — the security-critical core of Super-Admin package config.
// A package is a NAMED TIER that sets a baseline for BOTH functionality (capabilities) and UI (menus);
// a tenant (org) can OVERRIDE any feature, and a per-user override can only further RESTRICT. Resolution
// order: package baseline → org override wins → user can only tighten. All of package-resolve.ts's unit
// coverage lives in this one file (node --test doesn't union a module across test-file processes).
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveTenantCaps, resolveUserCaps, resolveMenu, sanitizeCapabilities, sanitizeMenuConfig, CAPABILITIES } from "../dist/packages/package-resolve.js";

test("resolveTenantCaps: nothing configured → every capability on (backward compatible)", () => {
  const caps = resolveTenantCaps(null, null);
  for (const c of CAPABILITIES) assert.equal(caps[c], true, `${c} defaults on`);
});

test("resolveTenantCaps: a package disables a feature as the tier baseline", () => {
  const caps = resolveTenantCaps({ forensics: false }, null);
  assert.equal(caps.forensics, false, "package tier disables forensics");
  assert.equal(caps.dlp, true, "unrelated caps stay on");
});

test("resolveTenantCaps: a tenant override WINS over the package baseline (both directions)", () => {
  // package off → org turns it on
  assert.equal(resolveTenantCaps({ forensics: false }, { forensics: true }).forensics, true, "org re-enables");
  // package on → org turns it off
  assert.equal(resolveTenantCaps({}, { dlp: false }).dlp, false, "org disables");
  // org override of one cap doesn't touch others
  assert.equal(resolveTenantCaps({ forensics: false }, { dlp: false }).forensics, false, "package's forensics-off still applies");
});

test("resolveUserCaps: a user override can only RESTRICT, never grant beyond the tenant", () => {
  const tenant = resolveTenantCaps({ forensics: false }, null); // forensics off at tenant
  // user cannot enable a capability the tenant disabled
  assert.equal(resolveUserCaps(tenant, { forensics: true }).forensics, false, "user can't grant forensics the tier disabled");
  // user can disable a capability the tenant allows
  const tenant2 = resolveTenantCaps(null, null); // all on
  assert.equal(resolveUserCaps(tenant2, { dlp: false }).dlp, false, "user restricts dlp");
  assert.equal(resolveUserCaps(tenant2, null).audit, true, "no user override → inherits tenant");
});

test("resolveUserCaps composes the full chain: package → org → user", () => {
  const tenant = resolveTenantCaps({ forensics: false, audit: false }, { audit: true }); // audit re-enabled by org
  const eff = resolveUserCaps(tenant, { inventory: false });
  assert.equal(eff.forensics, false, "package disabled, org didn't override → off");
  assert.equal(eff.audit, true, "org re-enabled → on");
  assert.equal(eff.inventory, false, "user restricted → off");
  assert.equal(eff.gate, true, "untouched → on");
});

test("sanitizeCapabilities keeps only known caps as explicit booleans (absent = inherit)", () => {
  const out = sanitizeCapabilities({ forensics: false, dlp: true, bogus: true, gate: 0 });
  assert.equal(out.forensics, false);
  assert.equal(out.dlp, true);
  assert.equal(out.gate, true, "0 is not === false → treated as enable; only explicit false disables");
  assert.ok(!("bogus" in out), "unknown capability dropped");
  assert.ok(!("audit" in out), "un-provided capability omitted (inherits)");
});

test("sanitizeMenuConfig keeps BOTH show (true) and hide (false) on valid slugs, bounded", () => {
  const out = sanitizeMenuConfig({ "llm-routing": false, forensics: true, "bad key!": false, "": true });
  assert.equal(out["llm-routing"], false, "hide kept");
  assert.equal(out.forensics, true, "show kept (override-to-show over a package)");
  assert.ok(!("bad key!" in out), "non-slug key dropped");
  assert.ok(!("" in out), "empty key dropped");
  assert.deepEqual(sanitizeMenuConfig(null), {});
  const big = {}; for (let i = 0; i < 300; i++) big[`m${i}`] = false;
  assert.ok(Object.keys(sanitizeMenuConfig(big)).length <= 200, "bounded to 200");
});

test("resolveMenu: package hides menus; a tenant override can re-show or additionally hide", () => {
  // package hides a menu → hidden
  assert.deepEqual(resolveMenu({ "llm-routing": false }, null), { "llm-routing": false });
  // org re-shows a package-hidden menu
  assert.deepEqual(resolveMenu({ "llm-routing": false }, { "llm-routing": true }), {});
  // org hides an additional menu
  assert.deepEqual(resolveMenu({ "llm-routing": false }, { forensics: false }), { "llm-routing": false, forensics: false });
  // nothing hidden → empty (all visible)
  assert.deepEqual(resolveMenu(null, null), {});
});

// Tenant-package resolvers — the security-critical core of Super-Admin package configuration, kept as
// DEPENDENCY-FREE pure functions so it can be the single shared core for BOTH server-side enforcement
// (users.service effectiveCapabilities) and UI menu gating (auth.service me()), and unit-tested in isolation.
//
// A package is a NAMED TIER that sets a baseline for functionality (capabilities) AND UI (menus). A tenant
// (org) can OVERRIDE any feature; a per-user override can only further RESTRICT. Resolution order:
// package baseline → org override WINS (either direction) → user can only tighten.

// Canonical capability list (moved here so the resolver has no dependency on users.service).
export const CAPABILITIES = ["gate", "dlp", "audit", "ask", "inventory", "forensics", "hosted_visibility"];

// A capability layer stores only EXPLICIT choices ({ cap: false } to disable, { cap: true } to enable);
// a key that is absent means "inherit the layer below". "Set" therefore = the key is present in the object.
const isSet = (layer: any, c: string) => layer && Object.prototype.hasOwnProperty.call(layer, c);

// Tenant-effective capabilities: the org override wins over the package baseline (either direction); a
// capability is ON unless a more-specific present layer sets it false. Absent everywhere → on (so a system
// with no packages configured behaves exactly as before).
export function resolveTenantCaps(pkgCaps: any, orgCaps: any): Record<string, boolean> {
  return Object.fromEntries(CAPABILITIES.map((c) => {
    const on = isSet(orgCaps, c) ? orgCaps[c] !== false
      : isSet(pkgCaps, c) ? pkgCaps[c] !== false
        : true;
    return [c, on];
  }));
}

// User-effective capabilities: a per-user override can only RESTRICT (tenant AND user) — it can NEVER grant
// a capability the package/tenant disabled. This preserves the existing "org AND user must allow" security
// property, with the package now setting the tenant baseline.
export function resolveUserCaps(tenantCaps: Record<string, boolean>, userCaps: any): Record<string, boolean> {
  return Object.fromEntries(CAPABILITIES.map((c) => [c, !!tenantCaps[c] && (isSet(userCaps, c) ? userCaps[c] !== false : true)]));
}

// Sanitize a capabilities map (package tier or per-tenant override) to explicit booleans on the known
// capability keys only. Keys the admin didn't send are omitted → "inherit the layer below". Stored keys are
// explicit true (force-enable) / false (force-disable) so an override can go EITHER direction over a package.
export function sanitizeCapabilities(input: any): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const c of CAPABILITIES) if (input && Object.prototype.hasOwnProperty.call(input, c)) out[c] = input[c] !== false;
  return out;
}

// Sanitize a menu-visibility map to explicit booleans on menu slugs. Unlike the pre-package sparse form,
// BOTH true (show) and false (hide) are kept, so a tenant override can re-show a package-hidden menu, and a
// package tier can hide menus. Absent keys inherit the layer below. Bounded to 200 entries.
export function sanitizeMenuConfig(input: any): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!input || typeof input !== "object") return out;
  for (const [k, v] of Object.entries(input)) {
    const key = String(k).trim();
    if (!/^[a-z0-9-]{1,64}$/i.test(key)) continue; // menu slugs only (e.g. "agent-inventory")
    out[key] = Boolean(v);
    if (Object.keys(out).length >= 200) break; // bound the map
  }
  return out;
}

// Effective menu visibility: the package hides menus (sparse { key: false }); the org override wins — it can
// re-show a package-hidden menu (true) or hide additional menus (false). Returns the sparse HIDDEN set, the
// same shape orgs.menuConfig uses today, so the UI gating is unchanged downstream.
export function resolveMenu(pkgMenu: any, orgMenu: any): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  const keys = new Set([...Object.keys(pkgMenu || {}), ...Object.keys(orgMenu || {})]);
  for (const k of keys) {
    const hidden = isSet(orgMenu, k) ? orgMenu[k] === false
      : isSet(pkgMenu, k) ? pkgMenu[k] === false
        : false;
    if (hidden) out[k] = false;
  }
  return out;
}

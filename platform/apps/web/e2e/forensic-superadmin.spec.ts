import { test, expect, type Page } from "@playwright/test";

// e2e — Forensic Review must be configurable BY THE SUPER-ADMIN. A super-admin has no org of their own, so
// every forensics call (policy + bodies) is org-scoped and needs a tenant chosen. Before the fix the page
// sent no `org`, the policy GET 400'd ("org required"), the error was swallowed, and the Capture dropdown
// silently vanished — so a super-admin literally could not switch capture to "All". We assert: a super-admin
// sees a tenant picker; picking one loads the policy + shows Capture; switching to "All bodies" PUTs with the
// chosen org; and the bodies list is fetched with that org. A tenant-admin (own org) still sees the toggle
// with no picker and no org param.

async function route(page: Page, role: string, handlers: (url: string, method: string) => any) {
  await page.addInitScript(() => localStorage.setItem("cagis_token", "e2e-token"));
  const me = { username: role === "super_admin" ? "root" : "admin", role, plan: "enterprise", leadsTeams: false, leadsTeamIds: [] };
  await page.route(/127\.0\.0\.1:8091\//, (r) => {
    const url = r.request().url();
    const method = r.request().method();
    const ok = (b: any) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(b) });
    if (url.includes("/auth/me")) return ok(me);
    if (url.includes("/org/capabilities")) return ok({ capabilities: {}, plan: "enterprise" });
    const custom = handlers(url, method);
    if (custom !== undefined) return ok(custom);
    return ok({});
  });
}

const ORGS = [{ id: "o1", name: "Acme" }, { id: "o2", name: "Globex" }];
const EMPTY_BODIES = { rows: [], total: 0, page: 1, pageSize: 25, facets: { employees: [], surfaces: [] } };

test.describe("forensic review — super-admin capture config", () => {
  test("super-admin picks a tenant, then can switch Capture to All (PUT carries the org)", async ({ page }) => {
    let putBody: any = null;
    let policyOrg = "";        // the org the policy GET was scoped to
    let bodiesOrg = "";        // the org the bodies list was scoped to
    let mode = "flagged";
    await route(page, "super_admin", (url, method) => {
      if (url.includes("/orgs")) return ORGS;
      if (url.includes("/forensics/policy")) {
        const u = new URL(url);
        if (method === "PUT") { return null; } // handled below via a separate route for the body
        policyOrg = u.searchParams.get("org") || "";
        return { mode, form: "redacted", retentionDays: 30 };
      }
      if (url.includes("/audit-bodies")) {
        const u = new URL(url);
        bodiesOrg = u.searchParams.get("org") || "";
        return EMPTY_BODIES;
      }
      return undefined;
    });
    // Capture the PUT body distinctly (route() above returns null for PUT so this one wins on method).
    await page.route(/\/forensics\/policy/, async (r) => {
      if (r.request().method() !== "PUT") return r.fallback();
      putBody = JSON.parse(r.request().postData() || "{}");
      mode = putBody.mode || mode;
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ mode, form: "redacted", retentionDays: 30 }) });
    });

    await page.goto("/dashboard/dlp/bodies");
    await expect(page.getByRole("heading", { name: "Forensic review" })).toBeVisible();

    // Before a tenant is chosen, the Capture control is NOT shown — a prompt to pick a tenant is.
    await expect(page.getByText(/select a tenant/i)).toBeVisible();
    await expect(page.getByLabel("Capture")).toHaveCount(0);

    // The tenant picker lists every org.
    const picker = page.getByLabel("Tenant");
    await expect(picker).toBeVisible();
    await expect(picker.locator("option")).toHaveCount(ORGS.length + 1); // + the "Select…" placeholder

    // Pick Acme → policy + bodies load scoped to o1, and the Capture dropdown appears.
    await picker.selectOption("o1");
    await expect(page.getByLabel("Capture")).toBeVisible();
    await expect.poll(() => policyOrg).toBe("o1");
    await expect.poll(() => bodiesOrg).toBe("o1");

    // Switch capture to "All bodies" → PUT carries mode=all AND the chosen org.
    await page.getByLabel("Capture").selectOption("all");
    await expect.poll(() => putBody?.mode).toBe("all");
    expect(putBody.org).toBe("o1");
    await expect(page.getByText(/Storing every body/i)).toBeVisible();
  });

  test("tenant-admin sees the Capture toggle directly (own org, no picker, no org param)", async ({ page }) => {
    let policyHadOrg = false;
    await route(page, "tenant_admin", (url) => {
      if (url.includes("/forensics/policy")) { policyHadOrg = new URL(url).searchParams.has("org"); return { mode: "flagged", form: "redacted", retentionDays: 30 }; }
      if (url.includes("/audit-bodies")) return EMPTY_BODIES;
      if (url.includes("/orgs")) return ORGS; // should never be called for a tenant-admin, but harmless
      return undefined;
    });
    await page.goto("/dashboard/dlp/bodies");
    await expect(page.getByLabel("Capture")).toBeVisible();          // toggle visible immediately
    await expect(page.getByLabel("Tenant")).toHaveCount(0);          // no tenant picker
    expect(policyHadOrg).toBe(false);                                // own org derived from token, no ?org
  });
});

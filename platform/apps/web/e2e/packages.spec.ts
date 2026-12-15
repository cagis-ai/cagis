import { test, expect, type Page } from "@playwright/test";

// e2e — the super-admin Packages page (tenant tiers). Lists packages, shows what each disables/hides, and
// creates a new tier via the editor. A single handler for the API origin (:8091) so the page navigation
// (/dashboard/packages on :8090) isn't intercepted.

const CATALOG = { capabilities: ["gate", "dlp", "audit", "ask", "inventory", "forensics", "hosted_visibility"] };
const PACKAGES = [
  { id: "p1", name: "Starter", capabilities: { forensics: false, audit: false }, menuConfig: { "llm-routing": false }, isDefault: true, assignedCount: 3 },
  { id: "p2", name: "Enterprise", capabilities: {}, menuConfig: {}, isDefault: false, assignedCount: 1 },
];

async function signIn(page: Page, created: { hit: boolean }) {
  await page.addInitScript(() => localStorage.setItem("cagis_token", "e2e-token"));
  const me = { username: "root", role: "super_admin", plan: "enterprise", leadsTeams: false, leadsTeamIds: [] };
  await page.route(/127\.0\.0\.1:8091\//, (route) => {
    const url = route.request().url();
    const method = route.request().method();
    const ok = (body: any, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (url.includes("/auth/me")) return ok(me);
    if (url.includes("/packages/catalog")) return ok(CATALOG);
    if (url.includes("/packages")) {
      if (method === "POST") { created.hit = true; return ok({ id: "new", name: "Pro", capabilities: {}, menuConfig: {}, isDefault: false, assignedCount: 0 }, 201); }
      return ok(PACKAGES);
    }
    return ok({});
  });
}

test.describe("super-admin packages", () => {
  test("lists tiers with what each disables/hides", async ({ page }) => {
    await signIn(page, { hit: false });
    await page.goto("/dashboard/packages");
    await expect(page.getByRole("heading", { name: "Packages" })).toBeVisible();
    await expect(page.getByText("Starter")).toBeVisible();
    await expect(page.getByText("Default", { exact: false }).first()).toBeVisible();
    await expect(page.getByText(/Forensic capture/)).toBeVisible(); // a disabled feature is summarized
    await expect(page.getByText(/llm-routing/)).toBeVisible();       // a hidden menu is summarized
    await expect(page.getByText("3 tenants")).toBeVisible();
  });

  test("creates a new tier through the editor", async ({ page }) => {
    const created = { hit: false };
    await signIn(page, created);
    await page.goto("/dashboard/packages");
    await page.getByRole("button", { name: /New package/ }).click();
    await expect(page.getByRole("heading", { name: "New package" })).toBeVisible();
    await page.getByPlaceholder("e.g. Standard").fill("Pro");
    await page.getByRole("button", { name: "Create package" }).click();
    await expect.poll(() => created.hit).toBe(true); // POST /packages fired
    await expect(page.getByRole("heading", { name: "New package" })).toHaveCount(0); // dialog closed
  });
});

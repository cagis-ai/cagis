import { test, expect, type Page } from "@playwright/test";

// e2e — the in-page section nav (<PageNav>): a sticky "On this page" chip bar on long dashboard pages
// that jumps to a section instead of scrolling. Verified on the Inventory page (Assets / Skill & plugin
// usage / Devices). The Devices chip is conditional on there being devices, proving the item list is
// built from what actually renders.

const USAGE = {
  window: { days: 30, userId: null },
  totals: { events: 0, skills: 0, mcp: 0, subagents: 0, activeUsers: 0 },
  byAsset: [], byUser: [], gaps: { installedNotUsed: [], usedNotInstalled: [] },
};
const DEVICES = [{ id: "d1", hostname: "alice-mbp", os: "macOS", osVersion: "15.1", userName: "Alice", userEmail: "alice@x.com", lastSeenAt: "2026-09-11T09:00:00Z" }];

async function signIn(page: Page, devices: any[]) {
  await page.addInitScript(() => localStorage.setItem("cagis_token", "e2e-token"));
  const me = { username: "admin", role: "tenant_admin", plan: "enterprise", leadsTeams: false, leadsTeamIds: [] };
  await page.route("**/auth/me", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(me) }));
  await page.route("**/inventory/devices**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(devices) }));
  await page.route("**/inventory/assets**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: "[]" }));
  await page.route("**/inventory/usage**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(USAGE) }));
}

test.describe("in-page section nav", () => {
  test("renders an On this page nav and jumps to a section on click", async ({ page }) => {
    await signIn(page, DEVICES);
    await page.goto("/dashboard/inventory");

    const nav = page.getByRole("navigation", { name: "On this page" });
    await expect(nav).toBeVisible();
    await expect(nav.getByRole("link", { name: "Assets" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Skill & plugin usage" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Devices" })).toBeVisible();

    // Clicking a chip reflects the section in the URL hash (the jump target) without a full-page jump.
    await nav.getByRole("link", { name: "Skill & plugin usage" }).click();
    await expect(page).toHaveURL(/#usage$/);
  });

  test("omits a chip for a section that isn't present", async ({ page }) => {
    await signIn(page, []); // no devices → the Devices section (and its chip) don't render
    await page.goto("/dashboard/inventory");

    const nav = page.getByRole("navigation", { name: "On this page" });
    await expect(nav).toBeVisible();
    await expect(nav.getByRole("link", { name: "Assets" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Devices" })).toHaveCount(0);
  });
});

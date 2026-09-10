import { test, expect, type Page } from "@playwright/test";

// e2e — #4 first-party adoption fallback. When the Enterprise Analytics connector isn't configured, the
// Adoption page shows skill/plugin adoption sourced from CAGIS's OWN hooks (/inventory/usage), so the
// insight works on any plan. When Enterprise IS configured, the connector breakdowns take over and the
// first-party section is not shown.

const FIRST_PARTY = {
  window: { days: 30, userId: null },
  totals: { events: 9, skills: 2, mcp: 1, subagents: 0, activeUsers: 2 },
  byAsset: [
    { kind: "skill", name: "pptx", invocations: 5, users: 2, lastUsed: "2026-09-09T10:00:00Z" },
    { kind: "skill", name: "docx", invocations: 3, users: 1, lastUsed: "2026-09-09T10:00:00Z" },
    { kind: "mcp", name: "github-mcp", invocations: 1, users: 1, lastUsed: "2026-09-09T10:00:00Z" },
  ],
  byUser: [], gaps: { installedNotUsed: [], usedNotInstalled: [] },
};

async function signIn(page: Page, breakdowns: any) {
  await page.addInitScript(() => localStorage.setItem("cagis_token", "e2e-token"));
  const me = { username: "admin", role: "tenant_admin", plan: "team", leadsTeams: false, leadsTeamIds: [] };
  await page.route("**/auth/me", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(me) }));
  await page.route("**/connectors/engagement**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ rows: [], latest: null }) }));
  await page.route("**/connectors/user-activity**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ rows: [] }) }));
  await page.route("**/connectors/adoption-breakdowns**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(breakdowns) }));
  await page.route("**/inventory/usage**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(FIRST_PARTY) }));
}

test.describe("adoption first-party fallback", () => {
  test("shows first-party skill/plugin adoption when Enterprise Analytics is not configured", async ({ page }) => {
    await signIn(page, { configured: false });
    await page.goto("/dashboard/adoption");

    await expect(page.getByText("Skill & plugin adoption")).toBeVisible();
    await expect(page.getByText(/no Enterprise Analytics needed/i)).toBeVisible();
    // First-party top skills come from asset_usage_events.
    await expect(page.getByText("pptx")).toBeVisible();
    await expect(page.getByText("github-mcp")).toBeVisible();
  });

  test("hides the first-party section when the Enterprise connector is configured", async ({ page }) => {
    await signIn(page, { configured: true, skills: [{ name: "enterprise-skill", users: 12 }], connectors: [], projects: [] });
    await page.goto("/dashboard/adoption");

    // Enterprise breakdowns render; the first-party fallback section does not.
    await expect(page.getByText("enterprise-skill")).toBeVisible();
    await expect(page.getByText("Skill & plugin adoption")).toHaveCount(0);
  });

  test("does NOT show the fallback when the breakdowns call errors (fail-safe — no mislabeling)", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("cagis_token", "e2e-token"));
    const me = { username: "admin", role: "tenant_admin", plan: "team", leadsTeams: false, leadsTeamIds: [] };
    await page.route("**/auth/me", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(me) }));
    await page.route("**/connectors/engagement**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ rows: [], latest: null }) }));
    await page.route("**/connectors/user-activity**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ rows: [] }) }));
    // The breakdowns call fails → `breakdowns` stays null. The fallback must NOT render (we can't tell the
    // plan, so labeling it "no Enterprise Analytics needed" would be wrong).
    await page.route("**/connectors/adoption-breakdowns**", (r) => r.fulfill({ status: 500, contentType: "application/json", body: "{}" }));
    await page.route("**/inventory/usage**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(FIRST_PARTY) }));
    await page.goto("/dashboard/adoption");

    await expect(page.getByRole("heading", { name: "Adoption" })).toBeVisible();
    await expect(page.getByText("Skill & plugin adoption")).toHaveCount(0);
  });
});

import { test, expect, type Page } from "@playwright/test";

// e2e — #4 per-user filter on the first-party "Skill & plugin usage" section of the Inventory page.
// The filter options come from the UNFILTERED rollup (so narrowing to one user keeps every option), and
// selecting a user refetches /inventory/usage?user=<id> and scopes the tables. We stub the endpoint to
// branch on the `user` query param.

const ALL = {
  window: { days: 30, userId: null },
  totals: { events: 6, skills: 2, mcp: 1, subagents: 0, activeUsers: 2 },
  byAsset: [
    { kind: "skill", name: "pptx", invocations: 3, users: 1, lastUsed: "2026-09-09T10:00:00Z" },
    { kind: "skill", name: "docx", invocations: 2, users: 1, lastUsed: "2026-09-09T10:00:00Z" },
    { kind: "mcp", name: "github", invocations: 1, users: 1, lastUsed: "2026-09-09T10:00:00Z" },
  ],
  byUser: [
    { userId: "u-alice", user: "alice", invocations: 4, distinctAssets: 2, topAssets: ["pptx", "github"] },
    { userId: "u-bob", user: "bob", invocations: 2, distinctAssets: 1, topAssets: ["docx"] },
  ],
  // Gaps are ORG-wide even in a scoped response — the service keeps them so; the UI must hide them once a
  // single employee is selected (org-wide reclaim candidates must not be misattributed to one person).
  gaps: { installedNotUsed: [{ type: "skill", name: "unused-skill", owner: null, devices: 1 }], usedNotInstalled: [] },
};
const ALICE = {
  window: { days: 30, userId: "u-alice" },
  totals: { events: 4, skills: 1, mcp: 1, subagents: 0, activeUsers: 1 },
  byAsset: [
    { kind: "skill", name: "pptx", invocations: 3, users: 1, lastUsed: "2026-09-09T10:00:00Z" },
    { kind: "mcp", name: "github", invocations: 1, users: 1, lastUsed: "2026-09-09T10:00:00Z" },
  ],
  byUser: [{ userId: "u-alice", user: "alice", invocations: 4, distinctAssets: 2, topAssets: ["pptx", "github"] }],
  // The scoped response still carries the org-wide gap — the UI guard, not the data, must suppress it.
  gaps: { installedNotUsed: [{ type: "skill", name: "unused-skill", owner: null, devices: 1 }], usedNotInstalled: [] },
};

async function signIn(page: Page) {
  await page.addInitScript(() => localStorage.setItem("cagis_token", "e2e-token"));
  const me = { username: "admin", role: "tenant_admin", plan: "enterprise", leadsTeams: false, leadsTeamIds: [] };
  await page.route("**/auth/me", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(me) }));
  await page.route("**/inventory/devices**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: "[]" }));
  await page.route("**/inventory/assets**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: "[]" }));
  await page.route("**/inventory/usage**", (r) => {
    const user = new URL(r.request().url()).searchParams.get("user");
    return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(user ? ALICE : ALL) });
  });
}

test.describe("inventory usage per-user filter", () => {
  test("selecting an employee scopes the usage tables to them", async ({ page }) => {
    await signIn(page);
    await page.goto("/dashboard/inventory");

    // Target the section heading specifically — the page now also carries an "On this page" nav chip with
    // the same label, so a bare getByText would match two elements.
    await expect(page.getByRole("heading", { name: "Skill & plugin usage" })).toBeVisible();
    // Both employees' data is present org-wide; bob's docx shows in the Top skills table.
    await expect(page.getByText("docx").first()).toBeVisible();
    // Org-wide gaps show in the unfiltered (all-employees) view.
    await expect(page.getByText(/installed, never used/i)).toBeVisible();

    const filter = page.getByLabel("Filter usage by employee");
    await expect(filter.locator("option")).toHaveCount(3); // All + alice + bob

    // Scope to alice → refetch with ?user=u-alice → bob's docx disappears, active users drops to 1.
    await filter.selectOption("u-alice");
    await expect(page.getByText("docx")).toHaveCount(0);
    await expect(page.getByText("pptx").first()).toBeVisible();
    // The org-wide gaps must be SUPPRESSED in a per-employee view (guarded by `!usageUser`), so they
    // can't be misattributed to the selected employee.
    await expect(page.getByText(/installed, never used/i)).toHaveCount(0);
  });
});

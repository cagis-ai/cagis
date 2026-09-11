import { test, expect, type Page } from "@playwright/test";

// e2e — drill-downs on the Inventory "Skill & plugin usage" section. Every usage count is clickable and
// expands to the rows behind it via the shared <DrillDown> dialog:
//   • a Top-assets row → who runs that asset (fetches /inventory/usage/detail?name=…)
//   • a By-user row    → what that user runs (fetches /inventory/usage/detail?userId=…)
//   • a KPI-strip cell → the distinct list behind the count (in-memory, no fetch)
// Drill content uses names that appear ONLY in the dialog, so assertions can't collide with the tables
// behind the (non-modal) overlay.

const USAGE = {
  window: { days: 30, userId: null },
  totals: { events: 6, skills: 2, mcp: 1, subagents: 0, activeUsers: 2 },
  byAsset: [
    { kind: "skill", name: "pptx", invocations: 3, users: 2, lastUsed: "2026-09-09T10:00:00Z" },
    { kind: "skill", name: "docx", invocations: 2, users: 1, lastUsed: "2026-09-09T10:00:00Z" },
    { kind: "mcp", name: "github", invocations: 1, users: 1, lastUsed: "2026-09-09T10:00:00Z" },
  ],
  byUser: [
    { userId: "u-alice", user: "alice", invocations: 4, distinctAssets: 2, topAssets: ["pptx", "github"] },
    { userId: "u-bob", user: "bob", invocations: 2, distinctAssets: 1, topAssets: ["docx"] },
  ],
  gaps: { installedNotUsed: [], usedNotInstalled: [] },
};
// Detail rows carry DISTINCTIVE names (not present in the tables behind the dialog) so visibility
// assertions are unambiguous.
const ASSET_DETAIL = { mode: "asset", total: 2, rows: [
  { userId: "u-alice", user: "Alice Chen", invocations: 3, lastUsed: "2026-09-09T10:00:00Z" },
  { userId: "u-bob", user: "Bob Ray", invocations: 1, lastUsed: "2026-09-08T10:00:00Z" },
] };
const USER_DETAIL = { mode: "user", total: 2, rows: [
  { kind: "skill", name: "deck-builder", invocations: 3, lastUsed: "2026-09-09T10:00:00Z" },
  { kind: "mcp", name: "gh-connector", invocations: 1, lastUsed: "2026-09-08T10:00:00Z" },
] };

async function signIn(page: Page) {
  await page.addInitScript(() => localStorage.setItem("cagis_token", "e2e-token"));
  const me = { username: "admin", role: "tenant_admin", plan: "enterprise", leadsTeams: false, leadsTeamIds: [] };
  await page.route("**/auth/me", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(me) }));
  await page.route("**/inventory/devices**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: "[]" }));
  await page.route("**/inventory/assets**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: "[]" }));
  // One handler for both the rollup and its /detail drill-down (registered as a single glob so ordering
  // can't matter): branch on the path + query params.
  await page.route("**/inventory/usage**", (r) => {
    const url = new URL(r.request().url());
    const json = (b: any) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(b) });
    if (url.pathname.endsWith("/detail")) {
      if (url.searchParams.get("userId")) return json(USER_DETAIL);
      if (url.searchParams.get("name")) return json(ASSET_DETAIL);
      return json({ mode: "none", rows: [], total: 0 });
    }
    return json(USAGE);
  });
}

test.describe("inventory usage drill-downs", () => {
  test("a Top-assets row expands to who runs that asset", async ({ page }) => {
    await signIn(page);
    await page.goto("/dashboard/inventory");
    await expect(page.getByRole("heading", { name: "Skill & plugin usage" })).toBeVisible();

    await page.getByRole("cell", { name: "pptx", exact: true }).click(); // the byAsset name cell → row drill-down
    await expect(page.getByRole("heading", { name: "Who runs pptx" })).toBeVisible();
    await expect(page.getByText("Alice Chen")).toBeVisible(); // distinctive → only in the dialog
    await expect(page.getByText("Bob Ray")).toBeVisible();
  });

  test("a By-user row expands to everything that user runs", async ({ page }) => {
    await signIn(page);
    await page.goto("/dashboard/inventory");
    await expect(page.getByRole("heading", { name: "Skill & plugin usage" })).toBeVisible();

    await page.getByRole("cell", { name: "alice", exact: true }).click(); // the byUser row cell → user drill-down (a filter <option>alice</option> shares the text, so target the cell)
    await expect(page.getByRole("heading", { name: "alice's usage" })).toBeVisible();
    await expect(page.getByText("deck-builder")).toBeVisible();
    await expect(page.getByText("gh-connector")).toBeVisible();
  });

  test("a KPI-strip cell expands to the list behind the count (no fetch)", async ({ page }) => {
    await signIn(page);
    await page.goto("/dashboard/inventory");
    await expect(page.getByRole("heading", { name: "Skill & plugin usage" })).toBeVisible();

    await page.getByRole("button", { name: /Active users/ }).click();
    await expect(page.getByRole("heading", { name: "Active users" })).toBeVisible();
    // The drill table header "Distinct assets" is unique to the dialog (the By-user table uses "Distinct").
    await expect(page.getByText("Distinct assets")).toBeVisible();
  });
});

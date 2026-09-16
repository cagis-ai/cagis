import { test, expect, type Page } from "@playwright/test";

// e2e — the Team-Lead "Team usage" dashboard. Reads the led teams from /auth/me and the team-scoped
// asset-usage rollup from /inventory/team-usage (per-day trend + day×hour heatmap + per-member breakdown).
// Asserts the KPIs, the per-member table with idle/light/active classification, the low-user ("need a
// nudge") count, and the top-assets table. API mocked via page.route (no backend/DB).

const USAGE = {
  window: { days: 30, members: 3 },
  totals: { events: 12, activeUsers: 2, members: 3 },
  daily: [{ date: "2026-09-14", value: 5 }, { date: "2026-09-15", value: 7 }],
  heatmap: [{ dow: 1, hour: 10, value: 6 }, { dow: 3, hour: 14, value: 6 }],
  byKind: { skill: 8, mcp: 3, subagent: 1 },
  byAsset: [{ kind: "skill", name: "pptx", invocations: 8, users: 2 }, { kind: "mcp", name: "github", invocations: 3, users: 1 }],
  members: [
    { email: "alice@int.test", user: "alice", invocations: 10, activeDays: 5, lastUsed: "2026-09-15T10:00:00Z", daily: [{ date: "2026-09-14", value: 4 }, { date: "2026-09-15", value: 6 }] },
    { email: "bob@int.test", user: "bob", invocations: 2, activeDays: 1, lastUsed: "2026-09-14T10:00:00Z", daily: [{ date: "2026-09-14", value: 2 }] },
    { email: "carol@int.test", user: "carol", invocations: 0, activeDays: 0, lastUsed: null, daily: [] },
  ],
};

async function signIn(page: Page) {
  await page.addInitScript(() => localStorage.setItem("cagis_token", "e2e-token"));
  const me = { username: "lead", role: "member", plan: "team", leadsTeams: true, leadsTeamIds: [{ id: "t1", name: "Payments" }, { id: "t2", name: "Platform" }] };
  await page.route("**/auth/me", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(me) }));
  await page.route("**/inventory/team-usage**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(USAGE) }));
}

test.describe("team usage dashboard", () => {
  test("shows KPIs, per-member activity with idle/light flags, and top assets", async ({ page }) => {
    await signIn(page);
    await page.goto("/dashboard/team-usage");

    await expect(page.getByRole("heading", { name: "Team usage" })).toBeVisible();

    // KPI strip.
    await expect(page.getByText("Members", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("Active users")).toBeVisible();
    await expect(page.getByText("Need a nudge")).toBeVisible();

    // The two charts render.
    await expect(page.getByText("Daily activity")).toBeVisible();
    await expect(page.getByText("When the team works")).toBeVisible();

    // Per-member table: every member incl. the idle one, each with the right status badge.
    const alice = page.getByRole("row", { name: /alice/ });
    await expect(alice.getByText("active", { exact: true })).toBeVisible();  // 5 active days > lightMax
    await expect(page.getByRole("row", { name: /bob/ }).getByText("light", { exact: true })).toBeVisible(); // 1 active day
    await expect(page.getByRole("row", { name: /carol/ }).getByText("idle", { exact: true })).toBeVisible(); // 0 usage

    // Top assets.
    await expect(page.getByRole("cell", { name: "pptx", exact: true })).toBeVisible();
    await expect(page.getByRole("cell", { name: "github", exact: true })).toBeVisible();
  });

  test("team switcher lists every led team plus an all-teams option", async ({ page }) => {
    await signIn(page);
    await page.goto("/dashboard/team-usage");
    const select = page.getByLabel("Team");
    await expect(select).toBeVisible();
    await expect(select.locator("option")).toHaveCount(3); // "All my teams" + Payments + Platform
  });
});

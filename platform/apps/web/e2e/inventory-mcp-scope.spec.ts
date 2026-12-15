import { test, expect, type Page } from "@playwright/test";

// e2e — the Inventory "Assets" table surfaces WHERE each MCP server comes from (its capture `scope`),
// reported by the CAGIS inventory hook: user / project (per-repo `claude mcp add`) / project-file
// (a team-shared .mcp.json) / managed (settings.json) / desktop (Claude Desktop). Every scoped MCP row
// shows a scope badge, and an "MCP scope" filter narrows the table to a single scope so a security owner
// can isolate the per-repo connectors that used to be invisible to inventory. API mocked via page.route
// (no backend/DB), matching inventory-usage-drilldown.spec.ts.

const ASSETS = [
  { id: "m-proj", type: "mcp_server", name: "ticketing", riskLevel: "low", source: "plugin", deviceId: "d1", meta: { url: "https://tickets.example.com/mcp", transport: "http", scope: "project" }, lastSeenAt: "2026-09-15T10:00:00Z" },
  { id: "m-user", type: "mcp_server", name: "gh-user", riskLevel: "low", source: "plugin", deviceId: "d1", meta: { command: "npx", scope: "user" }, lastSeenAt: "2026-09-15T10:00:00Z" },
  { id: "m-desk", type: "mcp_server", name: "desk-mcp", riskLevel: "low", source: "plugin", deviceId: "d1", meta: { command: "d", scope: "desktop" }, lastSeenAt: "2026-09-15T10:00:00Z" },
  { id: "s-pptx", type: "skill", name: "pptx-skill", riskLevel: "low", source: "plugin", deviceId: "d1", meta: { sha: "abc123" }, lastSeenAt: "2026-09-15T10:00:00Z" },
];

const USAGE_EMPTY = { window: { days: 30, userId: null }, totals: { events: 0, skills: 0, mcp: 0, subagents: 0, activeUsers: 0 }, byAsset: [], byUser: [], gaps: { installedNotUsed: [], usedNotInstalled: [] } };

async function signIn(page: Page) {
  await page.addInitScript(() => localStorage.setItem("cagis_token", "e2e-token"));
  const me = { username: "admin", role: "tenant_admin", plan: "enterprise", leadsTeams: false, leadsTeamIds: [] };
  await page.route("**/auth/me", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(me) }));
  await page.route("**/inventory/devices**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: "[]" }));
  await page.route("**/inventory/assets**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(ASSETS) }));
  await page.route("**/inventory/usage**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(USAGE_EMPTY) }));
}

test.describe("inventory MCP scope", () => {
  test("each MCP server row shows its capture scope as a badge", async ({ page }) => {
    await signIn(page);
    await page.goto("/dashboard/inventory");

    const ticketing = page.getByRole("row", { name: /ticketing/ });
    await expect(ticketing).toBeVisible();
    await expect(ticketing.getByText("Project", { exact: true })).toBeVisible();
    await expect(page.getByRole("row", { name: /gh-user/ }).getByText("User", { exact: true })).toBeVisible();
    await expect(page.getByRole("row", { name: /desk-mcp/ }).getByText("Desktop", { exact: true })).toBeVisible();
  });

  test("the MCP scope filter narrows the Assets table to one scope", async ({ page }) => {
    await signIn(page);
    await page.goto("/dashboard/inventory");
    // Locate assets by ROW, not by an exact-named cell: an MCP server's name cell also holds its scope
    // badge (asserted by the spec above), so that cell's accessible name is "ticketing Project" and an
    // exact "ticketing" match can never resolve. The behaviour under test — which assets remain after
    // filtering — is unchanged.
    const asset = (name: string) => page.getByRole("row", { name: new RegExp(name) });
    await expect(asset("ticketing")).toBeVisible();
    await expect(asset("gh-user")).toBeVisible();

    await page.getByLabel("MCP scope").selectOption("project");

    await expect(asset("ticketing")).toBeVisible();
    // user- and desktop-scoped MCP, plus the non-MCP skill, are filtered out
    await expect(asset("gh-user")).toHaveCount(0);
    await expect(asset("desk-mcp")).toHaveCount(0);
    await expect(asset("pptx-skill")).toHaveCount(0);
  });
});

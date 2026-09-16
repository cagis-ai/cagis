import { test, expect, type Page } from "@playwright/test";

// e2e — the team lead's "My team" page. It reads the led teams from /auth/me (leadsTeamIds) and the
// per-member detail from /teams/:id/members. We stub both and assert the lead sees every member's cost,
// activity and governance posture, the team spend-vs-budget tile, and the empty state when they lead none.

async function signIn(page: Page, me: any) {
  await page.addInitScript(() => localStorage.setItem("cagis_token", "e2e-token"));
  await page.route("**/auth/me", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(me) }));
}

const TEAM_MEMBERS = {
  team: {
    id: "t1", name: "Payments", spendUsd: 15,
    budget: { enabled: true, monthlyUsdLimit: 50, perUserMonthlyUsdLimit: null, onExceed: "block", inherits: false },
    routing: { enabled: true, primary: "anthropic", providers: ["anthropic"], hasOwnKey: true, inherits: false },
  },
  members: [
    { id: "u1", username: "alice", email: "alice@int.test", role: "member", hasToken: true, capabilities: { gate: true, dlp: false, audit: true, ask: true, inventory: true, forensics: true, hosted_visibility: true }, costUsd: 7, events: 12, activeDays: 5, lastSeen: "2026-09-08T10:00:00Z", inputTokens: 1000, outputTokens: 500 },
    { id: "u2", username: "bob", email: "bob@int.test", role: "member", hasToken: true, capabilities: { gate: true, dlp: true, audit: true, ask: true, inventory: true, forensics: true, hosted_visibility: true }, costUsd: 5, events: 8, activeDays: 3, lastSeen: "2026-09-07T10:00:00Z", inputTokens: 800, outputTokens: 300 },
    { id: "u3", username: "carol", email: "carol@int.test", role: "member", hasToken: false, capabilities: {}, costUsd: 0, events: 0, activeDays: 0, lastSeen: null, inputTokens: 0, outputTokens: 0 },
  ],
  totals: { members: 3, costUsd: 12 },
  days: 30,
};

test.describe("my team", () => {
  test("a lead sees full member detail + team spend and routing posture", async ({ page }) => {
    await signIn(page, { username: "lead", role: "member", plan: "team", leadsTeams: true, leadsTeamIds: [{ id: "t1", name: "Payments" }] });
    await page.route("**/teams/t1/members**", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(TEAM_MEMBERS) }));
    await page.goto("/dashboard/my-team");

    await expect(page.getByRole("heading", { name: "My team" })).toBeVisible();
    // Summary tiles.
    await expect(page.getByText("$15.00")).toBeVisible();          // team spend this month
    await expect(page.getByText("of $50.00 cap")).toBeVisible();   // vs the team budget
    await expect(page.getByText("Own key")).toBeVisible();         // routing posture (team's own provider key)

    // Every member is listed with their cost + governance posture. (alice/bob have tokens → their name
    // cell is exactly the username; carol has no token so her cell also carries a "no agent" badge, so
    // she's asserted via that badge + her idle activity below.)
    for (const name of ["alice", "bob"]) await expect(page.getByText(name, { exact: true })).toBeVisible();
    await expect(page.getByText("alice@int.test")).toBeVisible();
    await expect(page.getByText("carol@int.test")).toBeVisible();  // carol's row rendered
    await expect(page.getByText("$7.00")).toBeVisible();           // alice's metered cost
    await expect(page.getByText("PII/DLP off")).toBeVisible();     // alice's disabled-capability chip
    await expect(page.getByText("no agent")).toBeVisible();        // carol has no agent token
    await expect(page.getByText("idle")).toBeVisible();            // carol has no activity
  });

  test("switcher lists every led team", async ({ page }) => {
    await signIn(page, { username: "lead", role: "member", plan: "team", leadsTeams: true, leadsTeamIds: [{ id: "t1", name: "Payments" }, { id: "t2", name: "Platform" }] });
    await page.route("**/teams/*/members**", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(TEAM_MEMBERS) }));
    await page.goto("/dashboard/my-team");
    const select = page.locator("select");
    await expect(select).toBeVisible();
    await expect(select.locator("option")).toHaveCount(2);
  });

  test("empty state when the user leads no team", async ({ page }) => {
    await signIn(page, { username: "dev", role: "member", plan: "team", leadsTeams: false, leadsTeamIds: [] });
    await page.goto("/dashboard/my-team");
    await expect(page.getByText(/don't lead any team/i)).toBeVisible();
  });

  test("hides Team spend + LLM routing when the LLM gateway is disabled (no routing/budget, no spend)", async ({ page }) => {
    await signIn(page, { username: "lead", role: "member", plan: "team", leadsTeams: true, leadsTeamIds: [{ id: "t1", name: "Payments" }] });
    const noGateway = {
      ...TEAM_MEMBERS,
      team: {
        id: "t1", name: "Payments", spendUsd: 0,
        budget: { enabled: false, monthlyUsdLimit: null, perUserMonthlyUsdLimit: null, onExceed: "block", inherits: true },
        routing: { enabled: false, primary: "", providers: [], hasOwnKey: false, inherits: true },
        orgRoutingEnabled: false, orgBudgetEnabled: false,
      },
    };
    await page.route("**/teams/t1/members**", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(noGateway) }));
    await page.goto("/dashboard/my-team");

    await expect(page.getByRole("heading", { name: "My team" })).toBeVisible();
    await expect(page.getByText("Members", { exact: true }).first()).toBeVisible(); // Members tile still shows
    await expect(page.getByText("LLM routing")).toHaveCount(0);            // gateway feature hidden when off
    await expect(page.getByText("Team spend (this month)")).toHaveCount(0); // no cost governance, no spend → hidden
    // ...and the per-member Cost column is gone too — cost is only meaningful when the gateway meters it.
    await expect(page.getByText("Cost (30d)")).toHaveCount(0);
    await expect(page.getByText("$7.00")).toHaveCount(0); // alice's costUsd is not surfaced with the gateway off
  });

  test("still shows Team spend when the team inherits an org that HAS the gateway on", async ({ page }) => {
    await signIn(page, { username: "lead", role: "member", plan: "team", leadsTeams: true, leadsTeamIds: [{ id: "t1", name: "Payments" }] });
    const inheritsOrgGateway = {
      ...TEAM_MEMBERS,
      team: {
        id: "t1", name: "Payments", spendUsd: 12,
        budget: { enabled: false, monthlyUsdLimit: null, perUserMonthlyUsdLimit: null, onExceed: "block", inherits: true },
        routing: { enabled: false, primary: "", providers: [], hasOwnKey: false, inherits: true },
        orgRoutingEnabled: true, orgBudgetEnabled: true, // org runs the gateway → team inherits it
      },
    };
    await page.route("**/teams/t1/members**", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(inheritsOrgGateway) }));
    await page.goto("/dashboard/my-team");
    await expect(page.getByText("Team spend (this month)")).toBeVisible();
    await expect(page.getByText("LLM routing")).toBeVisible();
    await expect(page.getByText("Inherited")).toBeVisible(); // uses the org's routing
    await expect(page.getByText("Cost (30d)")).toBeVisible(); // gateway on (inherited) → the Cost column is shown
    await expect(page.getByText("$7.00")).toBeVisible();      // alice's metered cost is surfaced
  });
});

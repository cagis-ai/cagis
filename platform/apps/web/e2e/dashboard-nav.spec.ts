import { test, expect, type Page } from "@playwright/test";

// e2e — the persona-based sidebar. The dashboard layout gates every nav group/item off /auth/me
// ({ role, plan, leadsTeams }). We mock /auth/me per persona and assert the CLIENT gating renders the
// right rail — an employee sees only "You", a team lead also sees "My team", an admin sees the domain
// groups — every first-party feature on every plan, because CAGIS has ONE edition; only the dashboards that
// read Anthropic's Claude-Enterprise-only APIs wait for the org's Claude plan — and only a super admin sees "Tenants".
// No backend: /auth/me is stubbed; the sidebar comes from the layout, which only needs that call.

type Me = { username: string; role: string; plan: string; orgName?: string; leadsTeams: boolean; leadsTeamIds?: { id: string; name: string }[]; menuConfig?: Record<string, boolean> };

async function signIn(page: Page, me: Me) {
  await page.addInitScript(() => localStorage.setItem("cagis_token", "e2e-token"));
  // Single handler for the (fake) API origin — return the persona for /auth/me, 200-empty for anything
  // else the landing page fetches. One handler avoids route-precedence surprises (a later-registered
  // catch-all would otherwise shadow a specific /auth/me mock and make every persona look like a member).
  await page.route(/127\.0\.0\.1:8091\//, (route) => {
    const url = route.request().url();
    const body = url.includes("/auth/me") ? JSON.stringify(me) : "{}";
    return route.fulfill({ status: 200, contentType: "application/json", body });
  });
}

const nav = (page: Page) => page.locator("aside");
const item = (page: Page, label: string) => nav(page).getByRole("link", { name: label, exact: true });
const group = (page: Page, label: string) => nav(page).getByText(label, { exact: true });

test.describe("persona sidebar", () => {
  test("plain employee sees only the You group", async ({ page }) => {
    await signIn(page, { username: "dev", role: "member", plan: "team", leadsTeams: false, leadsTeamIds: [] });
    await page.goto("/dashboard");
    await expect(item(page, "My agent")).toBeVisible();
    await expect(item(page, "My usage")).toBeVisible();
    // No team, no admin surfaces.
    await expect(group(page, "My team")).toHaveCount(0);
    await expect(item(page, "Team overview")).toHaveCount(0);
    await expect(item(page, "Policy")).toHaveCount(0);
    await expect(item(page, "People")).toHaveCount(0);
    await expect(item(page, "Usage & cost")).toHaveCount(0);
    // Role chip reflects the plain member.
    await expect(nav(page).getByText("Member", { exact: true })).toBeVisible();
  });

  test("team lead also gets My team, but no admin groups", async ({ page }) => {
    await signIn(page, { username: "lead", role: "member", plan: "team", leadsTeams: true, leadsTeamIds: [{ id: "t1", name: "Payments" }] });
    await page.goto("/dashboard");
    await expect(item(page, "My agent")).toBeVisible();
    await expect(group(page, "My team")).toBeVisible();
    await expect(item(page, "Team overview")).toBeVisible();
    await expect(item(page, "Policy")).toHaveCount(0);
    await expect(item(page, "People")).toHaveCount(0);
    await expect(nav(page).getByText("Team lead", { exact: true })).toBeVisible();
  });

  test("admin (team plan) sees domain groups + renames and every first-party feature", async ({ page }) => {
    await signIn(page, { username: "boss", role: "tenant_admin", plan: "team", leadsTeams: false });
    await page.goto("/dashboard");
    // Domain groups + the resolved renames.
    await expect(item(page, "Policy")).toBeVisible();
    await expect(item(page, "Agent inventory")).toBeVisible();       // renamed from "Inventory", moved to Security
    await expect(item(page, "Decision log")).toBeVisible();          // renamed from "Audit"
    await expect(item(page, "Change history")).toBeVisible();        // renamed from "Config audit"
    await expect(item(page, "People")).toBeVisible();                // renamed from "Team"
    await expect(item(page, "Teams")).toBeVisible();
    await expect(item(page, "Usage & cost")).toBeVisible();
    // Old confusing labels are gone.
    await expect(item(page, "Inventory")).toHaveCount(0);
    await expect(item(page, "Audit")).toHaveCount(0);
    // First-party features are NOT plan-gated: a fresh self-host (plan defaults to "team") must be able to
    // reach SSO/SAML (under Org governance), LLM budgets and the compliance crosswalk. None of them touches
    // an Anthropic Enterprise API, and the site promises "no features reserved for a higher tier".
    await expect(item(page, "LLM budgets")).toBeVisible();
    await expect(item(page, "Compliance")).toBeVisible();
    await expect(item(page, "Org governance")).toBeVisible();
    // Only the dashboards that read Anthropic's Claude-Enterprise-only APIs stay hidden until the org's
    // CLAUDE plan is set to Enterprise (there is nothing for them to show otherwise).
    await expect(item(page, "Adoption")).toHaveCount(0);
    await expect(item(page, "Hosted governance")).toHaveCount(0);
    await expect(item(page, "Activity")).toHaveCount(0);
    // Not a lead, not a super admin.
    await expect(group(page, "My team")).toHaveCount(0);
    await expect(item(page, "Tenants")).toHaveCount(0);
  });

  test("an org on Claude Enterprise also gets the dashboards that read Anthropic's Enterprise APIs", async ({ page }) => {
    await signIn(page, { username: "boss", role: "tenant_admin", plan: "enterprise", leadsTeams: false });
    await page.goto("/dashboard");
    await expect(item(page, "LLM budgets")).toBeVisible();
    await expect(item(page, "Compliance")).toBeVisible();
    await expect(item(page, "Adoption")).toBeVisible();
    await expect(item(page, "Hosted governance")).toBeVisible();
    await expect(item(page, "Activity")).toBeVisible();
    await expect(item(page, "Org governance")).toBeVisible();
    // The badge under the username names WHOSE plan this is — it must not read as a CAGIS tier.
    await expect(nav(page).getByText("Claude Enterprise", { exact: true })).toBeVisible();
  });

  test("super admin sees the Tenants (platform) surface", async ({ page }) => {
    await signIn(page, { username: "root", role: "super_admin", plan: "enterprise", leadsTeams: false });
    await page.goto("/dashboard");
    await expect(item(page, "Tenants")).toBeVisible();
    await expect(nav(page).getByText("Super admin", { exact: true })).toBeVisible();
  });

  test("no token → redirected to login", async ({ page }) => {
    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/login$/);
  });

  test("a menu the super admin hid for the tenant does not render for its users", async ({ page }) => {
    await signIn(page, { username: "boss", role: "tenant_admin", plan: "enterprise", leadsTeams: false, menuConfig: { routing: false, policy: false } });
    await page.goto("/dashboard");
    // Hidden per the tenant's menuConfig.
    await expect(item(page, "LLM routing")).toHaveCount(0);
    await expect(item(page, "Policy")).toHaveCount(0);
    // Siblings the super admin left on are still there.
    await expect(item(page, "Threats")).toBeVisible();
    await expect(item(page, "People")).toBeVisible();
  });

  test("menu visibility never hides items from a super admin", async ({ page }) => {
    await signIn(page, { username: "root", role: "super_admin", plan: "enterprise", leadsTeams: false, menuConfig: { routing: false, tenants: false, policy: false } });
    await page.goto("/dashboard");
    // A super admin is never gated by menuConfig — so they can't lock themselves out of the editor.
    await expect(item(page, "LLM routing")).toBeVisible();
    await expect(item(page, "Policy")).toBeVisible();
    await expect(item(page, "Tenants")).toBeVisible();
  });
});

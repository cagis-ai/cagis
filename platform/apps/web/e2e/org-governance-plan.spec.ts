import { test, expect, type Page } from "@playwright/test";

// e2e — Org governance on a Claude Team / Pro org. The page is in every admin's menu (CAGIS has one
// edition), but only its lower half reads Anthropic's Compliance API, which exists only on Claude
// Enterprise. A Team-plan admin must be able to use SSO/SAML, and must be told the truth about the rest —
// not sent to add a connector that the Connectors page hides and the API rejects on their plan.

async function signInAs(page: Page, plan: "team" | "enterprise") {
  await page.addInitScript(() => localStorage.setItem("cagis_token", "e2e-token"));
  await page.route(/127\.0\.0\.1:8091\//, (route) => {
    const url = route.request().url();
    const ok = (body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    if (url.includes("/auth/me")) return ok({ username: "admin", role: "tenant_admin", plan, leadsTeams: false, leadsTeamIds: [] });
    if (url.includes("/connectors/org-governance")) return ok({ configured: false });
    return ok({});
  });
}

test.describe("org governance on a Claude Team / Pro org", () => {
  test("SSO and SAML are usable, and the page leads with them", async ({ page }) => {
    await signInAs(page, "team");
    await page.goto("/dashboard/org-governance");
    await expect(page.locator("#sso")).toBeVisible();
    await expect(page.locator("#saml")).toBeVisible();
    await expect(page.getByText(/single sign-on/i).first()).toBeVisible();
  });

  test("the not-configured hint says the Compliance data needs Claude Enterprise, and where to set the plan", async ({ page }) => {
    await signInAs(page, "team");
    await page.goto("/dashboard/org-governance");
    const hint = page.getByText(/Compliance API/);
    await expect(hint).toBeVisible();
    await expect(hint).toContainText("Claude Enterprise");
    await expect(hint.getByRole("link", { name: /People/ })).toHaveAttribute("href", "/dashboard/team#plan");
  });
});

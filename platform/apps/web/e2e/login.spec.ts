import { test, expect } from "@playwright/test";

// TEMPLATE e2e spec — the pattern every page spec follows: navigate, assert what the user SEES, then
// drive an interaction and assert the client's reaction. The login page is fully client-rendered, so it
// exercises real React state (form binding, the SSO enable-gate, the fetch error path) without a backend.
test.describe("login page", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/login");
  });

  test("renders the sign-in form", async ({ page }) => {
    await expect(page.getByRole("heading", { name: "Sign in to your workspace" })).toBeVisible();
    await expect(page.locator("#u")).toBeVisible();                       // username
    await expect(page.locator("#p")).toHaveAttribute("type", "password"); // password is masked
    await expect(page.getByRole("button", { name: "Sign in" })).toBeEnabled();
  });

  test("SSO providers stay disabled until an org slug is entered", async ({ page }) => {
    const oidc = page.getByRole("button", { name: "OIDC" });
    const saml = page.getByRole("button", { name: "SAML" });
    await expect(oidc).toBeDisabled();
    await expect(saml).toBeDisabled();
    await page.getByLabel("Organization slug for SSO").fill("astrolabs");
    await expect(oidc).toBeEnabled();
    await expect(saml).toBeEnabled();
  });

  // Role-based landing: admins go to the Insights board, everyone else to My agent (/dashboard).
  async function stubAuth(page: any, role: string) {
    await page.route(/127\.0\.0\.1:8091\//, (route: any) => {
      const url = route.request().url();
      const ok = (b: any) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(b) });
      if (url.includes("/auth/login")) return ok({ token: "e2e-token" });
      if (url.includes("/auth/me")) return ok({ username: "u", role, plan: "enterprise", leadsTeams: false, leadsTeamIds: [] });
      return ok({});
    });
  }

  test("an admin lands on the Insights board after signing in", async ({ page }) => {
    await stubAuth(page, "tenant_admin");
    await page.locator("#u").fill("admin");
    await page.locator("#p").fill("pw");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/dashboard\/insights$/);
  });

  test("a normal user lands on My agent (/dashboard) after signing in", async ({ page }) => {
    await stubAuth(page, "member");
    await page.locator("#u").fill("dev");
    await page.locator("#p").fill("pw");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/dashboard$/);
  });

  test("surfaces an error instead of navigating when sign-in fails", async ({ page }) => {
    await page.locator("#u").fill("admin");
    await page.locator("#p").fill("definitely-wrong");
    await page.getByRole("button", { name: "Sign in" }).click();
    // Whether the API is unreachable (dev) or rejects the creds (CI with a live API), the user stays on
    // /login and sees a message — never a silent no-op or a redirect to the dashboard.
    await expect(page.getByText(/Could not reach the server|Invalid username or password/)).toBeVisible();
    await expect(page).toHaveURL(/\/login$/);
  });
});

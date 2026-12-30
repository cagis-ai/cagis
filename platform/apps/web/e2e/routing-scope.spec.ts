import { test, expect, type Page } from "@playwright/test";

// e2e — the LLM routing page's Org / Team / Developer scope selector (the org→team→user hierarchy). We
// stub the admin session + the routing/teams/users reads, then drive the selector and assert it loads
// the scoped policy and shows the inherit badge for a developer who hasn't overridden.

const ORG_ROUTING = { enabled: true, primary: "anthropic", fallback: [], providers: { anthropic: { type: "anthropic", baseUrl: "https://api.anthropic.com", hasKey: true } }, aliases: {} };
const USER_ROUTING_INHERITED = { enabled: false, primary: "", fallback: [], providers: {}, aliases: {}, inherits: true };

async function signInAdmin(page: Page) {
  await page.addInitScript(() => localStorage.setItem("cagis_token", "e2e-token"));
  await page.route("**/auth/me", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ username: "boss", role: "tenant_admin", plan: "team", leadsTeams: false }) }));
  await page.route("**/org/routing", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(ORG_ROUTING) }));
  await page.route("**/teams", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([{ id: "t1", name: "Payments" }]) }));
  await page.route("**/users", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([{ id: "u1", username: "alice", email: "alice@int.test", role: "member", teamId: null }]) }));
}

test.describe("routing scope selector", () => {
  test("offers org / team / developer scopes and loads the org policy first", async ({ page }) => {
    await signInAdmin(page);
    await page.goto("/dashboard/routing");
    await expect(page.getByRole("heading", { name: "LLM routing" })).toBeVisible();
    const scope = page.locator("select").first();
    await expect(scope.locator("option", { hasText: "Whole org" })).toHaveCount(1);
    await expect(scope.locator("option", { hasText: "A team" })).toHaveCount(1);
    await expect(scope.locator("option", { hasText: "A developer" })).toHaveCount(1);
  });

  test("selecting a developer loads their scoped policy and shows the inherit badge", async ({ page }) => {
    await signInAdmin(page);
    await page.route("**/users/u1/routing", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(USER_ROUTING_INHERITED) }));
    await page.goto("/dashboard/routing");
    const scope = page.locator("select").first();
    // Switch scope only once the page has finished its first reads, as a person would:
    // - the org policy has rendered once its "Turn off" toggle shows (the page keeps no guard against a stale
    //   response, so an org reply landing after the switch would overwrite the developer's policy);
    // - "A developer" stays disabled until the member list loads. selectOption does NOT wait for that here: it
    //   checks an <option>'s enabled state through the enclosing <label>, which resolves to the (enabled)
    //   <select>. Under full-suite load it picked the still-disabled option, the page scoped to user "" and
    //   fetched /users//routing, so /users/u1/routing never came. toBeEnabled() goes through the same label,
    //   so wait on the attribute itself.
    await expect(page.getByRole("button", { name: "Turn off" })).toBeVisible();
    await expect(scope.locator("option", { hasText: "A developer" })).not.toHaveAttribute("disabled");
    // The page re-fetches at the user scope and surfaces the inherit state.
    const userScope = page.waitForResponse("**/users/u1/routing");
    await scope.selectOption({ label: "A developer" });
    expect((await userScope).ok()).toBe(true);
    await expect(page.getByText(/inheriting/i)).toBeVisible();
  });
});

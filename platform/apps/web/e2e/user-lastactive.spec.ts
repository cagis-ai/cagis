import { test, expect, type Page } from "@playwright/test";

// e2e — the People page shows each user's "Last active" (last interaction with an LLM/agent), so an admin
// can see who is active vs idle. We stub /users with a recent, a stale, and a never-active user.

async function signIn(page: Page) {
  await page.addInitScript(() => localStorage.setItem("cagis_token", "e2e-token"));
  const me = { username: "admin", role: "tenant_admin", plan: "enterprise", leadsTeams: false, leadsTeamIds: [] };
  const users = [
    { id: "u1", username: "alice", email: "alice@x.com", role: "member", hasToken: true, capabilities: {}, lastSeenAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString() },
    { id: "u2", username: "bob", role: "member", hasToken: false, capabilities: {}, lastSeenAt: new Date(Date.now() - 40 * 86400 * 1000).toISOString() },
    { id: "u3", username: "carol", role: "member", hasToken: false, capabilities: {}, lastSeenAt: null },
  ];
  await page.route(/127\.0\.0\.1:8091\//, (route) => {
    const url = route.request().url();
    const ok = (b: any) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(b) });
    if (url.includes("/auth/me")) return ok(me);
    if (url.includes("/org/capabilities")) return ok({ capabilities: {}, plan: "enterprise" });
    if (url.includes("/users")) return ok(users);
    return ok({});
  });
}

test("People page shows last-active per user (recent / stale / never)", async ({ page }) => {
  await signIn(page);
  await page.goto("/dashboard/team");
  await expect(page.getByRole("columnheader", { name: "Last active" })).toBeVisible();

  const row = (name: string) => page.getByRole("row").filter({ hasText: name });
  await expect(row("alice")).toContainText(/ago/);   // ~2h ago
  await expect(row("bob")).toContainText(/ago/);      // ~1mo ago
  await expect(row("carol")).toContainText("never");  // no activity → idle
});

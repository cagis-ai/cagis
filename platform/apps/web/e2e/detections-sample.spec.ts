import { test, expect, type Page } from "@playwright/test";

// e2e — #3 Detections masked samples. The page lists detections and, on row-click, opens a detail dialog
// showing the REDACTED sample (proof the detector caught a real value; the raw value is never stored). We
// stub /detections with one row that has a masked sample and one metadata-only row (sample null), then
// assert the row-click detail renders the right content for each.

type Me = { username: string; role: string; plan: string; leadsTeams: boolean; leadsTeamIds?: unknown[] };

const DETECTIONS = {
  total: 2,
  page: 1,
  pageSize: 25,
  facets: { employees: ["alice", "bob"], detectors: ["aws_key", "email"], sources: ["otel:request", "prompt"], actions: ["logged"] },
  rows: [
    {
      id: "d1", ts: "2026-09-09T10:00:00Z", userEmail: "alice", source: "otel:request",
      detector: "aws_key", category: "secret", count: 1, action: "logged",
      sample: 'deploy with CGS_ab12cd34ef and email alic***om',
    },
    {
      id: "d2", ts: "2026-09-09T09:00:00Z", userEmail: "bob", source: "prompt",
      detector: "email", category: "pii", count: 2, action: "logged",
      sample: null,
    },
  ],
};

async function signIn(page: Page, me: Me) {
  await page.addInitScript(() => localStorage.setItem("cagis_token", "e2e-token"));
  await page.route("**/auth/me", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(me) }));
  // Match the API call (always has a ?query) — NOT the page navigation /dashboard/dlp/detections (no query).
  await page.route(/\/detections\?/, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(DETECTIONS) }));
}

const ADMIN: Me = { username: "admin", role: "tenant_admin", plan: "enterprise", leadsTeams: false, leadsTeamIds: [] };

test.describe("detections masked sample", () => {
  test("row with a sample opens a detail dialog showing the redacted snippet", async ({ page }) => {
    await signIn(page, ADMIN);
    await page.goto("/dashboard/dlp/detections");

    await expect(page.getByRole("heading", { name: "Detections" })).toBeVisible();
    // The masked snippet is previewed in the row, and the raw value is never present anywhere on the page.
    await expect(page.getByText("CGS_ab12cd34ef", { exact: false }).first()).toBeVisible();

    // Open the detail for the secret detection.
    await page.getByRole("button", { name: /masked sample for aws_key/i }).click();
    await expect(page.getByRole("heading", { name: "Detection detail" })).toBeVisible();
    await expect(page.getByText("Masked sample", { exact: true })).toBeVisible();
    await expect(page.locator("pre", { hasText: "CGS_ab12cd34ef" })).toBeVisible();
    await expect(page.getByText(/Redacted before storage/i)).toBeVisible();
    // Close the dialog.
    await page.getByRole("button", { name: "Close" }).click();
    await expect(page.getByRole("heading", { name: "Detection detail" })).toHaveCount(0);
  });

  test("metadata-only row explains why there is no sample", async ({ page }) => {
    await signIn(page, ADMIN);
    await page.goto("/dashboard/dlp/detections");

    // The email row was reported as metadata only → the cell shows that and the detail explains it.
    await page.getByRole("button", { name: /masked sample for email/i }).click();
    await expect(page.getByRole("heading", { name: "Detection detail" })).toBeVisible();
    await expect(page.getByText(/reported as/i)).toBeVisible();
    await expect(page.getByText(/never left the endpoint/i)).toBeVisible();
  });
});

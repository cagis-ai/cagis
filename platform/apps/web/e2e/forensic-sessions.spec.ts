import { test, expect, type Page } from "@playwright/test";

// e2e — Forensic Review "Sessions" view. Every retained body carries the Claude Code sessionId, so an admin
// can group a whole conversation and read it as a thread. We assert: the Sessions toggle lists conversations
// (turn counts + employee) from /audit-bodies/sessions; clicking one opens the ordered thread from
// /audit-bodies/session/:id; and clicking a turn decrypts that body via /audit-bodies/:id.

const SESSIONS = {
  rows: [
    { sessionId: "sessB", turns: 2, firstTs: "2026-09-15T10:00:00Z", lastTs: "2026-09-15T10:02:00Z", employee: "bob@int.test" },
    { sessionId: "sessA", turns: 3, firstTs: "2026-09-15T09:00:00Z", lastTs: "2026-09-15T09:05:00Z", employee: "alice@int.test" },
  ],
  total: 2, page: 1, pageSize: 25,
};
const THREAD_A = {
  sessionId: "sessA",
  turns: [
    { id: "t1", ts: "2026-09-15T09:00:00Z", userEmail: "alice@int.test", surface: "transcript:request", detections: [] },
    { id: "t2", ts: "2026-09-15T09:01:00Z", userEmail: "alice@int.test", surface: "transcript:response", detections: [] },
    { id: "t3", ts: "2026-09-15T09:05:00Z", userEmail: "alice@int.test", surface: "transcript:request", detections: [] },
  ],
};
const BODY_T1 = { id: "t1", ts: "2026-09-15T09:00:00Z", userEmail: "alice@int.test", surface: "transcript:request", form: "redacted", sessionId: "sessA", body: "deploy the payments service" };
const EMPTY_BODIES = { rows: [], total: 0, page: 1, pageSize: 25, facets: { employees: [], surfaces: [] } };

async function mount(page: Page) {
  await page.addInitScript(() => localStorage.setItem("cagis_token", "e2e-token"));
  const me = { username: "admin", role: "tenant_admin", plan: "enterprise", leadsTeams: false, leadsTeamIds: [] };
  await page.route(/127\.0\.0\.1:8091\//, (r) => {
    const url = r.request().url();
    const ok = (b: any) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(b) });
    if (url.includes("/auth/me")) return ok(me);
    if (url.includes("/org/capabilities")) return ok({ capabilities: {}, plan: "enterprise" });
    if (url.includes("/forensics/policy")) return ok({ mode: "all", form: "redacted", retentionDays: 30 });
    if (url.includes("/audit-bodies/sessions")) return ok(SESSIONS);
    if (url.includes("/audit-bodies/session/")) return ok(THREAD_A);
    if (/\/audit-bodies\/t1(\?|$)/.test(url)) return ok(BODY_T1);
    if (url.includes("/audit-bodies")) return ok(EMPTY_BODIES);
    return ok({});
  });
}

test.describe("forensic review — sessions", () => {
  test("groups conversations by session, opens the thread, and decrypts a turn", async ({ page }) => {
    await mount(page);
    await page.goto("/dashboard/dlp/bodies");
    await expect(page.getByRole("heading", { name: "Forensic review" })).toBeVisible();

    // Switch to the grouped Sessions view.
    await page.getByRole("button", { name: "Sessions" }).click();
    await expect(page.getByText("2 conversations")).toBeVisible();
    // Both sessions listed with their turn counts.
    await expect(page.getByText("3 turns")).toBeVisible();
    await expect(page.getByText("2 turns")).toBeVisible();
    await expect(page.getByRole("cell", { name: "alice@int.test" })).toBeVisible();

    // Open sessA's conversation → the ordered thread dialog.
    await page.getByText("3 turns").click();
    await expect(page.getByRole("heading", { name: "Conversation" })).toBeVisible();
    await expect(page.getByText("session sessA")).toBeVisible();
    // The thread renders user/assistant turns.
    await expect(page.getByText("assistant")).toBeVisible();
    expect(await page.getByText("user", { exact: true }).count()).toBeGreaterThan(0);

    // Click the first turn → decrypt that body.
    await page.getByRole("button", { name: /user/ }).first().click();
    await expect(page.getByRole("heading", { name: "Retained body" })).toBeVisible();
    await expect(page.getByText("deploy the payments service")).toBeVisible();
  });

  test("empty state when no conversations are captured", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("cagis_token", "e2e-token"));
    await page.route(/127\.0\.0\.1:8091\//, (r) => {
      const url = r.request().url();
      const ok = (b: any) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(b) });
      if (url.includes("/auth/me")) return ok({ username: "admin", role: "tenant_admin", plan: "enterprise", leadsTeams: false, leadsTeamIds: [] });
      if (url.includes("/forensics/policy")) return ok({ mode: "all", form: "redacted", retentionDays: 30 });
      if (url.includes("/audit-bodies/sessions")) return ok({ rows: [], total: 0, page: 1, pageSize: 25 });
      if (url.includes("/audit-bodies")) return ok(EMPTY_BODIES);
      return ok({});
    });
    await page.goto("/dashboard/dlp/bodies");
    await page.getByRole("button", { name: "Sessions" }).click();
    await expect(page.getByText(/No conversations captured yet/)).toBeVisible();
  });
});

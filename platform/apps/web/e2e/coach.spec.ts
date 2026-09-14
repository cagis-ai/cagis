import { test, expect, type Page } from "@playwright/test";

// e2e — the personal "Coach" surface (/dashboard/coach). It reads GET /recommendations (self-scoped)
// and renders the interaction-advisor nudges, with a privacy line making clear it's metadata-only.

const RECS = {
  window: { days: 30 },
  generatedAt: "2026-09-14T00:00:00Z",
  recommendations: [
    { id: "team_skill:skill:pptx", kind: "team_skill", priority: 82, title: "Try “pptx”", detail: "2 of your teammates use this skill — you haven't yet.", asset: { kind: "skill", name: "pptx" }, evidence: { adopters: 2, runs: 5, scope: "team" } },
    { id: "repeated_denial:bash", kind: "repeated_denial", priority: 70, title: "Repeatedly blocked on Bash", detail: "Your agent was blocked 4 times on Bash in the last 30 days.", asset: { kind: "tool", name: "Bash" }, evidence: { denials: 4, sessions: 2 } },
    { id: "repeated_failure:webfetch", kind: "repeated_failure", priority: 68, title: "Repeated errors on WebFetch", detail: "Your WebFetch calls errored 5 times in the last 30 days.", asset: { kind: "tool", name: "WebFetch" }, evidence: { failures: 5, sessions: 3 } },
    { id: "costly_vs_peers", kind: "costly_vs_peers", priority: 55, title: "You're spending well above your team's typical", detail: "Your agent spend is about 3.2× your team's median.", asset: { kind: "cost", name: "agent spend" }, evidence: { multiple: 3.2, peers: 4 } },
    { id: "unused_install:skill:code-reviewer", kind: "unused_install", priority: 40, title: "You installed “code-reviewer” but haven't used it", detail: "Installed on 1 of your machines with no runs in the last 30 days.", asset: { kind: "skill", name: "code-reviewer" }, evidence: { devices: 1 } },
  ],
};

const DRAFT = {
  detected: true,
  task: { label: "weekly sales report", count: 4, sample: "Generate the weekly sales report from postgres" },
  draft: { slug: "my-weekly-sales-report", name: "my-weekly-sales-report", description: "Use this when you want to generate the weekly sales report", body: "---\nname: my-weekly-sales-report\ndescription: Use this when you want to generate the weekly sales report\n---\n\n# Weekly Sales Report\n\nYou've made this request about 4 times.\n" },
};

async function signIn(page: Page, recs: any, draft: any = DRAFT) {
  await page.addInitScript(() => localStorage.setItem("cagis_token", "e2e-token"));
  const me = { username: "dev", role: "member", plan: "enterprise", leadsTeams: false, leadsTeamIds: [], menuConfig: {} };
  await page.route("**/auth/me", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(me) }));
  await page.route("**/recommendations**", (r) => {
    const url = r.request().url();
    const body = url.includes("/skill-draft") ? draft : recs;
    return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
}

test.describe("coach", () => {
  test("shows the member's personalized suggestions with a privacy note", async ({ page }) => {
    await signIn(page, RECS);
    await page.goto("/dashboard/coach");

    await expect(page.getByRole("heading", { name: "Coach" })).toBeVisible();
    // Privacy framing is required on this surface.
    await expect(page.getByText(/never your prompts/i)).toBeVisible();
    // Both nudges render with their evidence.
    await expect(page.getByText("Try “pptx”")).toBeVisible();
    await expect(page.getByText(/2 teammates · 5 runs/)).toBeVisible();
    await expect(page.getByText(/You installed “code-reviewer”/)).toBeVisible();
    // Efficiency signals (phase 2): a friction nudge and an AI-FinOps nudge.
    await expect(page.getByText("Repeatedly blocked on Bash")).toBeVisible();
    await expect(page.getByText(/4 blocks · 2 sessions/)).toBeVisible();
    await expect(page.getByText("Repeated errors on WebFetch")).toBeVisible();
    await expect(page.getByText(/5 errors · 3 sessions/)).toBeVisible();
    await expect(page.getByText(/spending well above your team/)).toBeVisible();
    await expect(page.getByText(/3\.2× team median · 4 peers/)).toBeVisible();
  });

  test("shows an all-clear empty state when there is nothing to suggest", async ({ page }) => {
    await signIn(page, { window: { days: 30 }, generatedAt: "2026-09-14T00:00:00Z", recommendations: [] });
    await page.goto("/dashboard/coach");
    await expect(page.getByText("Nothing to suggest right now")).toBeVisible();
  });

  test("recurring-task → skill: drafts a SKILL.md on demand, with explicit consent copy", async ({ page }) => {
    await signIn(page, RECS);
    await page.goto("/dashboard/coach");
    // The action carries its own explicit, self-only framing.
    await expect(page.getByText("Turn a task you repeat into a skill")).toBeVisible();
    await expect(page.getByText(/your own recent prompts/)).toBeVisible();

    await page.getByRole("button", { name: /Find a repeatable task/ }).click();
    // Dialog shows the drafted skill.
    await expect(page.getByRole("heading", { name: "Draft skill ready" })).toBeVisible();
    await expect(page.getByText("my-weekly-sales-report/SKILL.md", { exact: true })).toBeVisible();
    await expect(page.getByText(/save this to/)).toBeVisible();
  });

  test("recurring-task: friendly message when nothing repeats", async ({ page }) => {
    await signIn(page, RECS, { detected: false, reason: "no-recurring" });
    await page.goto("/dashboard/coach");
    await page.getByRole("button", { name: /Find a repeatable task/ }).click();
    await expect(page.getByRole("heading", { name: "No repeatable task found yet" })).toBeVisible();
  });
});

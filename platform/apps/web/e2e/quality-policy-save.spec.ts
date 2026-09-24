import { test, expect, type Page } from "@playwright/test";

// e2e — the Quality judge config card on /dashboard/quality. Covers: the provider preset (direct vs
// jev-ai.pro reseller vs custom) that fills the correct endpoint URL, the reseller no-DPA warning, that a
// custom endpoint PERSISTS on blur (the original onBlur-guard regression), and the self-heal that repairs a
// legacy {enabled:true, endpoint:""} org on load (persisting the derived preset so Run judge works).

const DIRECT = "https://api.typesafe.ai/v1/systemone";
const RESELLER = "https://jev-ai.pro/api/v1/systemone";

const ME = { username: "admin", role: "tenant_admin", plan: "enterprise", leadsTeams: false, leadsTeamIds: [] };
const BASE_POLICY = { enabled: false, endpoint: "", sampleRate: 1, retentionDays: 0, hasKey: true };
const GH = { enabled: false, baseUrl: "https://api.github.com", repos: [], lookbackDays: 30, hasToken: false };
const OVERVIEW = {
  window: { days: 30, since: "" },
  sessionHealth: { sessions: 0, cleanSessions: 0, cleanRate: null, score: null, avgDenialsPerSession: 0, avgErrorsPerSession: 0 },
  assetReliability: [],
  agentAcceptance: { available: false },
};

async function mount(page: Page, opts: { policy?: any; onPolicyPut?: (sent: any) => void; sessionScores?: any[]; sessionHistory?: any[]; sessionHistoryFail?: boolean; prScores?: any[]; gh?: any; leaderboard?: any[] } = {}) {
  const policy = { ...BASE_POLICY, ...(opts.policy || {}) };
  const gh = { ...GH, ...(opts.gh || {}) };
  await page.addInitScript(() => localStorage.setItem("cagis_token", "e2e-token"));
  await page.route(/127\.0\.0\.1:8091\//, (r) => {
    const url = r.request().url();
    const method = r.request().method();
    const ok = (b: any, status = 200) => r.fulfill({ status, contentType: "application/json", body: JSON.stringify(b) });
    if (url.includes("/auth/me")) return ok(ME);
    if (url.includes("/org/capabilities")) return ok({ capabilities: {}, plan: "enterprise" });
    if (url.includes("/quality/policy")) {
      if (method === "PUT") {
        const sent = JSON.parse(r.request().postData() || "{}");
        opts.onPolicyPut?.(sent);
        return ok({ ...policy, ...sent, endpoint: sent.endpoint ?? policy.endpoint });
      }
      return ok(policy);
    }
    if (url.includes("/quality/github")) return ok(gh);
    if (url.includes("/quality/overview")) return ok(OVERVIEW);
    if (url.includes("/quality/coach")) return ok({ subject: "admin", sessions: 0, score: null, avgDenials: 0, avgErrors: 0, aiQuality: null, nudges: [] });
    if (url.includes("/quality/leaderboard")) return ok({ window: OVERVIEW.window, groupBy: "user", rows: opts.leaderboard || [] });
    if (url.includes("/quality/scores")) {
      if (url.includes("subjectType=session")) {
        if (url.includes("subjectId=")) return opts.sessionHistoryFail ? ok({ error: "boom" }, 500) : ok(opts.sessionHistory || []);
        return ok(opts.sessionScores || []);
      }
      if (url.includes("subjectType=pr")) return ok(opts.prScores || []);
      return ok([]);
    }
    return ok({});
  });
}

test.describe("Quality judge provider + endpoint", () => {
  test("provider dropdown fills the reseller URL and shows the no-DPA warning", async ({ page }) => {
    await mount(page);
    await page.goto("/dashboard/quality");
    const provider = page.getByLabel("Jev provider");
    await expect(provider).toBeVisible();
    await expect(page.getByText(DIRECT)).toBeVisible();               // default resolves to direct
    await expect(page.getByText(/Reseller — no DPA/i)).toHaveCount(0);

    const put = page.waitForRequest((req) => req.url().includes("/quality/policy") && req.method() === "PUT");
    await provider.selectOption("reseller");
    expect(JSON.parse((await put).postData() || "{}").endpoint).toBe(RESELLER);
    await expect(page.getByText(/Reseller — no DPA/i)).toBeVisible();
  });

  test("custom provider reveals an editable endpoint that PERSISTS on blur (regression)", async ({ page }) => {
    let saved: any = null;
    await mount(page, { onPolicyPut: (sent) => { if ("endpoint" in sent) saved = sent; } });
    await page.goto("/dashboard/quality");
    await page.getByLabel("Jev provider").selectOption("custom");
    const endpoint = page.getByPlaceholder("https://your-typesafe-host/v1/systemone");
    await expect(endpoint).toBeVisible();

    const put = page.waitForRequest((req) => req.url().includes("/quality/policy") && req.method() === "PUT");
    await endpoint.fill("https://ghe.example.com/v1/systemone");
    await endpoint.blur();
    expect(JSON.parse((await put).postData() || "{}").endpoint).toBe("https://ghe.example.com/v1/systemone");
    expect(saved?.endpoint).toBe("https://ghe.example.com/v1/systemone");
  });

  test("Session quality table: worst-first, filter by developer, and click-to-expand details", async ({ page }) => {
    await mount(page, { sessionScores: [
      { subjectId: "sess-abc", value: 40, confidence: 0.8, evaluator: "jev:systemone", evidence: { turns: 12, employee: "dev@x.test" }, ts: "" },
      { subjectId: "sess-xyz", value: 90, confidence: 0.9, evaluator: "jev:systemone", evidence: { turns: 4, employee: "dev2@x.test" }, ts: "" },
    ] });
    await page.goto("/dashboard/quality");
    await expect(page.getByRole("heading", { name: /Session quality/i })).toBeVisible();
    // Worst-first: the 40 (sess-abc) sits above the 90 (sess-xyz).
    const dataRows = page.locator("tr", { hasText: /sess-/ });
    await expect(dataRows.first()).toContainText("sess-abc");

    // Filter by developer → only that developer's session remains.
    await page.getByLabel("Filter by developer").selectOption("dev2@x.test");
    await expect(page.getByText("sess-xyz")).toBeVisible();
    await expect(page.getByText("sess-abc")).toHaveCount(0);

    // Clear the filter, click a row → its detail (evaluator) expands. Rows are keyboard-accessible.
    await page.getByLabel("Filter by developer").selectOption("");
    const row = page.locator("tr", { hasText: "sess-abc" }).first();
    await expect(row).toHaveAttribute("role", "button");
    await row.click();
    await expect(page.getByText("evaluator")).toBeVisible();
    await expect(page.getByText("jev:systemone").first()).toBeVisible();
  });

  test("expanding a session shows its score trend across re-judges", async ({ page }) => {
    await mount(page, {
      sessionScores: [{ subjectId: "sess-abc", value: 85, confidence: 0.9, evaluator: "jev:systemone", evidence: { turns: 6, employee: "dev@x.test" }, ts: "2026-09-24T00:00:00Z" }],
      sessionHistory: [
        { subjectId: "sess-abc", value: 85, evaluator: "jev:systemone", evidence: {}, ts: "2026-09-24T00:00:00Z" },
        { subjectId: "sess-abc", value: 60, evaluator: "jev:systemone", evidence: {}, ts: "2026-09-20T00:00:00Z" },
      ],
    });
    await page.goto("/dashboard/quality");
    await page.locator("tr", { hasText: "sess-abc" }).first().click();
    await expect(page.getByText(/Score trend across re-judges/i)).toBeVisible();
  });

  test("a failed history fetch shows a retry message, not a permanent spinner", async ({ page }) => {
    await mount(page, {
      sessionScores: [{ subjectId: "sess-abc", value: 85, confidence: 0.9, evaluator: "jev:systemone", evidence: { turns: 6, employee: "dev@x.test" }, ts: "" }],
      sessionHistoryFail: true,
    });
    await page.goto("/dashboard/quality");
    await page.locator("tr", { hasText: "sess-abc" }).first().click();
    await expect(page.getByText(/Couldn't load history/i)).toBeVisible();
    await expect(page.getByText(/Loading history/i)).toHaveCount(0);
  });

  test("clicking a leaderboard developer filters the session table to their sessions", async ({ page }) => {
    await mount(page, {
      leaderboard: [
        { key: "u1", label: "alice", email: "alice@x.test", kind: "user", team: null, sessions: 5, cleanSessions: 3, score: 60, avgDenials: 0.2, avgErrors: 0.4 },
      ],
      sessionScores: [
        { subjectId: "sess-alice", value: 60, confidence: 0.8, evaluator: "jev:systemone", evidence: { turns: 8, employee: "alice@x.test" }, ts: "" },
        { subjectId: "sess-bob", value: 90, confidence: 0.9, evaluator: "jev:systemone", evidence: { turns: 3, employee: "bob@x.test" }, ts: "" },
      ],
    });
    await page.goto("/dashboard/quality");
    // The leaderboard row for alice is a drill-down; clicking it filters the session table to alice.
    await page.getByRole("button", { name: /alice — view sessions/i }).click();
    await expect(page.getByText("sess-alice")).toBeVisible();
    await expect(page.getByText("sess-bob")).toHaveCount(0);
  });

  test("PR detail links to the correct host — GitHub Enterprise, not public github.com", async ({ page }) => {
    await mount(page, {
      gh: { baseUrl: "https://ghe.acme.com/api/v3" },
      prScores: [{ subjectId: "acme/payments#812", value: 90, evaluator: "github:rules", evidence: { repo: "acme/payments", merged: true, humanReviews: 1 }, ts: "" }],
    });
    await page.goto("/dashboard/quality");
    await page.locator("tr", { hasText: "acme/payments#812" }).first().click();
    const link = page.getByRole("link", { name: /View PR on GitHub/i });
    await expect(link).toHaveAttribute("href", "https://ghe.acme.com/acme/payments/pull/812");
  });

  test("self-heals a legacy enabled-but-no-endpoint org on load (persists the direct preset)", async ({ page }) => {
    // The exact broken state from the endpoint-not-saved bug: enabled with an empty endpoint.
    const put = page.waitForRequest((req) => req.url().includes("/quality/policy") && req.method() === "PUT");
    await mount(page, { policy: { enabled: true, endpoint: "" } });
    await page.goto("/dashboard/quality");
    expect(JSON.parse((await put).postData() || "{}").endpoint).toBe(DIRECT); // auto-saved on load
  });
});

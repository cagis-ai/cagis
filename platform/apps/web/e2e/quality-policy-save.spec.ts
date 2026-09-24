import { test, expect, type Page } from "@playwright/test";

// e2e — the Quality judge config card on /dashboard/quality. Covers the provider preset (direct vs
// jev-ai.pro reseller vs custom) that fills the correct endpoint URL so it can't be mistyped, the
// reseller no-DPA warning, and — the original regression — that a custom endpoint actually PERSISTS on
// blur (a prior bug guarded the onBlur save with an always-false comparison, so the endpoint never saved
// and the judge returned "not-configured").

const DIRECT = "https://api.typesafe.ai/v1/systemone";
const RESELLER = "https://jev-ai.pro/api/v1/systemone";

const ME = { username: "admin", role: "tenant_admin", plan: "enterprise", leadsTeams: false, leadsTeamIds: [] };
const POLICY = { enabled: true, endpoint: "", sampleRate: 1, retentionDays: 0, hasKey: true };
const GH = { enabled: false, baseUrl: "https://api.github.com", repos: [], lookbackDays: 30, hasToken: false };
const OVERVIEW = {
  window: { days: 30, since: "" },
  sessionHealth: { sessions: 0, cleanSessions: 0, cleanRate: null, score: null, avgDenialsPerSession: 0, avgErrorsPerSession: 0 },
  assetReliability: [],
  agentAcceptance: { available: false },
};

async function mount(page: Page, onPolicyPut?: (sent: any) => void) {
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
        onPolicyPut?.(sent);
        return ok({ ...POLICY, ...sent, endpoint: sent.endpoint ?? POLICY.endpoint });
      }
      return ok(POLICY);
    }
    if (url.includes("/quality/github")) return ok(GH);
    if (url.includes("/quality/overview")) return ok(OVERVIEW);
    if (url.includes("/quality/coach")) return ok({ subject: "admin", sessions: 0, score: null, avgDenials: 0, avgErrors: 0, aiQuality: null, nudges: [] });
    if (url.includes("/quality/leaderboard")) return ok({ window: OVERVIEW.window, groupBy: "user", rows: [] });
    if (url.includes("/quality/scores")) return ok([]);
    return ok({});
  });
}

test.describe("Quality judge provider + endpoint persistence", () => {
  test("provider dropdown fills the reseller URL and shows the no-DPA warning", async ({ page }) => {
    const puts: any[] = [];
    await mount(page, (sent) => puts.push(sent));
    await page.goto("/dashboard/quality");

    const provider = page.getByLabel("Jev provider");
    await expect(provider).toBeVisible();
    // Default (empty endpoint) resolves to direct — the endpoint chip shows the direct URL, no warning.
    await expect(page.getByText(DIRECT)).toBeVisible();
    await expect(page.getByText(/Reseller — no DPA/i)).toHaveCount(0);

    // Selecting the reseller PUTs the reseller URL and reveals the warning.
    const put = page.waitForRequest((req) => req.url().includes("/quality/policy") && req.method() === "PUT");
    await provider.selectOption("reseller");
    expect(JSON.parse((await put).postData() || "{}").endpoint).toBe(RESELLER);
    await expect(page.getByText(/Reseller — no DPA/i)).toBeVisible();
  });

  test("custom provider reveals an editable endpoint that PERSISTS on blur (regression)", async ({ page }) => {
    let saved: any = null;
    await mount(page, (sent) => { if ("endpoint" in sent) saved = sent; });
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
});

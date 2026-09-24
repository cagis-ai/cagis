import { test, expect, type Page } from "@playwright/test";

// e2e regression — the Quality judge config card on /dashboard/quality. The endpoint (and sample-rate)
// fields must PERSIST on blur. A prior bug guarded the onBlur save with `e.target.value !== policy.endpoint`
// while onChange had already updated policy.endpoint, so the guard was always false and the endpoint was
// NEVER saved — leaving the server with an empty endpoint and the judge returning "not-configured" despite
// the panel showing the value. This test types the endpoint, blurs, and asserts the PUT actually fires with it.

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
        return ok({ ...POLICY, ...sent, endpoint: sent.endpoint ?? POLICY.endpoint }); // echo the saved patch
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

test.describe("Quality judge config persistence", () => {
  test("typing the TypeSafe endpoint and blurring PUTs it (regression: endpoint was never saved)", async ({ page }) => {
    let saved: any = null;
    await mount(page, (sent) => { if ("endpoint" in sent) saved = sent; });
    await page.goto("/dashboard/quality");

    const endpoint = page.getByPlaceholder("https://api.typesafe.ai/v1/systemone");
    await expect(endpoint).toBeVisible();

    // A PUT carrying the endpoint MUST fire when the field blurs.
    const putReq = page.waitForRequest((req) => req.url().includes("/quality/policy") && req.method() === "PUT");
    await endpoint.fill("https://api.typesafe.ai/v1/systemone");
    await endpoint.blur();

    const body = JSON.parse((await putReq).postData() || "{}");
    expect(body.endpoint).toBe("https://api.typesafe.ai/v1/systemone");
    expect(saved?.endpoint).toBe("https://api.typesafe.ai/v1/systemone");
  });
});

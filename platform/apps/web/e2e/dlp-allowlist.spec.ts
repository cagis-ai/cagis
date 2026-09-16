import { test, expect, type Page } from "@playwright/test";

// e2e — DLP email allowlist admin card on /dashboard/dlp. The org admin sees the current internal
// domains / addresses, edits them, and saves; the page PUTs {domains,addresses} (parsed from the
// free-text areas) and reflects the normalized result. Stops the "my own email was flagged" noise.

const ME = { username: "admin", role: "tenant_admin", plan: "enterprise", leadsTeams: false, leadsTeamIds: [] };
const POLICY = {
  actions: ["allow", "log", "mask", "redact", "tokenize", "block"],
  detectors: [{ id: "email", name: "Email", category: "pii", action: "default" }],
};

// Route the whole API origin (like the other dashboard specs) so no request escapes to the dead dev API
// and hangs the layout at "Loading…". `putHandler` lets a test override the PUT /dlp/allowlist response.
async function mount(
  page: Page,
  allowlist: { domains: string[]; addresses: string[] },
  putHandler?: (postData: any, ok: (b: any, status?: number) => unknown) => unknown,
) {
  await page.addInitScript(() => localStorage.setItem("cagis_token", "e2e-token"));
  await page.route(/127\.0\.0\.1:8091\//, (r) => {
    const url = r.request().url();
    const ok = (b: any, status = 200) => r.fulfill({ status, contentType: "application/json", body: JSON.stringify(b) });
    if (url.includes("/auth/me")) return ok(ME);
    if (url.includes("/org/capabilities")) return ok({ capabilities: {}, plan: "enterprise" });
    if (url.includes("/dlp/policy")) return ok(POLICY);
    if (url.includes("/dlp/allowlist")) {
      if (r.request().method() === "PUT") {
        const sent = JSON.parse(r.request().postData() || "{}");
        if (putHandler) return putHandler(sent, ok);
        return ok({ ok: true, allowlist: sent }); // echo the sent (parsed) body as the normalized result
      }
      return ok(allowlist);
    }
    return ok({});
  });
}

test.describe("DLP email allowlist", () => {
  test("loads the current allowlist and saves edited domains + addresses", async ({ page }) => {
    await mount(page, { domains: ["astrolabs.com"], addresses: ["ceo@partner.com"] });
    await page.goto("/dashboard/dlp");

    await expect(page.getByRole("heading", { name: "Email allowlist" })).toBeVisible();
    const domains = page.getByLabel("Internal domains");
    const addrs = page.getByLabel("Specific addresses");
    await expect(domains).toHaveValue("astrolabs.com");
    await expect(addrs).toHaveValue("ceo@partner.com");

    // Capture the PUT to assert the free-text areas are parsed into arrays.
    const putReq = page.waitForRequest((req) => req.url().includes("/dlp/allowlist") && req.method() === "PUT");
    await domains.fill("astrolabs.com\neng.acme.io , foo.com");
    await addrs.fill("");
    await page.getByRole("button", { name: /Save allowlist/i }).click();

    const body = JSON.parse((await putReq).postData() || "{}");
    expect(body.domains).toEqual(["astrolabs.com", "eng.acme.io", "foo.com"]); // split on newline/comma/space
    expect(body.addresses).toEqual([]);
    await expect(page.getByText(/Saved/i)).toBeVisible();
  });

  test("surfaces a validation error from the server", async ({ page }) => {
    await mount(page, { domains: [], addresses: [] }, (_sent, ok) => ok({ message: 'invalid domain: "not a domain"' }, 400));
    await page.goto("/dashboard/dlp");

    await page.getByLabel("Internal domains").fill("not a domain");
    await page.getByRole("button", { name: /Save allowlist/i }).click();
    await expect(page.getByText(/invalid domain/i)).toBeVisible();
  });
});

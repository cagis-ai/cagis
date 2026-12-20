import { test, expect, type Page, type Request } from "@playwright/test";

// e2e — the Audit decision log attributes every gate decision to the AI coding agent that made it.
// The API records a closed agent id per row (`source`: claude-code, codex, cursor, …) and filters on it
// with GET /approvals?source=<id>. The page must:
//   - show a human label per row in an Agent column (an id this web build doesn't know yet falls back to
//     the raw string, rendered as TEXT — never as markup);
//   - treat a row with no source as Claude Code (old plugins sent none, and the API's claude-code filter
//     matches those rows too, so the column and the filter agree);
//   - send source=<id> when an agent is chosen, and drop the param when the filter is cleared;
//   - show the label (not the raw id) in the decision detail dialog.
// API mocked via page.route (no backend/DB), matching inventory-mcp-scope.spec.ts.

const row = (id: string, source: string | null, toolName: string) => ({
  id, source, toolName,
  createdAt: "2026-12-01T10:00:00Z",
  userName: "alice", userEmail: "alice@example.com",
  subject: `${toolName} action ${id}`,
  risk: "low", status: "allow", decidedBy: "policy", reason: "matched rule", sessionId: `sess-${id}`,
});

const MARKUP = "<img src=x onerror=alert(1)>";
const ROWS = [
  row("r1", "codex", "Bash"),
  row("r2", "cursor", "Write"),
  row("r3", null, "Read"),          // recorded before attribution: filed under Claude Code
  row("r4", "acme-agent", "Edit"),  // an id this web build doesn't know: raw fallback
  row("r5", MARKUP, "WebFetch"),    // hostile text must render as text, never as HTML
];

// The table is the only <table> on the page; rows are found by their (unique) tool name.
const tableRow = (page: Page, tool: string) => page.locator("tbody tr").filter({ has: page.getByRole("cell", { name: tool, exact: true }) });
const isList = (r: Request) => { const u = new URL(r.url()); return u.pathname.endsWith("/approvals") && r.method() === "GET"; };

async function signIn(page: Page) {
  await page.addInitScript(() => localStorage.setItem("cagis_token", "e2e-token"));
  const me = { username: "admin", role: "tenant_admin", plan: "enterprise", leadsTeams: false, leadsTeamIds: [] };
  const ok = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.route("**/auth/me", (r) => r.fulfill(ok(me)));
  await page.route("**/users", (r) => r.fulfill(ok([{ id: "u-alice", username: "alice", email: "alice@example.com" }])));
  await page.route("**/approvals**", (r) => {
    const u = new URL(r.request().url());
    if (u.pathname.endsWith("/approvals/verify")) return r.fulfill(ok({ ok: true, chained: ROWS.length, throughSeq: ROWS.length }));
    // Mirror the API: a source filter narrows the rows (missing source counts as claude-code).
    const src = u.searchParams.get("source");
    const rows = src ? ROWS.filter((x) => (x.source ?? "claude-code") === src) : ROWS;
    // Unfiltered: pretend there is a second page so paging can be exercised.
    const total = src ? rows.length : 60;
    return r.fulfill(ok({ rows, total, page: Number(u.searchParams.get("page")) || 1, pageSize: 25, counts: { all: total, allow: total, deny: 0, ask: 0 } }));
  });
}

test.describe("audit agent attribution", () => {
  test("the Agent column shows a label per row, with a raw fallback rendered as text", async ({ page }) => {
    await signIn(page);
    await page.goto("/dashboard/audit");

    await expect(page.getByRole("columnheader", { name: "Agent", exact: true })).toBeVisible();
    await expect(tableRow(page, "Bash").getByRole("cell", { name: "Codex", exact: true })).toBeVisible();
    await expect(tableRow(page, "Write").getByRole("cell", { name: "Cursor", exact: true })).toBeVisible();
    await expect(tableRow(page, "Read").getByRole("cell", { name: "Claude Code", exact: true })).toBeVisible();
    await expect(tableRow(page, "Edit").getByRole("cell", { name: "acme-agent", exact: true })).toBeVisible();
    // The hostile value is shown literally and never becomes an element.
    await expect(tableRow(page, "WebFetch").getByText(MARKUP, { exact: true })).toBeVisible();
    await expect(page.locator("table img")).toHaveCount(0);
  });

  test("choosing an agent sends source=<id> and resets to page 1; clearing drops the param", async ({ page }) => {
    await signIn(page);
    const lists: URL[] = [];
    page.on("request", (r) => { if (isList(r)) lists.push(new URL(r.url())); });
    await page.goto("/dashboard/audit");
    await expect(tableRow(page, "Bash")).toBeVisible();
    expect(lists.every((u) => !u.searchParams.has("source"))).toBe(true);

    // The dropdown offers every agent id by label, plus "All agents".
    const agent = page.getByLabel("Agent", { exact: true });
    await expect(agent.locator("option")).toHaveCount(16);
    await expect(agent.locator("option", { hasText: "Windsurf (Cascade)" })).toHaveCount(1);

    // Go to page 2, then filter: the filtered request must start again from page 1.
    await page.getByRole("button", { name: /Next/ }).click();
    await expect.poll(() => lists.at(-1)?.searchParams.get("page")).toBe("2");

    const filtered = page.waitForRequest((r) => isList(r) && new URL(r.url()).searchParams.get("source") === "cursor");
    await agent.selectOption("cursor");
    const sent = new URL((await filtered).url());
    expect(sent.searchParams.get("page")).toBe("1");
    await expect(tableRow(page, "Write")).toBeVisible();
    await expect(tableRow(page, "Bash")).toHaveCount(0);

    // Clearing via the dropdown removes the param entirely (not source= or source=all).
    const unfiltered = page.waitForRequest((r) => isList(r) && !new URL(r.url()).searchParams.has("source"));
    await agent.selectOption({ label: "All agents" });
    await unfiltered;
    await expect(tableRow(page, "Bash")).toBeVisible();

    // The Clear button resets the agent filter along with the others.
    const again = page.waitForRequest((r) => isList(r) && new URL(r.url()).searchParams.get("source") === "codex");
    await agent.selectOption("codex");
    await again;
    await expect(tableRow(page, "Write")).toHaveCount(0);
    const cleared = page.waitForRequest((r) => isList(r) && !new URL(r.url()).searchParams.has("source"));
    await page.getByRole("button", { name: "Clear", exact: true }).click();
    await cleared;
    await expect(agent).toHaveValue("");
    await expect(tableRow(page, "Write")).toBeVisible();
  });

  test("the decision detail dialog shows the agent label, not the raw id", async ({ page }) => {
    await signIn(page);
    await page.goto("/dashboard/audit");
    await tableRow(page, "Write").click();

    const dialog = page.locator("div.fixed").filter({ has: page.getByRole("heading", { name: "Decision detail" }) });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("Agent", { exact: true })).toBeVisible();
    await expect(dialog.getByText("Cursor", { exact: true })).toBeVisible();
    await expect(dialog.getByText("cursor", { exact: true })).toHaveCount(0);
  });
});

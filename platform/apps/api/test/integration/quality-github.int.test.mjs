// Integration test — Phase 2 GitHub/CodeRabbit PR-review scoring against the REAL app + Postgres.
// Proves: (1) /quality/github defaults OFF, round-trips enable/baseUrl/repos/lookback, the token is
// WRITE-ONLY (never returned), https-only base, org-admin only; (2) sync is a no-op until enabled;
// (3) syncGithubScores() over injected GitHub data persists `pr` scores AND one aggregated `reviewer`
// usefulness score per identity (CodeRabbit distinguished from the human dev). The live GitHub call is
// NOT made — the fetch is injected (verified at deploy, per the poller convention).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startTestApp, seedOrgAdmin, api, token } from "../helpers/harness.mjs";
import { QualityService } from "../../dist/quality/quality.service.js";

let ctx;
before(async () => {
  ctx = await startTestApp();
  await ctx.seq.query("ALTER TABLE orgs ADD COLUMN IF NOT EXISTS github_policy jsonb");
  await ctx.seq.query(`CREATE TABLE IF NOT EXISTS quality_scores (
    id text PRIMARY KEY, org_id uuid NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL,
    session_id text, score_type text NOT NULL, value numeric(6,2), value_text text, confidence numeric(5,4),
    rubric_id text, rubric_version integer, rationale text, evaluator text, evidence jsonb,
    ts timestamptz NOT NULL DEFAULT now(), expires_at timestamptz)`);
});
after(async () => { await ctx?.close(); });

test("quality/github: defaults OFF; sets enable/baseUrl/repos/lookback; token is WRITE-ONLY; https-only base", async () => {
  const { adminToken } = await seedOrgAdmin(ctx);
  const def = await api(ctx, "/quality/github", { token: adminToken });
  assert.equal(def.status, 200);
  assert.deepEqual(def.body, { enabled: false, baseUrl: "https://api.github.com", repos: [], lookbackDays: 30, hasToken: false });

  const put = await api(ctx, "/quality/github", { token: adminToken, method: "PUT", body: { enabled: true, token: "ghp_secret", repos: ["acme/api", "acme/web", "not a repo"], lookbackDays: 14 } });
  assert.equal(put.status, 200);
  assert.equal(put.body.enabled, true);
  assert.deepEqual(put.body.repos, ["acme/api", "acme/web"], "malformed slug is dropped");
  assert.equal(put.body.lookbackDays, 14);
  assert.equal(put.body.hasToken, true);
  assert.equal(put.body.token, undefined, "the token is NEVER returned");
  assert.equal(put.body.tokenEnc, undefined);

  const bad = await api(ctx, "/quality/github", { token: adminToken, method: "PUT", body: { baseUrl: "http://ghe.internal" } });
  assert.equal(bad.status, 400, "base URL must be https");
});

test("quality/github + sync are org-admin only (member 403)", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const memberTok = token(ctx, { userId: randomUUID(), orgId, role: "member", username: "member" });
  assert.equal((await api(ctx, "/quality/github", { token: memberTok })).status, 403);
  assert.equal((await api(ctx, "/quality/github/sync", { token: memberTok, method: "POST", body: {} })).status, 403);
});

test("sync is a no-op until enabled, then scores PRs + reviewers from injected GitHub data", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);

  // Off by default → skipped.
  const off = await api(ctx, "/quality/github/sync", { token: adminToken, method: "POST", body: {} });
  assert.equal(off.status, 201);
  assert.equal(off.body.skipped, "disabled");

  // Enable + one repo.
  const quality = ctx.app.get(QualityService);
  await quality.setGithubPolicy(orgId, { enabled: true, token: "ghp_x", repos: ["acme/api"] });

  const cr = { login: "coderabbitai[bot]", type: "Bot" };
  const dev = { login: "alice", type: "User" };
  const pages = {
    "/repos/acme/api/pulls?state=all&sort=updated&direction=desc&per_page=100&page=1": [
      { number: 42, updated_at: "2099-01-01T00:00:00Z", merged_at: "2099-01-01T02:00:00Z", created_at: "2099-01-01T00:00:00Z" },
    ],
    "/repos/acme/api/pulls/42/reviews?per_page=100": [{ user: dev, state: "APPROVED" }],
    "/repos/acme/api/pulls/42/comments?per_page=100": [
      { user: cr, position: null, reactions: {} },       // CodeRabbit, outdated → useful
      { user: cr, position: 5, reactions: { "+1": 1 } },  // CodeRabbit, endorsed → useful
      { user: dev, position: 9, reactions: {} },          // human dev, neither → not useful
    ],
  };
  const fetchFn = async (url) => {
    const path = url.replace("https://api.github.com", "");
    return { ok: true, status: 200, json: async () => pages[path] ?? [] };
  };
  const res = await quality.syncGithubScores(orgId, { days: 365 }, { fetchFn });
  assert.equal(res.synced, 1, "one PR scored");
  assert.equal(res.reviewers, 2, "two reviewer identities scored");

  // The PR score landed with metadata-only evidence.
  const prs = await api(ctx, "/quality/scores?subjectType=pr", { token: adminToken });
  const pr = prs.body.find((r) => r.subjectId === "acme/api#42");
  assert.ok(pr, "a pr score was persisted");
  assert.equal(Number(pr.value), 100); // merged + reviewed + CodeRabbit
  assert.equal(pr.evaluator, "github:rules");
  assert.equal(JSON.stringify(pr).includes("secret"), false);

  // CodeRabbit's usefulness (2/2 useful = 100) is scored apart from the dev (0/1 = 0).
  const reviewers = await api(ctx, "/quality/scores?subjectType=reviewer", { token: adminToken });
  const crRow = reviewers.body.find((r) => r.subjectId === "coderabbitai[bot]");
  const devRow = reviewers.body.find((r) => r.subjectId === "alice");
  assert.ok(crRow && devRow, "both reviewer identities persisted");
  assert.equal(Number(crRow.value), 100);
  assert.equal(crRow.evidence.class, "coderabbit");
  assert.equal(Number(devRow.value), 0);
  assert.equal(devRow.evidence.class, "human");
});

test("reviewer usefulness is scored from GraphQL thread resolution (resolved/outdated → useful)", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const quality = ctx.app.get(QualityService);
  await quality.setGithubPolicy(orgId, { enabled: true, token: "ghp_x", repos: ["acme/api"] });
  const dev = { login: "alice", type: "User" };
  const rest = {
    "/repos/acme/api/pulls?state=all&sort=updated&direction=desc&per_page=100&page=1": [
      { number: 7, updated_at: "2099-01-01T00:00:00Z", merged_at: "2099-01-01T02:00:00Z", created_at: "2099-01-01T00:00:00Z" },
    ],
    "/repos/acme/api/pulls/7/reviews?per_page=100": [{ user: dev, state: "APPROVED" }],
    "/repos/acme/api/pulls/7/comments?per_page=100": [], // usefulness must come from threads, not REST comments
  };
  // 2 CodeRabbit thread comments: one resolved (useful), one open+current (not) → 1/2 = 50.
  const gql = { data: { repository: { pullRequest: { reviewThreads: { nodes: [
    { isResolved: true, isOutdated: false, comments: { nodes: [{ author: { login: "coderabbitai[bot]" }, reactions: { totalCount: 0 } }] } },
    { isResolved: false, isOutdated: false, comments: { nodes: [{ author: { login: "coderabbitai[bot]" }, reactions: { totalCount: 0 } }] } },
  ] } } } } };
  const fetchFn = async (url, init) => {
    if (init?.method === "POST") return { ok: true, status: 200, json: async () => gql }; // GraphQL
    const path = url.replace("https://api.github.com", "");
    return { ok: true, status: 200, json: async () => rest[path] ?? [] };
  };
  const res = await quality.syncGithubScores(orgId, { days: 365 }, { fetchFn });
  assert.equal(res.synced, 1);
  const reviewers = await api(ctx, "/quality/scores?subjectType=reviewer", { token: adminToken });
  const crRow = reviewers.body.find((r) => r.subjectId === "coderabbitai[bot]");
  assert.ok(crRow, "coderabbit scored from thread resolution");
  assert.equal(crRow.evidence.comments, 2);
  assert.equal(crRow.evidence.useful, 1, "one resolved thread of two");
  assert.equal(Number(crRow.value), 50);
});

test("a bad token / rate-limit surfaces as an actionable skip reason instead of a misleading 'scored 0'", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const quality = ctx.app.get(QualityService);
  await quality.setGithubPolicy(orgId, { enabled: true, token: "ghp_bad", repos: ["acme/api"] });
  const fetch401 = async () => ({ ok: false, status: 401, text: async () => "Bad credentials" });
  const res = await quality.syncGithubScores(orgId, { days: 30 }, { fetchFn: fetch401 });
  assert.equal(res.synced, 0);
  assert.match(res.skipped, /error: GitHub HTTP 401/);
});

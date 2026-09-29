// Unit tests for the GitHub PR/CodeRabbit scorer (dist/quality/github.poller.js) — pure, deterministic
// scoring over PR + review + review-comment metadata, plus the fetch mapping (auth header, URL join,
// non-2xx throw) with the fetch injected so no live call is made. Locks in the two properties that make
// this safe to ship: (1) NO comment/PR body text is ever produced — only counts/booleans/hours; (2)
// CodeRabbit is identified distinctly from human developers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyReviewer, scorePr, tallyReviewers, finalizeReviewer, fetchJson, fetchGraphql, collectThreads, collectRepo } from "../dist/quality/github.poller.js";

const cr = { login: "coderabbitai[bot]", type: "Bot" };
const dev = { login: "alice", type: "User" };
const bot = { login: "dependabot[bot]", type: "Bot" };

test("classifyReviewer: CodeRabbit distinct from other bots and humans", () => {
  assert.equal(classifyReviewer(cr.login, cr.type), "coderabbit");
  assert.equal(classifyReviewer("CodeRabbitAI", "Bot"), "coderabbit"); // name variant, case-insensitive
  assert.equal(classifyReviewer(bot.login, bot.type), "bot");
  assert.equal(classifyReviewer(dev.login, dev.type), "human");
  assert.equal(classifyReviewer("ci-runner", "Bot"), "bot");
});

test("scorePr: clean merged+reviewed+CodeRabbit PR scores 100; open unreviewed is a neutral floor; NO body text stored", () => {
  const merged = { number: 7, merged_at: "2026-09-01T10:00:00Z", created_at: "2026-09-01T08:00:00Z", title: "secret sauce", body: "do not store me" };
  const reviews = [{ user: dev, state: "APPROVED" }];
  const comments = [{ user: cr, position: 3, reactions: {} }, { user: cr, position: 5, reactions: {} }];
  const s = scorePr(merged, reviews, comments);
  assert.equal(s.value, 100);
  assert.equal(s.evidence.merged, true);
  assert.equal(s.evidence.reviewed, true);
  assert.equal(s.evidence.coderabbitReviewed, true);
  assert.equal(s.evidence.timeToMergeHours, 2);
  // The evidence is metadata only — the PR title/body must never leak into what we persist.
  const blob = JSON.stringify(s);
  assert.equal(blob.includes("secret sauce"), false);
  assert.equal(blob.includes("do not store me"), false);

  const open = scorePr({ number: 8, merged_at: null, created_at: "2026-09-01T08:00:00Z" }, [], []);
  assert.equal(open.value, 15);
  assert.equal(open.evidence.merged, false);
});

test("scorePr: one round of changes-requested is healthy (no penalty); extra rounds are friction", () => {
  const pr = { number: 9, merged_at: "2026-09-02T00:00:00Z", created_at: "2026-09-01T00:00:00Z" };
  const one = scorePr(pr, [{ user: dev, state: "CHANGES_REQUESTED" }, { user: dev, state: "APPROVED" }], []);
  assert.equal(one.value, 85); // 15 + 40 merged + 30 reviewed, first CR round free
  const three = scorePr(pr, [
    { user: dev, state: "CHANGES_REQUESTED" }, { user: dev, state: "CHANGES_REQUESTED" },
    { user: dev, state: "CHANGES_REQUESTED" }, { user: dev, state: "APPROVED" },
  ], []);
  assert.equal(three.value, 65); // 85 - (3-1)*10
  assert.equal(three.evidence.changesRequestedRounds, 3);
});

test("reviewer usefulness: outdated (code changed) OR endorsed (+1) counts as useful; CodeRabbit and devs scored separately; aggregates across PRs", () => {
  // PR A: CodeRabbit left 3 comments — 1 outdated, 1 endorsed, 1 neither.
  const aReviews = [{ user: cr, state: "COMMENTED" }, { user: dev, state: "APPROVED" }];
  const aComments = [
    { user: cr, position: null, reactions: {} },            // outdated → useful
    { user: cr, position: 4, reactions: { "+1": 2 } },      // endorsed → useful
    { user: cr, position: 6, reactions: {} },               // neither → not useful
    { user: dev, position: 2, reactions: {} },              // a human review comment
  ];
  const map = new Map();
  tallyReviewers(map, aReviews, aComments);
  // PR B: CodeRabbit left 1 more comment, outdated.
  tallyReviewers(map, [{ user: cr, state: "COMMENTED" }], [{ user: cr, position: null, reactions: {} }]);

  const crAgg = finalizeReviewer("coderabbitai[bot]", map.get("coderabbitai[bot]"));
  assert.equal(crAgg.class, "coderabbit");
  assert.equal(crAgg.evidence.comments, 4);     // 3 + 1 across both PRs
  assert.equal(crAgg.evidence.useful, 3);       // 2 from A + 1 from B
  assert.equal(crAgg.value, 75);                // 3/4

  const devAgg = finalizeReviewer("alice", map.get("alice"));
  assert.equal(devAgg.class, "human");
  assert.equal(devAgg.evidence.comments, 1);
  assert.equal(devAgg.value, 0);                // its one comment was neither outdated nor endorsed
});

test("reviewer usefulness (threads): a RESOLVED or OUTDATED thread's comments are useful; unresolved-current is not; 👍 always counts", () => {
  const map = new Map();
  const threads = [
    { isResolved: true, isOutdated: false, comments: [{ login: "coderabbitai[bot]", plus1: 0 }] },   // resolved → useful
    { isResolved: false, isOutdated: true, comments: [{ login: "coderabbitai[bot]", plus1: 0 }] },    // outdated → useful
    { isResolved: false, isOutdated: false, comments: [{ login: "coderabbitai[bot]", plus1: 0 }] },   // neither → not useful
    { isResolved: false, isOutdated: false, comments: [{ login: "alice", plus1: 1 }] },               // endorsed → useful
  ];
  tallyReviewers(map, [{ user: dev, state: "APPROVED" }], [], threads);
  const cr = finalizeReviewer("coderabbitai[bot]", map.get("coderabbitai[bot]"));
  assert.equal(cr.evidence.comments, 3);
  assert.equal(cr.evidence.useful, 2, "resolved + outdated threads");
  assert.equal(cr.value, 67); // 2/3
  const a = finalizeReviewer("alice", map.get("alice"));
  assert.equal(a.evidence.useful, 1, "👍 counts even in an unresolved thread");
});

test("reviewer usefulness falls back to the REST comment signal when no thread data is available", () => {
  const map = new Map();
  tallyReviewers(map, [], [{ user: dev, position: null, reactions: {} }], []); // empty threads → REST fallback
  const a = finalizeReviewer("alice", map.get("alice"));
  assert.equal(a.evidence.useful, 1, "position null (outdated) via REST fallback");
});

test("fetchGraphql: POSTs to the derived endpoint (github.com + GHE), Bearer auth, no redirect-follow", async () => {
  let cap;
  const fetchFn = async (url, init) => { cap = { url, init }; return { ok: true, status: 200, json: async () => ({ data: {} }) }; };
  await fetchGraphql({ baseUrl: "https://api.github.com", token: "k" }, "q", { a: 1 }, fetchFn);
  assert.equal(cap.url, "https://api.github.com/graphql");
  assert.equal(cap.init.method, "POST");
  assert.match(cap.init.headers.authorization, /^Bearer k$/);
  assert.equal(cap.init.redirect, "error");
  await fetchGraphql({ baseUrl: "https://ghe.acme.com/api/v3", token: "k" }, "q", {}, fetchFn);
  assert.equal(cap.url, "https://ghe.acme.com/api/graphql", "GHE REST /api/v3 base → /api/graphql");
});

test("collectThreads: parses reviewThreads → resolution + author/👍 (metadata only); bad shape → []", async () => {
  const data = { data: { repository: { pullRequest: { reviewThreads: { nodes: [
    { isResolved: true, isOutdated: false, comments: { nodes: [{ author: { login: "alice" }, reactions: { totalCount: 2 } }] } },
  ] } } } } };
  const threads = await collectThreads({ baseUrl: "https://api.github.com", token: "k" }, "o/r", 5, async () => ({ ok: true, status: 200, json: async () => data }));
  assert.equal(threads.length, 1);
  assert.equal(threads[0].isResolved, true);
  assert.equal(threads[0].comments[0].login, "alice");
  assert.equal(threads[0].comments[0].plus1, 2);
  const empty = await collectThreads({ baseUrl: "https://api.github.com", token: "k" }, "o/r", 5, async () => ({ ok: true, status: 200, json: async () => ({}) }));
  assert.deepEqual(empty, [], "missing data → no threads (caller falls back to REST)");
});

test("fetchJson: Bearer auth + baseUrl join; non-2xx throws (caller skips, never stores a bogus score)", async () => {
  let captured;
  const fetchFn = async (url, init) => { captured = { url, init }; return { ok: true, status: 200, json: async () => ({ ok: 1 }) }; };
  const out = await fetchJson({ baseUrl: "https://api.github.com/", token: "ghp_secret" }, "/repos/o/r/pulls", fetchFn);
  assert.deepEqual(out, { ok: 1 });
  assert.equal(captured.url, "https://api.github.com/repos/o/r/pulls"); // trailing slash on base collapsed
  assert.match(captured.init.headers.authorization, /^Bearer ghp_secret$/);
  assert.equal(captured.init.redirect, "error"); // SSRF: no redirect-follow

  const bad = { baseUrl: "https://api.github.com", token: "k" };
  await assert.rejects(() => fetchJson(bad, "/x", async () => ({ ok: false, status: 403, text: async () => "rate limited" })), /GitHub HTTP 403/);
});

test("collectRepo: bounded pagination, stops at the since horizon, returns pr+reviews+comments per PR", async () => {
  const pages = {
    "/repos/o/r/pulls?state=all&sort=updated&direction=desc&per_page=100&page=1": [
      { number: 2, updated_at: "2026-09-10T00:00:00Z", merged_at: null, created_at: "2026-09-09T00:00:00Z" },
      { number: 1, updated_at: "2026-08-01T00:00:00Z", merged_at: null, created_at: "2026-07-31T00:00:00Z" }, // older than since → stop
    ],
    "/repos/o/r/pulls/2/reviews?per_page=100": [{ user: dev, state: "APPROVED" }],
    "/repos/o/r/pulls/2/comments?per_page=100": [{ user: cr, position: null, reactions: {} }],
  };
  const seen = [];
  const fetchFn = async (url) => {
    const path = url.replace("https://api.github.com", "");
    seen.push(path);
    return { ok: true, status: 200, json: async () => pages[path] ?? [] };
  };
  const out = await collectRepo({ baseUrl: "https://api.github.com", token: "k" }, "o/r", "2026-09-01T00:00:00Z", fetchFn, { maxPrs: 50 });
  assert.equal(out.length, 1, "only PR #2 is within the window");
  assert.equal(out[0].pr.number, 2);
  assert.equal(out[0].reviews.length, 1);
  assert.equal(out[0].comments.length, 1);
  // PR #1 (older than since) must not have been fetched for reviews/comments.
  assert.equal(seen.includes("/repos/o/r/pulls/1/reviews?per_page=100"), false);
});

// GitHub PR / CodeRabbit scorer (Phase 2) — poll-based, deterministic, model-free. Pulls recent pull
// requests + their reviews + review-comments for the org's configured repos (read-only, the tenant's own
// token) and derives two kinds of quality score:
//   • pr        — review hygiene: did it get reviewed and land cleanly, with how much friction.
//   • reviewer  — comment usefulness per reviewer identity, CodeRabbit distinguished from human devs.
//
// PRIVACY: nothing here reads or stores PR/comment BODY text. We derive counts, booleans and durations
// only — the same "metadata, never the value" rule the DLP layer enforces. The only egress is the
// outbound authenticated GET to the tenant's own GitHub (SSRF-guarded: https base + redirect:"error").
//
// The fetch is injected so the pure scoring + request mapping are unit-testable with no live call.

export type GithubConfig = { baseUrl: string; token: string };
export type FetchLike = (url: string, init?: any) => Promise<{ ok: boolean; status: number; json: () => Promise<any>; text?: () => Promise<string> }>;

export type ReviewerClass = "coderabbit" | "bot" | "human";

// Identify who authored a review/comment. CodeRabbit is called out on its own so "AI review coverage"
// and "AI comment usefulness" can be reported apart from human developers. Everything else ending in
// "[bot]" (or typed Bot) is a generic bot; the rest are humans.
export function classifyReviewer(login?: string, userType?: string): ReviewerClass {
  const l = String(login || "").toLowerCase();
  if (l.includes("coderabbit")) return "coderabbit";
  if (String(userType || "").toLowerCase() === "bot" || /\[bot\]$/.test(l)) return "bot";
  return "human";
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const hoursBetween = (a?: string, b?: string) => {
  if (!a || !b) return null;
  const t0 = Date.parse(a), t1 = Date.parse(b);
  if (!Number.isFinite(t0) || !Number.isFinite(t1)) return null;
  return Math.round(((t1 - t0) / 3_600_000) * 10) / 10;
};

// Deterministic PR "quality" = review hygiene. Base 15 (an open, unreviewed PR is not *actively* bad),
// +40 merged (it landed), +30 got a human review (not merged blind), +15 CodeRabbit looked at it, and a
// −10 friction penalty for each changes-requested ROUND beyond the first (one round is healthy review).
export function scorePr(pr: any, reviews: any[], comments: any[]): { value: number; evidence: any } {
  reviews = Array.isArray(reviews) ? reviews : [];
  comments = Array.isArray(comments) ? comments : [];
  const humanReviews = reviews.filter((r) => classifyReviewer(r?.user?.login, r?.user?.type) === "human").length;
  const changesRequestedRounds = reviews.filter((r) => String(r?.state).toUpperCase() === "CHANGES_REQUESTED").length;
  const coderabbitComments = comments.filter((c) => classifyReviewer(c?.user?.login, c?.user?.type) === "coderabbit").length;
  const coderabbitReviewed = coderabbitComments > 0 || reviews.some((r) => classifyReviewer(r?.user?.login, r?.user?.type) === "coderabbit");
  const merged = !!pr?.merged_at;
  const reviewed = humanReviews > 0;

  let v = 15;
  if (merged) v += 40;
  if (reviewed) v += 30;
  if (coderabbitReviewed) v += 15;
  v -= Math.max(0, changesRequestedRounds - 1) * 10;
  v = clamp(v, 0, 100);

  return {
    value: v,
    evidence: {
      number: Number(pr?.number) || null,
      merged,
      reviewed,
      coderabbitReviewed,
      humanReviews,
      changesRequestedRounds,
      reviewComments: comments.length,
      coderabbitComments,
      timeToMergeHours: merged ? hoursBetween(pr?.created_at, pr?.merged_at) : null,
    },
  };
}

// A running per-reviewer tally, accumulated across every PR in the window. A review comment counts as
// "useful" (the `outdated` slot, kept for schema compat) when its thread was ADDRESSED — RESOLVED by a
// maintainer OR gone OUTDATED (the flagged code changed after) — OR it was ENDORSED (a 👍). Thread
// resolution (GraphQL) is the primary signal because the REST position-null proxy alone almost never fires
// (a comment only counts if that exact line later changes), which is why raw usefulness read ~0. When no
// thread data is available we fall back to the REST position/reaction proxy. All deterministic, no content.
type Tally = { cls: ReviewerClass; comments: number; useful: number; outdated: number; endorsed: number; changesRequested: number };

export function tallyReviewers(map: Map<string, Tally>, reviews: any[], comments: any[], threads?: ReviewThread[]): void {
  const touch = (login: string, type?: string): Tally => {
    const key = String(login);
    let t = map.get(key);
    if (!t) { t = { cls: classifyReviewer(login, type), comments: 0, useful: 0, outdated: 0, endorsed: 0, changesRequested: 0 }; map.set(key, t); }
    return t;
  };
  for (const r of Array.isArray(reviews) ? reviews : []) {
    if (!r?.user?.login) continue;
    const t = touch(r.user.login, r.user.type);
    if (String(r?.state).toUpperCase() === "CHANGES_REQUESTED") t.changesRequested++;
  }
  // Primary: thread resolution (GraphQL). A comment in a resolved/outdated thread is useful.
  if (Array.isArray(threads) && threads.length) {
    for (const th of threads) {
      const addressed = !!th.isResolved || !!th.isOutdated;
      for (const c of Array.isArray(th.comments) ? th.comments : []) {
        if (!c?.login) continue;
        const t = touch(c.login);
        t.comments++;
        const endorsed = Number(c.plus1 || 0) > 0;
        if (addressed) t.outdated++;
        if (endorsed) t.endorsed++;
        if (addressed || endorsed) t.useful++;
      }
    }
    return;
  }
  // Fallback: REST review comments (position null → outdated; 👍 → endorsed) when no thread data.
  for (const c of Array.isArray(comments) ? comments : []) {
    if (!c?.user?.login) continue;
    const t = touch(c.user.login, c.user.type);
    t.comments++;
    const outdated = c.position === null || c.position === undefined; // anchored line no longer exists → code changed
    const endorsed = Number(c?.reactions?.["+1"] || 0) > 0;
    if (outdated) t.outdated++;
    if (endorsed) t.endorsed++;
    if (outdated || endorsed) t.useful++;
  }
}

// Collapse a reviewer's accumulated tally into a persisted score. value = useful/comments as 0-100, or
// null when the reviewer left no inline comments to judge (they may have only approved).
export function finalizeReviewer(login: string, t?: Tally): { login: string; class: ReviewerClass; value: number | null; evidence: any } {
  const tt: Tally = t || { cls: classifyReviewer(login), comments: 0, useful: 0, outdated: 0, endorsed: 0, changesRequested: 0 };
  const value = tt.comments > 0 ? Math.round((tt.useful / tt.comments) * 100) : null;
  return { login, class: tt.cls, value, evidence: { class: tt.cls, comments: tt.comments, useful: tt.useful, outdated: tt.outdated, endorsed: tt.endorsed, changesRequested: tt.changesRequested } };
}

// One authenticated GitHub GET. Bearer works for both fine-grained and classic PATs. SSRF-guarded:
// redirect:"error" so a 3xx can't bounce the server toward an internal/metadata host; 15s timeout.
export async function fetchJson(cfg: GithubConfig, path: string, fetchFn?: FetchLike): Promise<any> {
  const doFetch: FetchLike = fetchFn || ((u, i) => fetch(u, i) as any);
  const url = String(cfg.baseUrl || "").replace(/\/+$/, "") + path;
  const init: any = {
    headers: { authorization: `Bearer ${cfg.token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "cagis-quality" },
    redirect: "error",
  };
  try { init.signal = (AbortSignal as any).timeout?.(15_000); } catch { /* older runtimes: no per-request timeout */ }
  const res = await doFetch(url, init);
  if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`);
  return res.json();
}

// One authenticated GitHub GraphQL POST — same SSRF guards as fetchJson (https base via cfg, redirect
// "error", 15s timeout). The GraphQL endpoint derives from the REST base: api.github.com/graphql for
// github.com, or <host>/api/graphql for GitHub Enterprise (REST base ends /api/v3).
export async function fetchGraphql(cfg: GithubConfig, query: string, variables: any, fetchFn?: FetchLike): Promise<any> {
  const doFetch: FetchLike = fetchFn || ((u, i) => fetch(u, i) as any);
  const b = String(cfg.baseUrl || "").replace(/\/+$/, "");
  const url = b.endsWith("/api/v3") ? b.slice(0, -"/api/v3".length) + "/api/graphql" : b + "/graphql";
  const init: any = {
    method: "POST",
    headers: { authorization: `Bearer ${cfg.token}`, "content-type": "application/json", "user-agent": "cagis-quality" },
    redirect: "error",
    body: JSON.stringify({ query, variables }),
  };
  try { init.signal = (AbortSignal as any).timeout?.(15_000); } catch { /* older runtimes: no per-request timeout */ }
  const res = await doFetch(url, init);
  if (!res.ok) throw new Error(`GitHub GraphQL HTTP ${res.status}`);
  return res.json();
}

// A review thread as we need it for usefulness: whether it was RESOLVED (a maintainer marked it addressed)
// or went OUTDATED (the flagged code changed after) — either is a strong, deterministic "this comment
// mattered" signal that the REST position/reaction proxy misses — plus each comment's author + 👍 count.
export type ReviewThread = { isResolved: boolean; isOutdated: boolean; comments: { login: string; plus1: number }[] };

const THREADS_QUERY =
  "query($owner:String!,$name:String!,$num:Int!){repository(owner:$owner,name:$name){pullRequest(number:$num){" +
  "reviewThreads(first:100){nodes{isResolved isOutdated comments(first:100){nodes{author{login} reactions(content:THUMBS_UP){totalCount}}}}}}}}";

// Fetch a PR's review threads (resolution/outdated state) via GraphQL. Metadata only — author login +
// resolution booleans + 👍 counts, never comment body. Best-effort: any shape mismatch / error → [] so the
// caller falls back to the REST comment signal (never throws, never blocks the sync).
export async function collectThreads(cfg: GithubConfig, repo: string, num: number, fetchFn?: FetchLike): Promise<ReviewThread[]> {
  const [owner, name] = String(repo).split("/");
  if (!owner || !name) return [];
  const data = await fetchGraphql(cfg, THREADS_QUERY, { owner, name, num }, fetchFn);
  const nodes = data?.data?.repository?.pullRequest?.reviewThreads?.nodes;
  if (!Array.isArray(nodes)) return [];
  return nodes.map((t: any) => ({
    isResolved: !!t?.isResolved,
    isOutdated: !!t?.isOutdated,
    comments: (Array.isArray(t?.comments?.nodes) ? t.comments.nodes : [])
      .map((c: any) => ({ login: String(c?.author?.login || ""), plus1: Number(c?.reactions?.totalCount || 0) }))
      .filter((c: any) => c.login),
  }));
}

// Pull recent PRs (updated desc) for one repo, bounded, stopping once we cross the `since` horizon, then
// fetch each PR's reviews + review-comments + review THREADS (resolution). Bounded by maxPrs and a hard
// page cap so a huge repo can't run away. Returns [{ pr, reviews, comments, threads }] for the caller.
export async function collectRepo(
  cfg: GithubConfig,
  repo: string,
  sinceIso: string,
  fetchFn?: FetchLike,
  opts: { maxPrs?: number; maxPages?: number } = {},
): Promise<Array<{ pr: any; reviews: any[]; comments: any[]; threads: ReviewThread[] }>> {
  const maxPrs = clamp(Number(opts.maxPrs) || 50, 1, 200);
  const maxPages = clamp(Number(opts.maxPages) || 3, 1, 10);
  const since = Date.parse(sinceIso) || 0;

  const prs: any[] = [];
  outer: for (let page = 1; page <= maxPages; page++) {
    const batch: any[] = await fetchJson(cfg, `/repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100&page=${page}`, fetchFn);
    if (!Array.isArray(batch) || batch.length === 0) break;
    for (const p of batch) {
      // Sorted updated-desc: the first PR older than the window means every remaining one is too.
      if ((Date.parse(p?.updated_at) || 0) < since) break outer;
      prs.push(p);
      if (prs.length >= maxPrs) break outer;
    }
    if (batch.length < 100) break;
  }

  const out: Array<{ pr: any; reviews: any[]; comments: any[]; threads: ReviewThread[] }> = [];
  for (const pr of prs) {
    // Coerce the PR number to a positive integer before it goes into the request path — never trust an
    // upstream field verbatim in a URL, even from the tenant's own GitHub.
    const num = Number(pr?.number);
    if (!Number.isInteger(num) || num <= 0) continue;
    const reviews: any[] = await fetchJson(cfg, `/repos/${repo}/pulls/${num}/reviews?per_page=100`, fetchFn).catch(() => []);
    const comments: any[] = await fetchJson(cfg, `/repos/${repo}/pulls/${num}/comments?per_page=100`, fetchFn).catch(() => []);
    const threads: ReviewThread[] = await collectThreads(cfg, repo, num, fetchFn).catch(() => []);
    out.push({ pr, reviews: Array.isArray(reviews) ? reviews : [], comments: Array.isArray(comments) ? comments : [], threads });
  }
  return out;
}

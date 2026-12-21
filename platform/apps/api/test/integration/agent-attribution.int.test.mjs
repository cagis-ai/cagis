// Integration test — agent attribution end to end against the REAL app (createApp) + Postgres.
// The agent id an endpoint adapter reports (`source`, or `agent` on the DLP / injection ingests) is
// normalised to the closed AGENT_IDS vocabulary and recorded on: the chained audit row (approvals.source),
// the session attestation, DLP detections and security findings (their own `agent` column — `source` /
// `surface` there stay the surface). It is attribution only: it never changes a decision, mixed-agent rows
// keep the tamper-evident chain verifiable, and GET /approvals?source= is an allow-listed, org-scoped filter.
//
// Run: from platform/apps/api, app built (npx tsc) + test DB up —
//   TEST_DATABASE_URL=<postgres url> CAGIS_DEV=1 node --test test/integration/agent-attribution.int.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { startTestApp, seedOrgAdmin, token, api } from "../helpers/harness.mjs";

let ctx;
before(async () => { ctx = await startTestApp(); });
after(async () => { await ctx?.close(); });

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const q = (sql, replacements = {}) => ctx.seq.query(sql, { replacements, type: "SELECT" });

// Pin every capability ON at the TENANT level: an explicit tenant override beats any default package that a
// concurrently running suite (packages.int) may set, so these tests never see gating/dlp/inventory turned off.
async function pinCaps(orgId) {
  await ctx.seq.query("UPDATE orgs SET capabilities = CAST(:c AS jsonb) WHERE id = :o", {
    replacements: { c: JSON.stringify({ gate: true, dlp: true, audit: true, inventory: true }), o: orgId },
  });
}

// A provisioned agent seat with a KNOWN raw token (the hook-facing endpoints authenticate with it).
async function seedAgent(orgId, key) {
  const id = randomUUID();
  const raw = "cagis_" + randomBytes(24).toString("hex");
  await ctx.seq.query(
    "INSERT INTO users (id,username,email,role,org_id,api_token_hash,created_at) VALUES (:id,:u,:e,'member',:o,:h,now())",
    { replacements: { id, u: key, e: `${key}-${randomBytes(3).toString("hex")}@int.test`, o: orgId, h: sha256(raw) } },
  );
  return { id, username: key, agentToken: raw, jwt: token(ctx, { userId: id, orgId, role: "member", username: key }) };
}

const agentPost = (path, agentToken, body) =>
  fetch(ctx.url + path, {
    method: "POST",
    headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

// The gate's audit/attestation/DLP writes are fire-and-forget (no added decision latency), so poll for them.
async function waitFor(check, what) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

// One org whose agent made gate calls as several agents (incl. alias/case, garbage, and an old plugin with
// no source). Seeded once, shared by the tests below.
const MIXED = [
  { tag: "codex", source: "codex", want: "codex" },
  { tag: "cursor", source: "cursor", want: "cursor" },
  { tag: "cursor-alias", source: "  Cursor-Agent ", want: "cursor" },
  { tag: "garbage", source: "definitely-not-an-agent", want: "other" },
  { tag: "missing", source: undefined, want: "claude-code" },
];
let mixedOnce;
function mixedOrg() {
  mixedOnce ||= (async () => {
    const org = await seedOrgAdmin(ctx);
    await pinCaps(org.orgId);
    const agent = await seedAgent(org.orgId, "dev");
    const run = randomBytes(4).toString("hex");
    const decisions = {};
    for (const m of MIXED) {
      const body = { toolName: "Bash", subject: `echo ${m.tag}-${run}`, risk: "low", sessionId: `sess-${m.tag}-${run}`, cwd: "/work" };
      if (m.source !== undefined) body.source = m.source;
      const res = await agentPost("/v1/policy/evaluate", agent.agentToken, body);
      assert.equal(res.status, 201, `evaluate accepted for ${m.tag}`);
      decisions[m.tag] = res.body.decision;
    }
    await waitFor(async () => (await q("SELECT count(*)::int n FROM approvals WHERE org_id=:o", { o: org.orgId }))[0].n === MIXED.length, "all audit rows");
    return { ...org, agent, run, decisions };
  })();
  return mixedOnce;
}

test("evaluate records the normalised agent on each chained audit row (codex / cursor / alias / garbage → other / missing → claude-code)", async () => {
  const { orgId, run } = await mixedOrg();
  const rows = await q("SELECT source, subject, seq, row_hash FROM approvals WHERE org_id=:o", { o: orgId });
  for (const m of MIXED) {
    const row = rows.find((r) => r.subject === `echo ${m.tag}-${run}`);
    assert.ok(row, `row for ${m.tag}`);
    assert.equal(row.source, m.want, `${m.tag} → ${m.want}`);
    assert.ok(row.seq && row.row_hash, `${m.tag} row is chained`);
  }
});

test("the agent id never changes the decision", async () => {
  const { decisions } = await mixedOrg();
  assert.equal(new Set(Object.values(decisions)).size, 1, `identical requests got ${JSON.stringify(decisions)}`);
});

test("evaluate enrolls the session with the normalised agent (agent_sessions.source)", async () => {
  const { orgId, run } = await mixedOrg();
  for (const m of MIXED) {
    const sid = `sess-${m.tag}-${run}`;
    const [s] = await waitFor(async () => {
      const r = await q("SELECT source, decision_count FROM agent_sessions WHERE org_id=:o AND session_id=:s", { o: orgId, s: sid });
      return r.length ? r : null;
    }, `session ${m.tag}`);
    assert.equal(s.source, m.want, `session for ${m.tag}`);
  }
});

test("mixed-agent rows keep GET /approvals/verify green (the agent id is ordinary chained content)", async () => {
  const { adminToken } = await mixedOrg();
  const v = await api(ctx, "/approvals/verify", { token: adminToken });
  assert.equal(v.status, 200);
  assert.equal(v.body.ok, true, JSON.stringify(v.body));
  assert.equal(v.body.chained, MIXED.length);
});

test("GET /approvals?source= filters rows AND the tab counts; aliases and case are accepted", async () => {
  const { adminToken } = await mixedOrg();
  const all = await api(ctx, "/approvals", { token: adminToken });
  assert.equal(all.body.total, MIXED.length);

  const cursor = await api(ctx, "/approvals?source=cursor", { token: adminToken });
  assert.equal(cursor.status, 200);
  assert.equal(cursor.body.total, 2, "cursor + the alias-reported cursor row");
  assert.ok(cursor.body.rows.every((r) => r.source === "cursor"));
  const c = cursor.body.counts;
  assert.equal(c.all, 2, "the counts honour the agent filter");
  assert.equal(c.allow + c.deny + c.ask, 2);

  const alias = await api(ctx, "/approvals?source=Cursor-Agent", { token: adminToken });
  assert.equal(alias.body.total, 2, "an alias filter resolves to the canonical id");

  const claude = await api(ctx, "/approvals?source=CLAUDE", { token: adminToken });
  assert.equal(claude.body.total, 1);
  assert.equal(claude.body.rows[0].source, "claude-code");

  const other = await api(ctx, "/approvals?source=other", { token: adminToken });
  assert.equal(other.body.total, 1);
  assert.equal(other.body.rows[0].source, "other");

  const combined = await api(ctx, "/approvals?source=codex&tool=Bash&status=" + (all.body.rows[0].status), { token: adminToken });
  assert.equal(combined.body.total, 1, "the agent filter ANDs with the other filters");
});

test("GET /approvals?source=<unknown> → 400 with an actionable message listing the valid ids", async () => {
  const { adminToken } = await mixedOrg();
  for (const bad of ["bogus", "opencode", "source=codex", "codex,cursor"]) {
    const r = await api(ctx, `/approvals?source=${encodeURIComponent(bad)}`, { token: adminToken });
    assert.equal(r.status, 400, bad);
    assert.equal(r.body.code, "invalid_source");
    assert.match(r.body.message, /claude-code, codex, cursor/);
    assert.ok(r.body.validSources.includes("mcp-gateway"));
  }
  const repeated = await api(ctx, "/approvals?source=codex&source=cursor", { token: adminToken });
  assert.equal(repeated.status, 400, "a repeated parameter is rejected, not guessed");
  const empty = await api(ctx, "/approvals?source=", { token: adminToken });
  assert.equal(empty.status, 200);
  assert.equal(empty.body.total, MIXED.length, "an empty filter means every agent");
});

test("the agent filter stays org-scoped and members stay pinned to their own rows", async () => {
  const { orgId, agent } = await mixedOrg();
  const otherOrg = await seedOrgAdmin(ctx);
  const leak = await api(ctx, "/approvals?source=codex", { token: otherOrg.adminToken });
  assert.equal(leak.status, 200);
  assert.equal(leak.body.total, 0, "another tenant never sees this org's codex rows");
  const otherVerify = await api(ctx, "/approvals/verify", { token: otherOrg.adminToken });
  assert.equal(otherVerify.body.chained, 0);

  const own = await api(ctx, "/approvals?source=codex", { token: agent.jwt });
  assert.equal(own.status, 200);
  assert.equal(own.body.total, 1, "the member sees their own codex row");
  const bystander = await seedAgent(orgId, "bystander");
  const none = await api(ctx, "/approvals?source=codex", { token: bystander.jwt });
  assert.equal(none.body.total, 0, "a different member of the same org sees none of them");
  const memberBad = await api(ctx, "/approvals?source=bogus", { token: agent.jwt });
  assert.equal(memberBad.status, 400);
});

test("claude-code filter also matches legacy rows that recorded no source", async () => {
  const org = await seedOrgAdmin(ctx);
  await ctx.seq.query("INSERT INTO approvals (id,org_id,tool_name,status,subject,created_at) VALUES (:id,:o,'Read','allow','legacy',now())",
    { replacements: { id: "ap_legacy_" + randomBytes(6).toString("hex"), o: org.orgId } });
  await ctx.seq.query("INSERT INTO approvals (id,org_id,source,tool_name,status,subject,created_at) VALUES (:id,:o,'codex','Read','allow','new',now())",
    { replacements: { id: "ap_codex_" + randomBytes(6).toString("hex"), o: org.orgId } });
  const r = await api(ctx, "/approvals?source=claude-code", { token: org.adminToken });
  assert.equal(r.body.total, 1);
  assert.equal(r.body.rows[0].subject, "legacy");
  assert.equal(r.body.counts.all, 1);
});

test("source=other also reaches legacy free-text rows; the per-agent filters partition the log", async () => {
  // The removed /v1/approvals endpoint stored the client's raw `source` (unchained rows), so legacy rows can
  // hold values outside the vocabulary. `other` is "anything unrecognised", so it must include them.
  const org = await seedOrgAdmin(ctx);
  const legacy = [["opencode", "a"], ["Codex", "b"], ["x".repeat(80), "c"], [null, "d"], ["codex", "e"], ["other", "f"], ["mcp-gateway", "g"]];
  for (const [source, subject] of legacy) {
    await ctx.seq.query("INSERT INTO approvals (id,org_id,source,tool_name,status,subject,created_at) VALUES (:id,:o,:s,'Bash','allow',:subj,now())",
      { replacements: { id: "ap_leg_" + randomBytes(6).toString("hex"), o: org.orgId, s: source, subj: subject } });
  }
  const other = await api(ctx, "/approvals?source=other&pageSize=100", { token: org.adminToken });
  assert.equal(other.status, 200);
  assert.deepEqual(other.body.rows.map((r) => r.subject).sort(), ["a", "b", "c", "f"], "free text, a non-canonical case, an oversized value and the literal 'other'");
  assert.equal(other.body.counts.all, 4);

  // Every row lands in exactly one bucket: the filtered totals add up to the unfiltered total.
  const all = await api(ctx, "/approvals", { token: org.adminToken });
  assert.equal(all.body.total, legacy.length);
  const ids = (await api(ctx, "/approvals?source=bogus", { token: org.adminToken })).body.validSources; // every agent id
  let sum = 0;
  for (const id of ids) sum += (await api(ctx, `/approvals?source=${id}`, { token: org.adminToken })).body.total;
  assert.equal(sum, legacy.length);
});

test("evaluate DLP rows carry the call's agent in `agent`; `source` stays the tool surface", async () => {
  const org = await seedOrgAdmin(ctx);
  await pinCaps(org.orgId);
  const a = await seedAgent(org.orgId, "dlpdev");
  const res = await agentPost("/v1/policy/evaluate", a.agentToken, {
    source: "codex", toolName: "Bash", subject: "deploy", risk: "low", dlp: [{ detector: "aws_key", category: "secret", count: 1 }],
  });
  assert.equal(res.status, 201);
  assert.equal(res.body.decision === "allow", false, "a secret never auto-allows");
  const [row] = await waitFor(async () => {
    const r = await q("SELECT source, agent, action FROM detections WHERE org_id=:o", { o: org.orgId });
    return r.length ? r : null;
  }, "evaluate DLP row");
  assert.equal(row.agent, "codex");
  assert.equal(row.source, "Bash");
});

test("evaluate DLP rows clamp a hostile count instead of overflowing the int column (the row is not lost)", async () => {
  const org = await seedOrgAdmin(ctx);
  await pinCaps(org.orgId);
  const a = await seedAgent(org.orgId, "countdev");
  const res = await agentPost("/v1/policy/evaluate", a.agentToken, {
    source: "codex", toolName: "Bash", subject: "ls", risk: "low", dlp: [{ detector: "email", category: "pii", count: 1e12 }],
  });
  assert.equal(res.status, 201);
  const [row] = await waitFor(async () => {
    const r = await q("SELECT detector, count, agent FROM detections WHERE org_id=:o", { o: org.orgId });
    return r.length ? r : null;
  }, "the clamped evaluate DLP row");
  assert.deepEqual({ ...row }, { detector: "email", count: 1_000_000, agent: "codex" });
});

test("/v1/dlp/event stores the agent from the new `agent` field; `source` stays the surface; missing → claude-code", async () => {
  const org = await seedOrgAdmin(ctx);
  await pinCaps(org.orgId);
  const a = await seedAgent(org.orgId, "promptdev");
  const r1 = await agentPost("/v1/dlp/event", a.agentToken, { source: "output", agent: "Gemini", action: "logged", dlp: [{ detector: "email", count: 2 }] });
  assert.equal(r1.status, 201);
  assert.equal(r1.body.recorded, 1);
  const r2 = await agentPost("/v1/dlp/event", a.agentToken, { source: "codex", dlp: [{ detector: "aws_key", count: 1 }] });
  assert.equal(r2.body.recorded, 1);

  const list = await api(ctx, "/detections?pageSize=100", { token: org.adminToken });
  assert.equal(list.status, 200);
  const email = list.body.rows.find((r) => r.detector === "email");
  const aws = list.body.rows.find((r) => r.detector === "aws_key");
  assert.equal(email.agent, "gemini-cli");
  assert.equal(email.source, "output");
  assert.equal(aws.agent, "claude-code", "an old plugin sends no agent");
  assert.equal(aws.source, "codex", "the surface field is never read as the agent");
});

test("/v1/security/injection stores the normalised agent on the finding", async () => {
  const org = await seedOrgAdmin(ctx);
  await pinCaps(org.orgId);
  const a = await seedAgent(org.orgId, "injdev");
  const r = await agentPost("/v1/security/injection", a.agentToken, { surface: "prompt", agent: "agy", findings: [{ id: "injection.instruction_override", severity: "high", count: 1 }] });
  assert.equal(r.status, 201);
  assert.equal(r.body.recorded, 1);
  const f = await api(ctx, "/security/findings", { token: org.adminToken });
  assert.equal(f.status, 200);
  assert.equal(f.body.rows.length, 1);
  assert.equal(f.body.rows[0].agent, "antigravity");
  assert.equal(f.body.rows[0].surface, "prompt");
});

test("beacon / asset-usage / tool-outcome store the normalised agent from the body", async () => {
  const org = await seedOrgAdmin(ctx);
  await pinCaps(org.orgId);
  const a = await seedAgent(org.orgId, "beacondev");
  const sid = "beacon-" + randomBytes(4).toString("hex");
  assert.equal((await agentPost("/v1/session/beacon", a.agentToken, { sessionId: sid, source: "Cline", cwd: "/w", hookVersion: "2.2.0" })).status, 201);
  assert.equal((await agentPost("/v1/asset-usage", a.agentToken, { kind: "skill", name: "pdf", source: "kiro-cli", sessionId: sid })).body.ok, true);
  assert.equal((await agentPost("/v1/tool-outcome", a.agentToken, { toolName: "Bash", outcome: "error", source: "nonsense", sessionId: sid })).body.ok, true);
  assert.equal((await agentPost("/v1/asset-usage", a.agentToken, { kind: "mcp", name: "github", sessionId: sid })).body.ok, true);

  const [sess] = await q("SELECT source FROM agent_sessions WHERE org_id=:o AND session_id=:s", { o: org.orgId, s: sid });
  assert.equal(sess.source, "cline");
  const usage = await q("SELECT name, source FROM asset_usage_events WHERE org_id=:o ORDER BY name", { o: org.orgId });
  assert.deepEqual(usage.map((u) => [u.name, u.source]), [["github", "claude-code"], ["pdf", "kiro"]]);
  const [out] = await q("SELECT source FROM tool_outcomes WHERE org_id=:o", { o: org.orgId });
  assert.equal(out.source, "other");
});

// Chain safety of the client strings the gate stores. A row hash is computed over the in-memory values and
// verify recomputes it over what Postgres returns, so a value Postgres changes on the way in reads back as
// tampering — and verify stops at the first break, so one hostile request would blind the org's chain.
// Two such values: half of an emoji (the 200-unit toolName cut can split a surrogate pair; a JSON body can
// also carry a lone surrogate) is stored as U+FFFD, and NUL cannot be stored in Postgres text at all.
test("client text that Postgres would alter (emoji cut at 200, lone surrogates, NUL, numeric risk) keeps /approvals/verify green", async () => {
  const org = await seedOrgAdmin(ctx);
  await pinCaps(org.orgId);
  // Default allow, so the DLP secret below escalates allow → ask and its (client-named) detector is quoted
  // in the chained reason.
  await ctx.seq.query("UPDATE orgs SET default_effect='allow' WHERE id=:o", { replacements: { o: org.orgId } });
  const a = await seedAgent(org.orgId, "textdev");
  const bodies = [
    { source: "codex", toolName: "Bash", subject: "ls", risk: "low" }, // an ordinary row first
    { source: "codex", toolName: "A".repeat(199) + "\u{1F600}x", subject: "emoji at the cut", risk: "low" },
    { source: "codex", toolName: "Bash\u0000x", subject: "nul \u0000 and a lone \uD83D surrogate", risk: 5 },
    { source: "codex", toolName: "Read", subject: "secret here", risk: "low", dlp: [{ detector: "aws\u0000key", category: "secret", count: 1 }] },
  ];
  for (const body of bodies) {
    const res = await agentPost("/v1/policy/evaluate", a.agentToken, body);
    assert.equal(res.status, 201, JSON.stringify(res.body));
  }
  await waitFor(async () => (await q("SELECT count(*)::int n FROM approvals WHERE org_id=:o AND seq IS NOT NULL", { o: org.orgId }))[0].n === bodies.length, "all chained rows");

  const v = await api(ctx, "/approvals/verify", { token: org.adminToken });
  assert.equal(v.status, 200);
  assert.equal(v.body.ok, true, JSON.stringify(v.body));
  assert.equal(v.body.chained, bodies.length);

  // The audit writes are fire-and-forget, so seq order need not match request order: find rows by subject.
  const rows = await q("SELECT subject, tool_name, risk, reason, status FROM approvals WHERE org_id=:o", { o: org.orgId });
  const bySubject = (prefix) => rows.find((r) => r.subject.startsWith(prefix));
  assert.equal(bySubject("emoji").tool_name, "A".repeat(199), "the half emoji is dropped at the cut");
  const nul = bySubject("nul");
  assert.equal(nul.tool_name, "Bash\uFFFDx");
  assert.equal(nul.subject, "nul \uFFFD and a lone \uFFFD surrogate");
  assert.equal(nul.risk, "5");
  const dlp = bySubject("secret");
  assert.equal(dlp.status, "ask");
  assert.match(dlp.reason, /aws\uFFFDkey/);
});

test("only the gateway-attested MCP gateway is filed under mcp-gateway; an agent token claiming it is 'other'", async () => {
  const saved = process.env.CAGIS_GATEWAY_SECRET;
  const gw = "int-gw-attest-" + randomBytes(12).toString("hex");
  process.env.CAGIS_GATEWAY_SECRET = gw; // read per request by the API in this process
  try {
    const org = await seedOrgAdmin(ctx);
    await pinCaps(org.orgId);
    const a = await seedAgent(org.orgId, "gwdev");
    const post = (subject, headers = {}) => fetch(ctx.url + "/v1/policy/evaluate", {
      method: "POST",
      headers: { authorization: `Bearer ${a.agentToken}`, "content-type": "application/json", ...headers },
      body: JSON.stringify({ source: "mcp-gateway", toolName: "mcp:deploy", subject, risk: "low" }),
    }).then((r) => r.json().then((body) => ({ status: r.status, body })));
    const spoof = await post("claimed by a plain agent token");
    const real = await post("sent by the gateway", { "x-cagis-service": gw });
    assert.equal(spoof.status, 201);
    assert.equal(real.status, 201);
    assert.equal(spoof.body.decision, real.body.decision, "the label never changes the decision");
    await waitFor(async () => (await q("SELECT count(*)::int n FROM approvals WHERE org_id=:o", { o: org.orgId }))[0].n === 2, "both audit rows");
    const rows = await q("SELECT subject, source FROM approvals WHERE org_id=:o ORDER BY subject", { o: org.orgId });
    assert.deepEqual(rows.map((r) => [r.subject, r.source]), [["claimed by a plain agent token", "other"], ["sent by the gateway", "mcp-gateway"]]);
    const filtered = await api(ctx, "/approvals?source=mcp-gateway", { token: org.adminToken });
    assert.deepEqual(filtered.body.rows.map((r) => r.subject), ["sent by the gateway"]);
  } finally {
    if (saved === undefined) delete process.env.CAGIS_GATEWAY_SECRET; else process.env.CAGIS_GATEWAY_SECRET = saved;
  }
});

// Integration test — the Coach's recurring-task → skill draft (GET /recommendations/skill-draft).
// This is the ONE content-reading signal, and it is explicit + self-scoped: it reads the user's OWN
// recent redacted transcript prompts, clusters them in-process (no LLM, no external calls), and drafts a
// candidate SKILL.md for a task they repeat. Never cross-user; forensics-gated by whether bodies exist.
//
// Run: from platform/apps/api, app built + test DB up —
//   TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis node --test test/integration/skill-draft.int.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { startTestApp, seedOrgAdmin, api, token } from "../helpers/harness.mjs";

const require = createRequire(import.meta.url);
const API_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { SkillDraftService } = require(join(API_DIR, "dist", "recommendations", "skill-draft.service.js"));
const { DlpService } = require(join(API_DIR, "dist", "dlp", "dlp.service.js"));

let ctx, svc, dlp;
before(async () => { ctx = await startTestApp(); svc = ctx.app.get(SkillDraftService); dlp = ctx.app.get(DlpService); });
after(async () => { await ctx?.close(); });

async function member(orgId, key) {
  const id = randomUUID();
  const username = key; // bodies are keyed by username (see AuditBody.userEmail = agent.username)
  const email = `${key}-${randomBytes(3).toString("hex")}@int.test`;
  await ctx.seq.query("INSERT INTO users (id,username,email,role,org_id,created_at) VALUES (:id,:u,:e,'member',:o,now())",
    { replacements: { id, u: username, e: email, o: orgId } });
  return { id, email, username };
}
// Store a redacted transcript prompt for a user (the real forensic path — encrypts + redacts).
async function prompt(orgId, user, text) {
  await dlp.storeBody(orgId, user.username, "transcript:request", text, [], [], 30, `${randomUUID()}`, `sess-${randomBytes(2).toString("hex")}`);
}

test("detects a repeated task and drafts a SKILL.md from the user's own prompts", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const dave = await member(orgId, "dave");
  // dave asks for a weekly sales report 4 different ways, plus 2 unrelated one-offs.
  await prompt(orgId, dave, "Generate the weekly sales report from the postgres database and summarize the totals");
  await prompt(orgId, dave, "Create this week's sales report from our postgres database with the revenue totals");
  await prompt(orgId, dave, "Please build the weekly sales revenue report from postgres and give me the totals");
  await prompt(orgId, dave, "Make the weekly sales report from the database, summarize revenue totals for the week");
  await prompt(orgId, dave, "Refactor the auth module to use the new token guard");
  await prompt(orgId, dave, "What does this stack trace mean?");

  const d = await svc.draftForUser(orgId, dave.id, 30);
  assert.equal(d.detected, true, "detects the recurring task");
  assert.ok(d.task.count >= 3, "counts the cluster size");
  assert.ok(/sales|report|weekly/.test(d.task.label.toLowerCase()), "labels it from the shared keywords");
  assert.ok(d.draft, "returns a draft");
  assert.match(d.draft.slug, /^[a-z0-9-]+$/, "slug is a valid skill dir name");
  assert.ok(d.draft.name && d.draft.description && d.draft.body, "SKILL.md has name + description + body");
  assert.match(d.draft.body, /name:/, "body is SKILL.md frontmatter + markdown");
  assert.match(d.draft.body, /description:/);
});

test("no recurring task → detected:false; no transcripts → detected:false (nothing to draft)", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const a = await member(orgId, "a");
  // all different, no cluster >= 3
  await prompt(orgId, a, "refactor the billing service");
  await prompt(orgId, a, "explain this SQL query plan");
  await prompt(orgId, a, "write a bash script to rotate logs");
  const none = await svc.draftForUser(orgId, a.id, 30);
  assert.equal(none.detected, false, "no cluster → not detected");

  const b = await member(orgId, "b"); // has no transcripts at all
  const empty = await svc.draftForUser(orgId, b.id, 30);
  assert.equal(empty.detected, false);
  assert.equal(empty.reason, "no-transcripts");
});

test("self-scoped over HTTP; tenant-isolated; junk user fails safe", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const dave = await member(orgId, "dave");
  for (let i = 0; i < 4; i++) await prompt(orgId, dave, "deploy the api service to staging and run the smoke tests");
  const res = await api(ctx, `/recommendations/skill-draft`, { token: token(ctx, { userId: dave.id, orgId, role: "member", username: "dave" }) });
  assert.equal(res.status, 200);
  assert.equal(res.body.detected, true);

  // another org's user with the same prompts must not surface in this org
  const other = await seedOrgAdmin(ctx);
  const out = await member(other.orgId, "dave"); // same username, different org
  for (let i = 0; i < 4; i++) await prompt(other.orgId, out, "totally different secret task about widgets");
  const iso = await svc.draftForUser(orgId, dave.id, 30);
  assert.ok(!/widget/.test(JSON.stringify(iso)), "no cross-org prompt leakage");

  const junk = await svc.draftForUser(orgId, "not-a-uuid", 30);
  assert.equal(junk.detected, false);
});

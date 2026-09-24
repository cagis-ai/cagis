// Unit tests for the Phase 3 surfacing builders (dist/quality/quality.service.js) — pure transforms with
// no I/O: buildLeaderboard (per-user vs per-team rollup, worst-first, 0-100 clean-session score) and
// buildNudges (the deterministic Coach rules). These are the heart of the team-lead + Coach views.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildLeaderboard, buildNudges } from "../dist/quality/quality.service.js";

const rows = [
  { userId: "u1", username: "alice", email: "alice@x.test", teamId: "t1", teamName: "Core", sessions: 10, clean: 9, denials: 1, errors: 0 },
  { userId: "u2", username: "bob", email: "bob@x.test", teamId: "t1", teamName: "Core", sessions: 8, clean: 2, denials: 6, errors: 5 },
  { userId: "u3", username: "cy", email: "cy@x.test", teamId: null, teamName: null, sessions: 4, clean: 4, denials: 0, errors: 0 },
];

test("buildLeaderboard(user): 0-100 clean-session score, worst first, no-team labelled", () => {
  const out = buildLeaderboard(rows, "user");
  assert.equal(out.length, 3);
  assert.equal(out[0].label, "bob");           // worst (2/8 = 25) first
  assert.equal(out[0].score, 25);
  assert.equal(out[0].avgDenials, 0.75);
  assert.equal(out[0].avgErrors, 0.63);
  assert.equal(out[2].label, "cy");            // best (4/4 = 100) last
  assert.equal(out[2].score, 100);
  assert.equal(out[2].team, null);
  assert.equal(out[0].email, "bob@x.test", "user rows carry email (to drill into that developer's sessions)");
});

test("buildLeaderboard(team): sums members, one row per team, No-team bucket", () => {
  const out = buildLeaderboard(rows, "team");
  const core = out.find((r) => r.label === "Core");
  const none = out.find((r) => r.label === "No team");
  assert.equal(core.members, 2);
  assert.equal(core.sessions, 18);
  assert.equal(core.cleanSessions, 11);
  assert.equal(core.score, 61);                // 11/18 → 61
  assert.equal(none.members, 1);
  assert.equal(none.score, 100);
  assert.equal(out[0].label, "Core");          // worst team first
});

test("buildLeaderboard: a subject with no sessions scores null (never a misleading 0) and sorts last", () => {
  const out = buildLeaderboard([{ userId: "z", username: "zed", sessions: 0, clean: 0, denials: 0, errors: 0 }, rows[1]], "user");
  assert.equal(out[0].label, "bob");           // 25 first
  assert.equal(out[1].label, "zed");
  assert.equal(out[1].score, null);
  assert.equal(out[1].avgErrors, 0);
});

test("buildNudges: tool-error and denial nudges fire past their thresholds", () => {
  const n = buildNudges({ sessions: 8, score: 25, avgDenials: 0.75, avgErrors: 0.63, aiQuality: null });
  const ids = n.map((x) => x.id);
  assert.ok(ids.includes("tool-errors"));
  assert.ok(ids.includes("gate-denials"));
  assert.ok(n.every((x) => ["info", "warn", "good"].includes(x.severity)));
});

test("buildNudges: low AI-judged quality surfaces its own nudge", () => {
  const n = buildNudges({ sessions: 6, score: 80, avgDenials: 0, avgErrors: 0, aiQuality: 40 });
  assert.ok(n.some((x) => x.id === "ai-quality" && x.severity === "warn"));
});

test("buildNudges: clean operator gets positive reinforcement; no activity is its own state", () => {
  const good = buildNudges({ sessions: 10, score: 100, avgDenials: 0, avgErrors: 0, aiQuality: null });
  assert.equal(good[0].id, "clean");
  assert.equal(good[0].severity, "good");

  const idle = buildNudges({ sessions: 0, score: null, avgDenials: 0, avgErrors: 0, aiQuality: null });
  assert.equal(idle.length, 1);
  assert.equal(idle[0].id, "no-activity");
});

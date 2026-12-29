// notices.mjs — the governance notices a `cagis install` nobody watched leaves for the next SessionStart: what is
// kept (valid, bounded, 0600), what is shown (only what is still true), and that nothing here ever throws.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, existsSync, statSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tempHomes } from "./fixtures/temp-homes.mjs";
import { noticesFile, saveNotices, readNotices, pendingNoticeText, clearNotices } from "./notices.mjs";

const newHome = tempHomes("cagis-notices-");
const asRoot = typeof process.getuid === "function" && process.getuid() === 0;

test("saveNotices keeps only well-formed notices (trimmed, bounded), 0600; [] or nothing valid removes the file", () => {
  const home = newHome();
  saveNotices(home, [
    { agent: "codex", kind: "needs-trust", text: "  trust them  " },
    { agent: "Codex", kind: "needs-trust", text: "bad id" },
    { agent: "codex", kind: "other", text: "bad kind" },
    { agent: "codex", kind: "failed", text: "   " },
    { agent: "codex", kind: "failed", text: 7 },
    null,
    "x",
    { agent: "devin", kind: "failed", text: "y".repeat(2000) },
  ]);
  const kept = readNotices(home);
  assert.deepEqual(kept.map((n) => [n.agent, n.kind, n.text.length]), [["codex", "needs-trust", 10], ["devin", "failed", 600]]);
  assert.equal(kept[0].text, "trust them");
  if (process.platform !== "win32") assert.equal(statSync(noticesFile(home)).mode & 0o777, 0o600);
  saveNotices(home, Array.from({ length: 30 }, (_, i) => ({ agent: "codex", kind: "failed", text: `n${i}` })));
  assert.equal(readNotices(home).length, 20, "at most 20");
  saveNotices(home, [{ agent: "x", kind: "nope", text: "t" }]);
  assert.equal(existsSync(noticesFile(home)), false, "nothing valid: no file");
  saveNotices(home, "not a list");
  assert.equal(existsSync(noticesFile(home)), false);
  clearNotices(home); // nothing there: still fine
});

test("readNotices: a missing, corrupt or non-list file is no notice", () => {
  const home = newHome();
  assert.deepEqual(readNotices(home), []);
  mkdirSync(join(home, ".cagis"), { recursive: true });
  writeFileSync(noticesFile(home), "{ not json");
  assert.deepEqual(readNotices(home), []);
  writeFileSync(noticesFile(home), JSON.stringify({ agent: "codex" }));
  assert.deepEqual(readNotices(home), []);
});

test("saveNotices never throws when ~/.cagis cannot be written (the notice is lost, the install goes on)", { skip: asRoot || process.platform === "win32" }, () => {
  const home = newHome();
  mkdirSync(join(home, ".cagis"), { recursive: true });
  chmodSync(join(home, ".cagis"), 0o500);
  try {
    saveNotices(home, [{ agent: "codex", kind: "failed", text: "t" }]);
    assert.equal(existsSync(noticesFile(home)), false);
  } finally { chmodSync(join(home, ".cagis"), 0o700); }
});

test("pendingNoticeText: still-true notices only (needs-trust / failed while the agent is installed and ungoverned), deduplicated; reads only", () => {
  const home = newHome();
  const agent = (detect) => ({ detect });
  const adapters = {
    codex: agent(() => ({ installed: true, governed: false })),
    devin: agent(() => ({ installed: true, governed: true })),
    kiro: agent(() => ({ installed: false, governed: false })),
    cline: agent(() => { throw new Error("boom"); }),
    cursor: agent(() => ({ installed: true, governed: true })),
  };
  saveNotices(home, [
    { agent: "codex", kind: "needs-trust", text: "Codex: trust." },
    { agent: "codex", kind: "needs-trust", text: "Codex: trust." },
    { agent: "devin", kind: "failed", text: "Devin failed (now governed)." },
    { agent: "kiro", kind: "failed", text: "Kiro failed (uninstalled since)." },
    { agent: "cline", kind: "failed", text: "Cline failed (detect threw)." },
    { agent: "cursor", kind: "kept-trusted", text: "Cursor: kept." },
    { agent: "unknown", kind: "failed", text: "Unknown agent." },
  ]);
  assert.equal(pendingNoticeText(home, adapters), "Codex: trust. Cline failed (detect threw). Cursor: kept.");
  assert.equal(existsSync(noticesFile(home)), true, "the caller clears once shown");
  assert.equal(pendingNoticeText(home, undefined), "", "no registry: nothing it can vouch for");
  clearNotices(home);
  assert.equal(existsSync(noticesFile(home)), false);
  assert.equal(pendingNoticeText(home, adapters), "");
});

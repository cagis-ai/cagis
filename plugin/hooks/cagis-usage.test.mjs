import { test } from "node:test";
import assert from "node:assert/strict";
import { assetOf } from "./cagis-usage.mjs";

test("assetOf: Skill → skill name from input.skill", () => {
  assert.deepEqual(assetOf("Skill", { skill: "pptx", args: "make a deck" }), { kind: "skill", name: "pptx" });
  assert.deepEqual(assetOf("Skill", { name: "docx" }), { kind: "skill", name: "docx" });
  assert.equal(assetOf("Skill", {}), null, "no skill name → null (don't record a blank)");
});

test("assetOf: Task → subagent_type", () => {
  assert.deepEqual(assetOf("Task", { subagent_type: "Explore", description: "search" }), { kind: "subagent", name: "Explore" });
  assert.equal(assetOf("Task", { description: "no type" }), null);
});

test("assetOf: mcp__<server>__<tool> → server (plugin/MCP), underscores in tool preserved", () => {
  assert.deepEqual(assetOf("mcp__github__create_pr", {}), { kind: "mcp", name: "github" });
  assert.deepEqual(assetOf("mcp__slack-mcp__send_message", {}), { kind: "mcp", name: "slack-mcp" });
  assert.deepEqual(assetOf("mcp__473b4a39-8061__get_context", {}), { kind: "mcp", name: "473b4a39-8061" });
});

test("assetOf: ordinary tools → null (never recorded)", () => {
  for (const t of ["Bash", "Read", "Edit", "Write", "WebFetch", "Grep", "Glob", "", null, undefined]) {
    assert.equal(assetOf(t, { command: "ls" }), null, `${t} should not be a usage signal`);
  }
});

test("assetOf: names are clamped to 200 chars (metadata bound)", () => {
  const long = "x".repeat(500);
  assert.equal(assetOf("Skill", { skill: long }).name.length, 200);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { compileCustomThreats, scanCustomThreats } from "../dist/dlp/threats.js";

test("custom threat rule matches its command (raw + de-obfuscated) and misses safe input", () => {
  const c = compileCustomThreats([{ id: "ct_x", category: "custom", severity: "high", pattern: "internal-deploy-tool" }]);
  assert.equal(c.length, 1);
  assert.equal(scanCustomThreats("run internal-deploy-tool --prod", c).length, 1);
  assert.equal(scanCustomThreats('run internal"-"deploy-tool', c).length, 1); // caught in the de-obfuscated view
  assert.equal(scanCustomThreats("ls -la", c).length, 0);
  assert.deepEqual(scanCustomThreats("internal-deploy-tool", c)[0], { id: "ct_x", category: "custom", severity: "high" });
});

test("compile is defensive: skips bad/oversized regex, strips /g, caps the count", () => {
  assert.equal(compileCustomThreats([{ id: "bad", category: "c", severity: "high", pattern: "(" }]).length, 0); // invalid regex skipped
  assert.equal(compileCustomThreats([{ id: "long", category: "c", severity: "high", pattern: "a".repeat(201) }]).length, 0); // > 200 chars skipped
  const many = Array.from({ length: 60 }, (_, i) => ({ id: "r" + i, category: "c", severity: "low", pattern: "x" + i }));
  assert.equal(compileCustomThreats(many).length, 50); // capped at 50
  const g = compileCustomThreats([{ id: "g", category: "c", severity: "high", pattern: "abc", flags: "gi" }]);
  assert.ok(!g[0].rx.flags.includes("g")); // /g stripped — stateful lastIndex breaks .test()
});

test("severity falls back to medium for an unknown value; empty input is a no-op", () => {
  assert.equal(compileCustomThreats([{ id: "s", category: "c", severity: "bogus", pattern: "zzz" }])[0].severity, "medium");
  assert.equal(scanCustomThreats("anything", []).length, 0);
  assert.equal(compileCustomThreats(undefined).length, 0);
});

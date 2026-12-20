import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_IDS, AGENT_LABELS, DEFAULT_AGENT, agentLabel, isAgentId } from "../lib/agents";

// Pure-function specs for the agent label map (no browser, no server). They run in the Playwright suite
// because that is the web app's only test runner; nothing here touches a page.

// The API owns the closed agent vocabulary (AGENT_IDS in agent-source.ts). Parse it from the TS source
// (no build needed) so the dashboard's filter options and labels can't silently drift from what the API
// records and accepts as GET /approvals?source=<id> — an id missing here could never be filtered on.
const serverAgentIds = () => {
  const text = readFileSync(join(__dirname, "../../api/src/common/agent-source.ts"), "utf8");
  const m = text.match(/export const AGENT_IDS\s*=\s*\[([\s\S]*?)\]\s*as const/);
  expect(m, "AGENT_IDS array literal not found in agent-source.ts").toBeTruthy();
  return [...m![1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
};

test.describe("agent label map", () => {
  test("lists exactly the API's agent ids, in the API's order", () => {
    const ids = serverAgentIds();
    expect(ids.length).toBeGreaterThanOrEqual(15);
    expect(AGENT_IDS).toEqual(ids);
    expect(isAgentId(DEFAULT_AGENT)).toBe(true);
  });

  test("every id has a non-empty, distinct label", () => {
    const labels = AGENT_IDS.map((id) => AGENT_LABELS[id]);
    expect(labels.every((l) => typeof l === "string" && l.trim().length > 0)).toBe(true);
    expect(new Set(labels).size).toBe(labels.length);
    expect(agentLabel("claude-code")).toBe("Claude Code");
    expect(agentLabel("copilot")).toBe("GitHub Copilot");
    expect(agentLabel("windsurf")).toBe("Windsurf (Cascade)");
    expect(agentLabel("mcp-gateway")).toBe("MCP gateway");
    expect(agentLabel("other")).toBe("Other");
  });

  test("an unknown id falls back to the raw string, trimmed and bounded", () => {
    expect(agentLabel("acme-agent")).toBe("acme-agent");
    expect(agentLabel("  acme-agent  ")).toBe("acme-agent");
    expect(agentLabel("Cursor")).toBe("Cursor");          // ids are lower-case; a stray case is shown raw
    expect(agentLabel("Sécurité 安全")).toBe("Sécurité 安全");
    const long = "x".repeat(500);
    const shown = agentLabel(long);
    expect(shown.length).toBe(65);                        // 64 chars + an ellipsis
    expect(shown.endsWith("…")).toBe(true);
    expect(agentLabel("y".repeat(64))).toBe("y".repeat(64)); // exactly at the bound: unchanged
  });

  test("Object.prototype keys are never treated as agent ids", () => {
    for (const k of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      expect(isAgentId(k)).toBe(false);
      expect(agentLabel(k)).toBe(k);
    }
  });

  test("missing or non-string values give an empty label for the caller's placeholder", () => {
    for (const v of [undefined, null, "", "   ", 0, 42, true, {}, ["codex"]]) {
      expect(agentLabel(v)).toBe("");
      expect(isAgentId(v)).toBe(false);
    }
  });
});

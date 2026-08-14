#!/usr/bin/env node
// Reins MCP server — exposes one tool, `ask_human`, so an AI coding agent can ask
// YOU a free-form question and block for your typed answer (a desktop prompt first, then
// your Slack via the Reins platform). Zero dependencies — speaks MCP's newline-delimited
// JSON-RPC over stdio directly.
//
// Configure in Claude Code / Cursor / etc. as an MCP server:
//   command: node   args: ["~/.aiactions/aireins-ask-mcp.mjs"]
//   env: { AIREINS_TOKEN: "<your agent token>", AIREINS_ASK_URL: "http://127.0.0.1:8091/v1/ask" }

import { createInterface } from "node:readline";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Config resolution order: env AIREINS_* (highest) -> ~/.aireins/config.json -> defaults.
function loadCfg() {
  try { return JSON.parse(readFileSync(join(homedir(), ".aireins", "config.json"), "utf8")) || {}; } catch { return {}; }
}
const CFG = loadCfg();
const CFG_BASE = String(CFG.apiBase || "").replace(/\/+$/, "");
const ASK_URL = process.env.AIREINS_ASK_URL || process.env.AIACTIONS_ASK_URL || (CFG_BASE && `${CFG_BASE}/v1/ask`) || "http://127.0.0.1:8091/v1/ask";
const TOKEN = process.env.AIREINS_TOKEN || process.env.AIACTIONS_TOKEN || process.env.AIREINS_BROKER_TOKEN || process.env.AIACTIONS_BROKER_TOKEN || CFG.token || "";
const LOCAL_PROMPT = (process.env.AIREINS_LOCAL_PROMPT || process.env.AIACTIONS_LOCAL_PROMPT || "dialog").toLowerCase();
const LOCAL_TIMEOUT_SEC = Number(process.env.AIREINS_LOCAL_TIMEOUT_SEC || process.env.AIACTIONS_LOCAL_TIMEOUT_SEC || 25);

function osStr(s) {
  return '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

// Ask locally first via a macOS dialog with a text field. Resolves the typed answer, or
// null to escalate (timed out / pressed "Send to Slack" / empty / non-macOS / disabled).
function askLocalDialog(question, context, timeoutSec) {
  return new Promise((resolve) => {
    if (process.platform !== "darwin" || LOCAL_PROMPT === "off") return resolve(null);
    const body = String((context ? context + "\n\n" : "") + question).slice(0, 800);
    const script = [
      `set r to display dialog ${osStr(body)} default answer "" with title "Reins — your agent asks" buttons {"Send to Slack", "Answer"} default button "Answer" with icon note giving up after ${timeoutSec}`,
      `if gave up of r is true then`,
      `  return "__ESCALATE__"`,
      `else if button returned of r is "Answer" then`,
      `  if (text returned of r) is "" then`,
      `    return "__ESCALATE__"`,
      `  else`,
      `    return "ANS:" & (text returned of r)`,
      `  end if`,
      `else`,
      `  return "__ESCALATE__"`,
      `end if`,
    ].join("\n");
    execFile("osascript", ["-e", script], { timeout: (timeoutSec + 10) * 1000 }, (err, stdout) => {
      if (err) return resolve(null);
      const out = String(stdout).trim();
      resolve(out.startsWith("ANS:") ? out.slice(4) : null);
    });
  });
}

const TOOL = {
  name: "ask_human",
  description:
    "Ask the human operator a free-form question and wait for their typed answer (a desktop prompt at their machine first, then their Slack if they're away). " +
    "Use this instead of guessing whenever you're blocked or uncertain: a judgment/architecture call, a choice between options, " +
    "a missing value (API key, env, business rule), ambiguous requirements, or anything you'd normally stop and ask a teammate. " +
    "Returns the human's answer as plain text. May take a while (they could be away) — that's expected.",
  inputSchema: {
    type: "object",
    properties: {
      question: { type: "string", description: "The question, in clear plain English." },
      context: { type: "string", description: "Optional short context: what you're doing and why you're asking." },
    },
    required: ["question"],
  },
};

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function escalateToSlack(question, context) {
  if (!TOKEN) return "Reins is not configured (no AIREINS_TOKEN). Set it in the MCP server env.";
  try {
    const res = await fetch(ASK_URL, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, "x-aiactions-token": TOKEN },
      body: JSON.stringify({ question, context, timeoutMs: 280000 }),
    });
    if (!res.ok) return `Reins request failed (HTTP ${res.status}).`;
    const data = await res.json();
    if (data.timedOut) return "No answer yet — the human didn't respond in time. Proceed with your best judgment or ask again.";
    if (!data.answer) return data.error || "No answer was returned.";
    return data.answer;
  } catch (e) {
    return `Reins unreachable (${e?.message || e}).`;
  }
}

// Local desktop dialog first; if unanswered (timeout / "Send to Slack"), escalate to Slack.
async function askHuman(question, context) {
  const local = await askLocalDialog(question, context, LOCAL_TIMEOUT_SEC);
  if (local && local.trim()) return local.trim();
  return escalateToSlack(question, context);
}

// Long-running stdio JSON-RPC loop. Wrapped in main() (guarded below) so the multi-call binary can
// run it as `aireins mcp` without a `node` subprocess; direct `node …` invocation is unchanged.
function main() {
  const rl = createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    line = line.trim();
    if (!line) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const { id, method, params } = msg;

    if (method === "initialize") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "aireins", version: "1.0.0" },
        },
      });
    } else if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: [TOOL] } });
    } else if (method === "tools/call") {
      if (params?.name !== "ask_human") {
        send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${params?.name}` } });
        return;
      }
      const args = params?.arguments || {};
      const text = await askHuman(String(args.question || "").trim(), args.context);
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
    } else if (method === "ping") {
      send({ jsonrpc: "2.0", id, result: {} });
    } else if (method && method.startsWith("notifications/")) {
      // notifications carry no id and need no response
    } else if (id !== undefined && id !== null) {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  });
}

const isMain = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main();
export { main };

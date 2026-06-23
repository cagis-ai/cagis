#!/usr/bin/env node
// Reins MCP gateway — a PUBLICLY-REACHABLE remote MCP server (Streamable HTTP) that an org adds
// as a custom connector in claude.ai / Cowork. It brings preventive governance to the hosted
// surfaces (which have NO client hook) for the tools that flow through it: every tool call is run
// through the org's Reins policy and, when the policy says "ask", a human approval (Slack).
//
// CONSTRAINT (see platform/docs/hosted-surface-governance.md): remote MCP tool calls are time-
// boxed (~60s claude.ai, ~4min Cowork). So we DON'T run the full 480s ladder here. Two modes:
//   AIREINS_GATE_MODE=fast (default) — block up to AIREINS_GATE_WINDOW_SEC (def 45) for approval;
//                                      on timeout return a "pending — approve in Slack & retry".
//   AIREINS_GATE_MODE=preapprove      — return immediately with status:pending + approval link;
//                                      a later retry of the same action proceeds once approved.
//
// Auth: each caller presents a bearer token (their Reins agent token via the connector's OAuth/
// header). The gateway uses it to call Reins, so policy + approval are per-user. Full OAuth
// dialog + SSE streaming + upstream-MCP proxy are production follow-ups; this MVP is request/
// response JSON over a single Streamable-HTTP endpoint. Zero dependencies (Node built-ins).
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

const PORT = Number(process.env.PORT || process.env.AIREINS_GATEWAY_PORT || 8092);
const REINS_BASE = String(process.env.AIREINS_API_BASE || "https://test-hrms.setupinsaudi.com/aireins/api").replace(/\/+$/, "");
const GATE_MODE = (process.env.AIREINS_GATE_MODE || "fast").toLowerCase();
const GATE_WINDOW_SEC = Math.min(Math.max(Number(process.env.AIREINS_GATE_WINDOW_SEC || 45), 5), 55); // keep < claude.ai ~60s wall
const PREAPPROVED = new Map(); // key `${token}:${action}` -> approvalId (preapprove mode, in-memory MVP)

const PROTOCOL_VERSION = "2024-11-05";
const TOOL = {
  name: "reins_governed_action",
  description:
    "Request a governed/sensitive org action through Reins. Reins evaluates your org's policy and " +
    "may require human approval (Slack) before it proceeds. Call this BEFORE doing anything sensitive " +
    "(deploys, data exports, spend, irreversible changes) so it can be approved & audited. Returns the decision.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", description: "Plain-English description of the action you want to take." },
      risk: { type: "string", enum: ["low", "medium", "high"], description: "Your risk estimate (optional; the server re-derives)." },
    },
    required: ["action"],
  },
};

function bearer(req) {
  const h = String(req.headers["authorization"] || req.headers["x-aiactions-token"] || "");
  const m = h.match(/^Bearer\s+(.+)$/i);
  return (m ? m[1] : h).trim();
}
function authHeaders(token) {
  return { "content-type": "application/json", authorization: `Bearer ${token}`, "x-aiactions-token": token };
}

async function reins(path, token, body, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(REINS_BASE + path, { method: "POST", headers: authHeaders(token), body: JSON.stringify(body), signal: ctrl.signal });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } finally {
    clearTimeout(t);
  }
}

// Run a governed action through Reins policy + (if needed) approval. Returns human-readable text.
async function governedAction(token, action, risk) {
  if (!token) return "Reins gateway: no credential presented — connect the Reins connector with your agent token.";
  const ev = await reins("/v1/policy/evaluate", token, { toolName: "mcp:reins_governed_action", subject: action, risk: risk || undefined });
  if (ev.status === 401) return "Reins gateway: your token was rejected (401). Regenerate it in the Reins dashboard.";
  const decision = ev.ok ? ev.data?.decision : null;
  if (decision === "allow") return `APPROVED by policy: "${action}" is permitted — proceed.`;
  if (decision === "deny") return `DENIED by policy: "${action}" is blocked by your org. Do not proceed.`;

  // decision === "ask" (or eval unreachable) → human approval, bounded by the hosted-surface timeout.
  const key = `${token.slice(-8)}:${action}`;
  if (GATE_MODE === "preapprove") {
    if (PREAPPROVED.get(key) === "approved") { PREAPPROVED.delete(key); return `APPROVED by human (pre-approved): "${action}" — proceed.`; }
    // fire-and-don't-wait: create the approval, return pending. A later retry settles it.
    reins("/v1/approvals", token, { source: "mcp-gateway", toolName: "mcp:reins_governed_action", summary: action, subject: action, risk: risk || "high", timeoutMs: 280000 })
      .then((r) => { if (r.ok && r.data?.decision === "allow") PREAPPROVED.set(key, "approved"); })
      .catch(() => {});
    return `PENDING approval: "${action}" needs human sign-off. Approve it in Slack, then call this tool again with the SAME action to proceed.`;
  }
  // fast mode: block a short window (< hosted timeout) for the approval.
  const r = await reins("/v1/approvals", token, { source: "mcp-gateway", toolName: "mcp:reins_governed_action", summary: action, subject: action, risk: risk || "high", timeoutMs: GATE_WINDOW_SEC * 1000 - 3000 }, GATE_WINDOW_SEC * 1000);
  if (!r.ok) return `Reins gateway: approval request failed (HTTP ${r.status}). Treat as NOT approved.`;
  if (r.data?.decision === "allow") return `APPROVED by human: "${action}" — proceed.`;
  if (r.data?.decision === "deny") return `DENIED by human: "${action}" — do not proceed.`;
  return `NOT approved within ${GATE_WINDOW_SEC}s. Approve it in Slack, then call this tool again to proceed.`;
}

function rpcResult(id, result) { return { jsonrpc: "2.0", id, result }; }
function rpcError(id, code, message) { return { jsonrpc: "2.0", id, error: { code, message } }; }

async function handleRpc(msg, token) {
  const { id, method, params } = msg || {};
  if (method === "initialize")
    return rpcResult(id, { protocolVersion: params?.protocolVersion || PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: "reins-gateway", version: "0.1.0" } });
  if (method === "tools/list") return rpcResult(id, { tools: [TOOL] });
  if (method === "ping") return rpcResult(id, {});
  if (method && method.startsWith("notifications/")) return null; // no response for notifications
  if (method === "tools/call") {
    if (params?.name !== TOOL.name) return rpcError(id, -32601, `Unknown tool: ${params?.name}`);
    const args = params?.arguments || {};
    const text = await governedAction(token, String(args.action || "").trim(), args.risk);
    return rpcResult(id, { content: [{ type: "text", text }] });
  }
  if (id !== undefined && id !== null) return rpcError(id, -32601, `Method not found: ${method}`);
  return null;
}

const server = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/healthz") { res.writeHead(200).end("ok"); return; }
  // Streamable HTTP: the client opens a GET SSE stream for server→client msgs. This MVP is
  // request/response only, so we accept the stream but send nothing (no server-initiated calls).
  if (req.method === "GET") { res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" }); return; }
  if (req.method !== "POST") { res.writeHead(405).end(); return; }
  const token = bearer(req);
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", async () => {
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { res.writeHead(400).end(JSON.stringify(rpcError(null, -32700, "Parse error"))); return; }
    try {
      const out = Array.isArray(body) ? (await Promise.all(body.map((m) => handleRpc(m, token)))).filter(Boolean) : await handleRpc(body, token);
      const headers = { "content-type": "application/json", "mcp-session-id": req.headers["mcp-session-id"] || randomUUID() };
      if (out === null) { res.writeHead(202, headers).end(); return; } // notification, no body
      res.writeHead(200, headers).end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(rpcError(body?.id ?? null, -32603, `Internal error: ${e?.message || e}`)));
    }
  });
});

server.requestTimeout = 0; // long-poll the approval without Node killing the request (mirror of the API fix)
server.keepAliveTimeout = 75_000;
server.headersTimeout = 76_000;
server.listen(PORT, () => console.log(`[reins-mcp-gateway] listening on :${PORT}  → Reins ${REINS_BASE}  mode=${GATE_MODE} window=${GATE_WINDOW_SEC}s`));

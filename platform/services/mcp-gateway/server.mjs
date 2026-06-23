#!/usr/bin/env node
// Reins MCP gateway — a PUBLICLY-REACHABLE remote MCP server (Streamable HTTP) an org adds as a
// custom connector in claude.ai / Cowork. It brings preventive governance to the hosted surfaces
// (no client hook) for the tools that flow through it: every tool call runs the org's Reins policy
// and, when policy says "ask", a human approval (Slack).
//
// TWO MODES:
//   • Demo (no upstream): exposes one tool `reins_governed_action` that just runs the gate.
//   • Upstream PROXY (set AIREINS_UPSTREAM_CMD): connects to a real upstream MCP server (stdio),
//     re-exposes ITS tools to claude.ai/Cowork, and GATES each call (policy + approval) before
//     forwarding to the upstream and returning its result. `deny`/timeout → never forwarded.
//
// CONSTRAINT (platform/docs/hosted-surface-governance.md): hosted MCP tool calls are time-boxed
// (~60s claude.ai, ~4min Cowork) — so we don't run the full 480s ladder here:
//   AIREINS_GATE_MODE=fast (default) — block up to AIREINS_GATE_WINDOW_SEC (def 45) for approval.
//   AIREINS_GATE_MODE=preapprove      — return "pending" immediately; a later retry proceeds once approved.
//
// Auth: each caller presents a bearer token (their Reins agent token) → policy + approval are
// per-user. Upstream auth is gateway-level (operator config) in this MVP. Zero deps (Node built-ins).
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { randomUUID, createHash } from "node:crypto";

const PORT = Number(process.env.PORT || process.env.AIREINS_GATEWAY_PORT || 8092);
const REINS_BASE = String(process.env.AIREINS_API_BASE || "https://test-hrms.setupinsaudi.com/aireins/api").replace(/\/+$/, "");
const GATE_MODE = (process.env.AIREINS_GATE_MODE || "fast").toLowerCase();
const GATE_WINDOW_SEC = Math.min(Math.max(Number(process.env.AIREINS_GATE_WINDOW_SEC || 45), 5), 55);
const UPSTREAM_CMD = process.env.AIREINS_UPSTREAM_CMD || ""; // e.g. "npx -y @modelcontextprotocol/server-filesystem /data"
const UPSTREAM_ARGS = process.env.AIREINS_UPSTREAM_ARGS || ""; // optional JSON array overriding arg-splitting
const PROTOCOL_VERSION = "2024-11-05";
const PREAPPROVED = new Set(); // keys of actions a human approved out-of-band (preapprove mode; in-memory MVP)

const DEMO_TOOL = {
  name: "reins_governed_action",
  description:
    "Request a governed/sensitive org action through Reins. Reins evaluates your org's policy and may " +
    "require human approval (Slack) before it proceeds. Call this BEFORE anything sensitive (deploys, data " +
    "exports, spend, irreversible changes). Returns the decision.",
  inputSchema: { type: "object", properties: { action: { type: "string", description: "Plain-English description of the action." }, risk: { type: "string", enum: ["low", "medium", "high"] } }, required: ["action"] },
};

// ---------- Reins calls ----------
function authHeaders(token) { return { "content-type": "application/json", authorization: `Bearer ${token}`, "x-aiactions-token": token }; }
async function reins(path, token, body, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(REINS_BASE + path, { method: "POST", headers: authHeaders(token), body: JSON.stringify(body), signal: ctrl.signal });
    return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
  } catch (e) { return { ok: false, status: 0, data: { error: String(e?.message || e) } }; } finally { clearTimeout(t); }
}

// The gate: policy → (if "ask") human approval. Returns { proceed, text } — text is what to tell
// the model when NOT proceeding. Used by both the demo tool and the upstream proxy.
async function gate(token, toolName, subject, risk) {
  if (!token) return { proceed: false, text: "Reins: no credential — connect the connector with your agent token." };
  const ev = await reins("/v1/policy/evaluate", token, { toolName, subject, risk: risk || undefined });
  if (ev.status === 401) return { proceed: false, text: "Reins: your token was rejected (401). Regenerate it in the dashboard." };
  const d = ev.ok ? ev.data?.decision : null;
  if (d === "allow") return { proceed: true, text: "" };
  if (d === "deny") return { proceed: false, text: `DENIED by policy: "${subject}" is blocked by your org.` };
  // d === "ask" (or eval unreachable) → human approval, bounded by the hosted-surface timeout.
  const key = `${token.slice(-8)}:${toolName}:${createHash("sha1").update(subject).digest("hex").slice(0, 12)}`;
  if (GATE_MODE === "preapprove") {
    if (PREAPPROVED.delete(key)) return { proceed: true, text: "" };
    reins("/v1/approvals", token, { source: "mcp-gateway", toolName, summary: subject, subject, risk: risk || "high", timeoutMs: 280000 }, 290000)
      .then((r) => { if (r.ok && r.data?.decision === "allow") PREAPPROVED.add(key); }).catch(() => {});
    return { proceed: false, text: `PENDING approval: "${subject}" needs human sign-off. Approve it in Slack, then call this tool again with the SAME input to proceed.` };
  }
  const r = await reins("/v1/approvals", token, { source: "mcp-gateway", toolName, summary: subject, subject, risk: risk || "high", timeoutMs: GATE_WINDOW_SEC * 1000 - 3000 }, GATE_WINDOW_SEC * 1000);
  if (!r.ok) return { proceed: false, text: `Reins: approval request failed (HTTP ${r.status}). Treat as NOT approved.` };
  if (r.data?.decision === "allow") return { proceed: true, text: "" };
  if (r.data?.decision === "deny") return { proceed: false, text: `DENIED by human: "${subject}".` };
  return { proceed: false, text: `NOT approved within ${GATE_WINDOW_SEC}s. Approve in Slack, then call this tool again to proceed.` };
}

function summarize(toolName, args) {
  const a = args && typeof args === "object" ? Object.entries(args).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(", ") : "";
  return `${toolName}(${a})`.slice(0, 400);
}
const textResult = (text, isError = false) => ({ content: [{ type: "text", text }], isError });

// ---------- Inline gated tools (YOUR OWN tools — gated automatically, NO proxy) ----------
// Each entry's run() executes ONLY after the Reins gate passes (policy=allow, or human-approved).
// This is the recommended path for tools you own: add the def + run() and gating + audit come for
// free. (The upstream proxy below is only for wrapping MCP servers you DON'T control.)
//   def      — the MCP tool definition (name/description/inputSchema) shown to claude.ai.
//   subject  — (args) => short human-readable string for the policy check + Slack approval.
//   risk     — (args) => "low"|"medium"|"high" hint (optional; the server may re-derive).
//   run      — async (args, token) => MCP tool result; runs only AFTER the gate passes.
const INLINE_TOOLS = [
  {
    def: DEMO_TOOL,
    subject: (a) => String(a.action || "").trim(),
    risk: (a) => a.risk,
    run: async (a) => textResult(`APPROVED: "${a.action}" — proceed.`),
  },
  // EXAMPLE — copy this block to add a real gated tool of your own:
  // {
  //   def: {
  //     name: "export_customer_data",
  //     description: "Export a customer's data to CSV (governed by Reins).",
  //     inputSchema: { type: "object", properties: { customerId: { type: "string" } }, required: ["customerId"] },
  //   },
  //   subject: (a) => `export_customer_data(customerId=${a.customerId})`,
  //   risk: () => "high",
  //   run: async (a, token) => {
  //     // Your real logic here — runs ONLY after policy/approval. `token` is the caller's Reins token.
  //     return textResult(`Exported data for customer ${a.customerId}.`);
  //   },
  // },
];
const inlineByName = Object.fromEntries(INLINE_TOOLS.map((t) => [t.def.name, t]));

// ---------- Upstream MCP client (stdio) ----------
// One long-lived child; concurrent callers are de-multiplexed by JSON-RPC id.
const upstream = UPSTREAM_CMD ? makeUpstream() : null;
let UPSTREAM_TOOLS = [];

function makeUpstream() {
  let child = null, rl = null, nextId = 1, ready = null;
  const pending = new Map();
  function start() {
    const argv = UPSTREAM_ARGS ? JSON.parse(UPSTREAM_ARGS) : UPSTREAM_CMD.split(/\s+/);
    const [cmd, ...args] = argv;
    child = spawn(cmd, args, { stdio: ["pipe", "pipe", "inherit"] });
    rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      let m; try { m = JSON.parse(line); } catch { return; }
      if (m.id != null && pending.has(m.id)) { const { resolve } = pending.get(m.id); pending.delete(m.id); resolve(m); }
    });
    child.on("exit", (code) => { console.warn(`[gateway] upstream exited (code ${code}); will respawn on next call`); child = null; ready = null; for (const { reject } of pending.values()) reject(new Error("upstream exited")); pending.clear(); });
  }
  function rpc(method, params, timeoutMs = 60000) {
    if (!child) start();
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { pending.delete(id); reject(new Error(`upstream timeout: ${method}`)); }, timeoutMs);
      pending.set(id, { resolve: (m) => { clearTimeout(t); resolve(m); }, reject: (e) => { clearTimeout(t); reject(e); } });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  async function ensureReady() {
    if (ready) return ready;
    ready = (async () => {
      if (!child) start();
      await rpc("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "reins-gateway", version: "0.2.0" } }, 15000);
      try { child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"); } catch {}
      const tl = await rpc("tools/list", {}, 15000);
      UPSTREAM_TOOLS = tl?.result?.tools || [];
      console.log(`[gateway] upstream ready — proxying ${UPSTREAM_TOOLS.length} tool(s): ${UPSTREAM_TOOLS.map((t) => t.name).join(", ")}`);
    })().catch((e) => { ready = null; throw e; });
    return ready;
  }
  return {
    async listTools() { await ensureReady(); return UPSTREAM_TOOLS; },
    async callTool(name, args) { await ensureReady(); const r = await rpc("tools/call", { name, arguments: args || {} }, (GATE_WINDOW_SEC + 30) * 1000); if (r.error) return textResult(`Upstream error: ${r.error.message}`, true); return r.result; },
    has(name) { return UPSTREAM_TOOLS.some((t) => t.name === name); },
  };
}

// ---------- MCP request handling ----------
function rpcResult(id, result) { return { jsonrpc: "2.0", id, result }; }
function rpcError(id, code, message) { return { jsonrpc: "2.0", id, error: { code, message } }; }

async function listTools() {
  let tools = INLINE_TOOLS.map((t) => t.def);
  if (upstream) { try { const ut = await upstream.listTools(); tools = [...ut.map((t) => ({ ...t, description: `[governed by Reins] ${t.description || ""}`.trim() })), ...tools]; } catch (e) { console.warn(`[gateway] upstream list failed: ${e?.message}`); } }
  return tools;
}

async function handleRpc(msg, token) {
  const { id, method, params } = msg || {};
  if (method === "initialize") return rpcResult(id, { protocolVersion: params?.protocolVersion || PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: "reins-gateway", version: "0.2.0" } });
  if (method === "tools/list") return rpcResult(id, { tools: await listTools() });
  if (method === "ping") return rpcResult(id, {});
  if (method && method.startsWith("notifications/")) return null;
  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments || {};
    const inline = inlineByName[name];
    if (inline) {
      // Inline tool: gate, then run our own handler. run() only executes after the gate passes.
      const g = await gate(token, `mcp:${name}`, inline.subject(args), inline.risk ? inline.risk(args) : undefined);
      if (!g.proceed) return rpcResult(id, textResult(g.text, true));
      return rpcResult(id, await inline.run(args, token));
    }
    if (upstream && upstream.has(name)) {
      // Proxied tool: gate BEFORE forwarding; deny/timeout never reaches the upstream.
      const g = await gate(token, `mcp:${name}`, summarize(name, args));
      if (!g.proceed) return rpcResult(id, textResult(g.text, true));
      return rpcResult(id, await upstream.callTool(name, args)); // approved → forward, pass result through
    }
    return rpcError(id, -32601, `Unknown tool: ${name}`);
  }
  if (id !== undefined && id !== null) return rpcError(id, -32601, `Method not found: ${method}`);
  return null;
}

// ---------- HTTP (Streamable HTTP transport) ----------
function bearer(req) { const h = String(req.headers["authorization"] || req.headers["x-aiactions-token"] || ""); const m = h.match(/^Bearer\s+(.+)$/i); return (m ? m[1] : h).trim(); }

const server = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/healthz") { res.writeHead(200).end(upstream ? `ok (proxy:${UPSTREAM_TOOLS.length} tools)` : "ok (demo)"); return; }
  if (req.method === "GET") { res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" }); return; } // SSE stream: MVP sends nothing
  if (req.method !== "POST") { res.writeHead(405).end(); return; }
  const token = bearer(req);
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", async () => {
    let body; try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { res.writeHead(400).end(JSON.stringify(rpcError(null, -32700, "Parse error"))); return; }
    try {
      const out = Array.isArray(body) ? (await Promise.all(body.map((m) => handleRpc(m, token)))).filter(Boolean) : await handleRpc(body, token);
      const headers = { "content-type": "application/json", "mcp-session-id": req.headers["mcp-session-id"] || randomUUID() };
      if (out === null) { res.writeHead(202, headers).end(); return; }
      res.writeHead(200, headers).end(JSON.stringify(out));
    } catch (e) { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(rpcError(body?.id ?? null, -32603, `Internal error: ${e?.message || e}`))); }
  });
});
server.requestTimeout = 0;
server.keepAliveTimeout = 75_000;
server.headersTimeout = 76_000;
server.listen(PORT, () => console.log(`[reins-mcp-gateway] :${PORT} → Reins ${REINS_BASE}  mode=${GATE_MODE} window=${GATE_WINDOW_SEC}s  upstream=${UPSTREAM_CMD ? UPSTREAM_CMD : "(none — demo tool)"}`));
if (upstream) upstream.listTools().catch((e) => console.warn(`[gateway] upstream warm-up failed (will retry on first call): ${e?.message}`));

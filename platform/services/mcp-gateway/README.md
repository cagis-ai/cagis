# Reins MCP gateway

A remote **Streamable-HTTP MCP server** that brings Reins preventive governance to the **hosted**
Claude surfaces (claude.ai web, Chat, Cowork) — which have no client-side hook. Tools that flow
through this connector are run through the org's Reins policy and, when policy says `ask`, a human
approval (Slack). See `platform/docs/hosted-surface-governance.md` for the full design + limits.

> **Scope:** this gates **only the tools this server exposes** — either the built-in
> `reins_governed_action` tool, or (in **proxy mode**) every tool of a real upstream MCP server it
> wraps. It CANNOT gate Claude's built-in tools (web search, code-exec, file handling) on hosted
> surfaces — those are observable only via the Compliance/Analytics layer. This is a platform limit.

## Two ways to expose gated tools
- **Inline tools (recommended for your own tools):** define a tool + handler in the `INLINE_TOOLS`
  registry in `server.mjs`; the gateway gates it automatically (policy → Slack approval) and only
  runs your handler if the gate passes. No proxy, you own the code. The built-in
  `reins_governed_action` is the worked example — copy the commented template next to it.
- **Upstream proxy (for MCP servers you DON'T control):** set `AIREINS_UPSTREAM_CMD` to wrap a real
  upstream MCP server — the gateway re-exposes **its** tools and gates each call *before* forwarding.
  `deny`/timeout → never reaches the upstream. See "Upstream proxy" below.

Both paths share the same gate (`/v1/policy/evaluate` → on `ask`, `/v1/approvals`), so policy,
per-user identity, approval, and audit behave identically. Use **inline** for tools you build;
use the **proxy** only to govern an external MCP you can't add code to.

## Add your own gated tool (inline)
In `server.mjs`, add to `INLINE_TOOLS`:
```js
{
  def: { name: "deploy_service", description: "Deploy a service (governed by Reins).",
         inputSchema: { type: "object", properties: { service: { type: "string" } }, required: ["service"] } },
  subject: (a) => `deploy_service(service=${a.service})`,   // shown in the policy check + Slack approval
  risk: () => "high",
  run: async (a, token) => {                                 // runs ONLY after the gate passes
    // ...your real deploy logic...
    return { content: [{ type: "text", text: `Deployed ${a.service}.` }] };
  },
}
```
That's it — the call is policy-checked and (on `ask`) Slack-approved before `run()` ever executes.

## Run (MVP)

```bash
AIREINS_API_BASE="https://test-hrms.setupinsaudi.com/aireins/api" \
AIREINS_GATE_MODE=fast \
PORT=8092 \
node platform/services/mcp-gateway/server.mjs
# health: curl localhost:8092/healthz
```

It must be **publicly reachable over HTTPS** for claude.ai/Cowork to connect — put it behind your
nginx/TLS (e.g. `https://test-hrms.setupinsaudi.com/aireins/mcp`) like the API. Anthropic's cloud
calls it from their IP ranges; allowlist if needed.

## First-time server install (staging) — one time

After this, `platform/deploy/deploy-staging.sh` restarts + health-checks the gateway on every deploy.

**1) systemd unit:**
```bash
sudo cp /srv/AIReins/platform/services/mcp-gateway/aireins-mcp-gateway.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now aireins-mcp-gateway
curl -fsS http://127.0.0.1:8092/healthz   # -> ok
```

**2) nginx location** (add to the same server block that proxies `/aireins/api`), then `sudo nginx -t && sudo systemctl reload nginx`:
```nginx
location /aireins/mcp {
    proxy_pass http://127.0.0.1:8092/;     # trailing slash → gateway sees "/"
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Authorization $http_authorization;   # pass the user's bearer token through
    proxy_read_timeout 600s;               # allow the short-window approval long-poll
    proxy_send_timeout 600s;
    proxy_buffering off;                    # for future SSE streaming
}
```
The connector URL employees add in claude.ai/Cowork is then `https://<host>/aireins/mcp`
(shown on the dashboard **My Agent** page).

### Gate modes (driven by the ~60s claude.ai / ~4min Cowork tool-call timeout)
- `AIREINS_GATE_MODE=fast` (default): the tool **blocks** up to `AIREINS_GATE_WINDOW_SEC` (default
  45, capped 55) waiting for the Slack approval. Approved in time → proceeds; else returns
  "approve in Slack and retry." Best when approvers respond quickly.
- `AIREINS_GATE_MODE=preapprove`: the tool returns **immediately** with `pending` + posts the Slack
  approval; the human approves out-of-band; the agent re-calls the **same action** and it proceeds.
  No timeout risk. (MVP keeps pre-approval state in memory — production needs a shared store.)

## Upstream proxy (gate a real MCP server's tools)

Point the gateway at any stdio MCP server; it spawns it once, learns its tools via `tools/list`,
re-exposes them (annotated `[governed by Reins]`), and gates each `tools/call` before forwarding.

```bash
AIREINS_UPSTREAM_CMD="npx -y @modelcontextprotocol/server-filesystem /data" \
AIREINS_API_BASE="https://test-hrms.setupinsaudi.com/aireins/api" PORT=8092 \
node platform/services/mcp-gateway/server.mjs
# health: curl localhost:8092/healthz  -> ok (proxy:N tools)
```
- `AIREINS_UPSTREAM_CMD` — the upstream MCP launch command (split on spaces). For args that contain
  spaces, set `AIREINS_UPSTREAM_ARGS` to a JSON array instead, e.g. `["-y","@scope/pkg","/my data"]`.
- Each upstream tool call runs `mcp:<toolname>` through Reins policy + (if `ask`) Slack approval.
- The built-in `reins_governed_action` tool stays available alongside the proxied tools.
- In the systemd unit, set `Environment=AIREINS_UPSTREAM_CMD=...` (one gateway per upstream; run
  multiple units/ports + nginx locations to govern several upstreams).

> MVP transport: the upstream must be **stdio** (one long-lived child; concurrent callers are
> de-multiplexed by JSON-RPC id). HTTP-upstream + per-user upstream auth are follow-ups.

## Connect it in claude.ai / Cowork (Team/Enterprise)

1. Org **Settings → Connectors → Add custom connector** → the public URL (e.g.
   `https://test-hrms.setupinsaudi.com/aireins/mcp`).
2. **Auth (OAuth):** on connect, claude.ai runs the OAuth flow and opens a **Reins login page** —
   each user pastes their **Reins agent token** (Dashboard → My Agent → Reveal/Generate). That token
   becomes the connector's access token, so policy + approval are **per-user**. (claude.ai connectors
   have no API-key field; OAuth is the only way to authenticate — so the gateway *requires* it.)
3. In a chat/Cowork task, the model calls a governed tool before sensitive work; Reins evaluates
   policy and (if needed) requests Slack approval, then proceeds.

## Auth model (OAuth 2.1)
claude.ai authenticates custom connectors via **OAuth only** — so the gateway is a minimal OAuth 2.1
authorization server. On first contact it returns `401` + `WWW-Authenticate` → claude.ai discovers
`/.well-known/oauth-protected-resource` + `/.well-known/oauth-authorization-server`, registers via
DCR (`/register`), and sends the user to **`/authorize`** (the login page). The user pastes their
**Reins agent token**; the gateway validates it against `/v1/capabilities`, then `/token` issues an
access token that **is** that agent token. Every MCP request then carries `Authorization: Bearer
<token>`, which the gateway uses for `/v1/policy/evaluate` + `/v1/approvals` — so per-user policy,
capabilities, and audit apply unchanged.

- Set `AIREINS_GATEWAY_PUBLIC_URL` (exact public connector URL — builds the OAuth metadata/redirects)
  and a strong `AIREINS_GATEWAY_SECRET` (the token-seal key; falls back to `SESSION_SECRET`).
  `AIREINS_DCR_ALLOW` (default `claude.ai,anthropic.com`) restricts which redirect domains may
  register/authorize. `AIREINS_REQUIRE_AUTH=0` disables auth (local testing only).
- **Security:** access tokens are **opaque** — `AES-256-GCM(agent token)`, so claude.ai never holds
  the raw token; an unsealable/expired token → 401 → re-auth. **DCR + redirect URIs are restricted**
  to the allowed domains. Remaining for scale: auth codes + pre-approve state are in-memory (fine for
  a single instance); rotate the agent token to revoke a user.

## Production follow-ups (tracked in the design doc)
- **Harden OAuth**: opaque access tokens + a persistent token store (instead of access-token =
  agent-token), and restrict DCR to claude.ai.
- **SSE** server→client streaming (this MVP is request/response JSON only).
- **HTTP-upstream** support + **per-user upstream auth** (proxy mode currently wraps a stdio upstream
  with gateway-level creds).
- **Pre-approve persistence** (Redis/DB) so `preapprove` mode survives restarts + multiple replicas.

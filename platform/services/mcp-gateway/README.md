# CAGIS MCP gateway

A remote **Streamable-HTTP MCP server** that brings CAGIS preventive governance to the **hosted**
Claude surfaces (claude.ai web, Chat, Cowork) — which have no client-side hook. Tools that flow
through this connector are run through the org's CAGIS policy: `allow` proceeds, `deny` is refused,
and `ask` is deferred (the hosted surfaces have no native permission prompt to defer to, so the
call is refused and left to the user to handle out-of-band). Every call is recorded for audit/DLP
regardless. See `platform/docs/hosted-surface-governance.md` for the full design + limits.

> **Scope:** this gates **only the tools this server exposes** — either the built-in
> `cagis_governed_action` tool, or (in **proxy mode**) every tool of a real upstream MCP server it
> wraps. It CANNOT gate Claude's built-in tools (web search, code-exec, file handling) on hosted
> surfaces — those are observable only via the Compliance/Analytics layer. This is a platform limit.

## Two ways to expose gated tools
- **Inline tools (recommended for your own tools):** define a tool + handler in the `INLINE_TOOLS`
  registry in `server.mjs`; the gateway gates it automatically (policy `allow`/`deny`/`ask`) and only
  runs your handler if the gate passes. No proxy, you own the code. The built-in
  `cagis_governed_action` is the worked example — copy the commented template next to it.
- **Upstream proxy (for MCP servers you DON'T control):** set `CAGIS_UPSTREAM_CMD` to wrap a real
  upstream MCP server — the gateway re-exposes **its** tools and gates each call *before* forwarding.
  `deny` → never reaches the upstream. See "Upstream proxy" below.

Both paths share the same gate (`/v1/policy/evaluate`), so policy, per-user identity, and audit
behave identically. Use **inline** for tools you build; use the **proxy** only to govern an
external MCP you can't add code to.

## Add your own gated tool (inline)
In `server.mjs`, add to `INLINE_TOOLS`:
```js
{
  def: { name: "deploy_service", description: "Deploy a service (governed by CAGIS).",
         inputSchema: { type: "object", properties: { service: { type: "string" } }, required: ["service"] } },
  subject: (a) => `deploy_service(service=${a.service})`,   // shown in the policy check + audit record
  risk: () => "high",
  run: async (a, token) => {                                 // runs ONLY after the gate passes
    // ...your real deploy logic...
    return { content: [{ type: "text", text: `Deployed ${a.service}.` }] };
  },
}
```
That's it — the call is policy-checked (`allow` proceeds, `deny`/`ask` refuse) before `run()` ever executes.

## Run (MVP)

```bash
CAGIS_API_BASE="https://cagis.example.com/api" \
CAGIS_GATE_MODE=fast \
PORT=8092 \
node platform/services/mcp-gateway/server.mjs
# health: curl localhost:8092/healthz
```

It must be **publicly reachable over HTTPS** for claude.ai/Cowork to connect — put it behind your
nginx/TLS (e.g. `https://cagis.example.com/mcp`) like the API. Anthropic's cloud
calls it from their IP ranges; allowlist if needed.

## First-time server install (staging) — one time

After this, `platform/deploy/deploy-staging.sh` restarts + health-checks the gateway on every deploy.

**1) systemd unit:**
```bash
sudo cp /srv/CAGIS/platform/services/mcp-gateway/cagis-mcp-gateway.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now cagis-mcp-gateway
curl -fsS http://127.0.0.1:8092/healthz   # -> ok
```

**2) nginx location** (add to the same server block that proxies `/api` — or let `sudo ./setup-nginx.sh <domain> --gateways` add it; canonical block in `platform/deploy/nginx/cagis.conf`), then `sudo nginx -t && sudo systemctl reload nginx`:
```nginx
location /mcp {
    proxy_pass http://127.0.0.1:8092/;     # trailing slash → gateway sees "/"
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Authorization $http_authorization;   # pass the user's bearer token through
    proxy_read_timeout 600s;               # headroom only — the gate hold is clamped <=55s (CAGIS_GATE_WINDOW_SEC)
    proxy_send_timeout 600s;
    proxy_buffering off;                    # for future SSE streaming
}
```
The connector URL employees add in claude.ai/Cowork is then `https://<host>/mcp`
(shown on the dashboard **My Agent** page).

### Decision handling (bounded by the ~60s claude.ai / ~4min Cowork tool-call timeout)
Because a remote MCP tool call is time-boxed, the gateway must return its policy decision within
that window — it can't hold the call open for a long out-of-band flow. Current behavior: `allow`
proceeds, `deny` is refused, and `ask` is deferred (refused with a message telling the user to
handle it out-of-band). Every call is recorded for audit/DLP either way, attributed to the agent
`mcp-gateway` (the Audit page's Agent filter). The gateway attests that label with
`CAGIS_GATEWAY_SECRET` (sent as `x-cagis-service`, which must match the API's value); the API records
any other client that claims `mcp-gateway` as `other`, and an unattested gateway call lands there too.

> The old blocking "fast-approve" and non-blocking "pre-approve/retry" modes (and their remote
> approval channels) were removed in the scope refocus. They remain **design notes** for a possible
> future re-add of out-of-band approval — see `platform/docs/hosted-surface-governance.md` — not
> current behavior.

## Upstream proxy (gate a real MCP server's tools)

Point the gateway at any stdio MCP server; it spawns it once, learns its tools via `tools/list`,
re-exposes them (annotated `[governed by CAGIS]`), and policy-gates each `tools/call` before forwarding.

```bash
CAGIS_UPSTREAM_CMD="npx -y @modelcontextprotocol/server-filesystem /data" \
CAGIS_API_BASE="https://cagis.example.com/api" PORT=8092 \
node platform/services/mcp-gateway/server.mjs
# health: curl localhost:8092/healthz  -> ok (proxy:N tools)
```
- `CAGIS_UPSTREAM_CMD` — the upstream MCP launch command (split on spaces). For args that contain
  spaces, set `CAGIS_UPSTREAM_ARGS` to a JSON array instead, e.g. `["-y","@scope/pkg","/my data"]`.
- Each upstream tool call runs `mcp:<toolname>` through CAGIS policy (`allow` forwards; `deny`/`ask` refuse).
- The built-in `cagis_governed_action` tool stays available alongside the proxied tools.
- In the systemd unit, set `Environment=CAGIS_UPSTREAM_CMD=...` (one gateway per upstream; run
  multiple units/ports + nginx locations to govern several upstreams).

> MVP transport: the upstream must be **stdio** (one long-lived child; concurrent callers are
> de-multiplexed by JSON-RPC id). HTTP-upstream + per-user upstream auth are follow-ups.

## Connect it in claude.ai / Cowork (Team/Enterprise)

1. Org **Settings → Connectors → Add custom connector** → the public URL (e.g.
   `https://cagis.example.com/mcp`).
2. **Auth (OAuth):** on connect, claude.ai runs the OAuth flow and opens a **CAGIS login page** —
   each user pastes their **CAGIS agent token** (Dashboard → My Agent → Reveal/Generate). That token
   becomes the connector's access token, so policy + approval are **per-user**. (claude.ai connectors
   have no API-key field; OAuth is the only way to authenticate — so the gateway *requires* it.)
3. In a chat/Cowork task, the model calls a governed tool before sensitive work; CAGIS evaluates
   policy (`allow` proceeds, `deny`/`ask` refuse) and records the call for audit/DLP.

## Auth model (OAuth 2.1)
claude.ai authenticates custom connectors via **OAuth only** — so the gateway is a minimal OAuth 2.1
authorization server. On first contact it returns `401` + `WWW-Authenticate` → claude.ai discovers
`/.well-known/oauth-protected-resource` + `/.well-known/oauth-authorization-server`, registers via
DCR (`/register`), and sends the user to **`/authorize`** (the login page). The user pastes their
**CAGIS agent token**; the gateway validates it against `/v1/capabilities`, then `/token` issues an
access token that **is** that agent token. Every MCP request then carries `Authorization: Bearer
<token>`, which the gateway uses for `/v1/policy/evaluate` — so per-user policy, capabilities, and
audit apply unchanged.

- Set `CAGIS_GATEWAY_PUBLIC_URL` (exact public connector URL — builds the OAuth metadata/redirects)
  and a strong `CAGIS_GATEWAY_SECRET` (the token-seal key; falls back to `SESSION_SECRET`).
  `CAGIS_DCR_ALLOW` (default `claude.ai,anthropic.com`) restricts which redirect domains may
  register/authorize. `CAGIS_REQUIRE_AUTH=0` disables auth (local testing only).
- **Security:** access tokens are **opaque** — `AES-256-GCM(agent token)`, so claude.ai never holds
  the raw token; an unsealable/expired token → 401 → re-auth. **DCR + redirect URIs are restricted**
  to the allowed domains. Remaining for scale: auth codes are in-memory (fine for a single
  instance); rotate the agent token to revoke a user.

## Production follow-ups (tracked in the design doc)
- **Harden OAuth**: opaque access tokens + a persistent token store (instead of access-token =
  agent-token), and restrict DCR to claude.ai.
- **SSE** server→client streaming (this MVP is request/response JSON only).
- **HTTP-upstream** support + **per-user upstream auth** (proxy mode currently wraps a stdio upstream
  with gateway-level creds).

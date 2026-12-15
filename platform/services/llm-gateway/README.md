# CAGIS LLM gateway

A model-API proxy that lets a tenant opt into **resilience + cost** routing on their own terms.
Default = **passthrough** to the tenant's primary provider; it only reroutes when a scenario the
tenant enabled fires (primary **unavailable / rate-limited → fallback chain**). Complements CAGIS'
tool-call governance (hooks gate *tools*; this routes *model calls*). Design:
`platform/docs/llm-gateway-design.md`.

> **MVP scope:** Anthropic Messages API, streaming, fallback on 5xx/429/timeout. Providers are
> Anthropic-format (`baseUrl` + key) — covers api.anthropic.com + any Anthropic-compatible endpoint.
> **Bedrock (SigV4) / Vertex (GCP-OAuth) adapters + cost-cap + cost-routing + OpenAI format = phase 2.**

## Run
```bash
CAGIS_API_BASE="https://cagis.example.com/api" PORT=8093 \
node platform/services/llm-gateway/server.mjs
# health: curl localhost:8093/healthz -> ok
```
Must be reachable over HTTPS for the coding tools. Add this to the **same server block** that
proxies `/api` (nginx longest-prefix match sends `/llm/*` here, not to the web app). The canonical
block is in `platform/deploy/nginx/cagis.conf`, and `sudo ./setup-nginx.sh <domain> --gateways` adds it:
```nginx
location /llm/ {                            # trailing slash on BOTH: a bare /llm prefix also captures /llms.txt
    proxy_pass http://127.0.0.1:8093/;      # trailing slash → gateway sees /v1/messages, /healthz
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Connection "";          # HTTP/1.1 keep-alive to the gateway (streaming)
    proxy_set_header Authorization $http_authorization;   # OpenAI-style bearer token
    proxy_set_header X-Api-Key $http_x_api_key;           # Anthropic-style x-api-key
    proxy_buffering off;                     # SSE — push tokens to the client as they arrive
    proxy_request_buffering off;             # stream large prompts up without buffering to disk
    proxy_cache off;
    client_max_body_size 12m;                # REQUIRED — gateway caps bodies at 10 MB
                                             # (CAGIS_LLM_MAX_BODY); nginx default 1 MB → big prompts 413
    proxy_read_timeout 3600s;                # long generations / agentic turns run for minutes
    proxy_send_timeout 3600s;
}
```
Then `sudo nginx -t && sudo systemctl reload nginx`. Public health path: `https://<host>/llm/healthz`.

> **Two settings are load-bearing** (the rest is passthrough): **`client_max_body_size`** — without
> it nginx rejects large prompts/context with 413 before the gateway sees them; and
> **`proxy_buffering off` + the long timeouts** — without them streaming responses stall (buffered)
> and long turns are cut at nginx's 60s default.

First-time: install `cagis-llm-gateway.service` (see top of the unit file), add the block above,
`nginx -t && reload`. After that, `sudo ./deploy.sh` restarts it on every deploy.

## Connect a coding tool
Routing is keyed by the **agent token** (so policy is per-org/user) — the gateway swaps in the real
provider key. In Claude Code / Cursor:
```
ANTHROPIC_BASE_URL = https://<host>/llm
ANTHROPIC_API_KEY  = <your CAGIS agent token>
```
The gateway reads the token → fetches the org routing policy (`POST /v1/routing`, keys decrypted
server-side) → proxies to the primary, failing over down the chain on 5xx/429/timeout. The response
carries `X-CAGIS-Provider: <name>` so you can see who served it.

## Configure routing (admin)
Dashboard → Routing (or `PUT /org/routing`):
```jsonc
{
  "enabled": true,
  "primary": "anthropic",
  "fallback": ["anthropic_backup"],
  "providers": {
    "anthropic":        { "type": "anthropic", "baseUrl": "https://api.anthropic.com", "key": "sk-ant-…" },
    "anthropic_backup": { "type": "anthropic", "baseUrl": "https://<backup-endpoint>", "key": "sk-ant-…" }
  }
}
```
Provider keys are **AES-encrypted at rest**; reads mask them (`hasKey: true`), the gateway gets them
decrypted via the agent-token `/v1/routing` endpoint. Off by default per org.

## Caveats (state these to tenants)
- **Subscription vs metered:** pointing `ANTHROPIC_BASE_URL` here uses **metered API keys**, not a
  Claude *subscription*. Subscription tenants should NOT route through it.
- **Dependency:** gateway down → routed tools down. Keep it HA; disabling the policy (`enabled:false`)
  makes the gateway return 503 so tenants can revert to direct provider use (remove `ANTHROPIC_BASE_URL`).
- **Same-model fallback is safe** (resilience, no quality change). Cross-model/cheap routing (phase 2)
  is a deliberate quality/data tradeoff — keep it opt-in.

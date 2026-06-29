# Reins LLM gateway

A model-API proxy that lets a tenant opt into **resilience + cost** routing on their own terms.
Default = **passthrough** to the tenant's primary provider; it only reroutes when a scenario the
tenant enabled fires (primary **unavailable / rate-limited → fallback chain**). Complements Reins'
tool-call governance (hooks gate *tools*; this routes *model calls*). Design:
`platform/docs/llm-gateway-design.md`.

> **MVP scope:** Anthropic Messages API, streaming, fallback on 5xx/429/timeout. Providers are
> Anthropic-format (`baseUrl` + key) — covers api.anthropic.com + any Anthropic-compatible endpoint.
> **Bedrock (SigV4) / Vertex (GCP-OAuth) adapters + cost-cap + cost-routing + OpenAI format = phase 2.**

## Run
```bash
AIREINS_API_BASE="https://test-hrms.setupinsaudi.com/aireins/api" PORT=8093 \
node platform/services/llm-gateway/server.mjs
# health: curl localhost:8093/healthz -> ok
```
Must be reachable over HTTPS for the coding tools. Put it behind nginx at `/aireins/llm`:
```nginx
location /aireins/llm {
    proxy_pass http://127.0.0.1:8093/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Authorization $http_authorization;
    proxy_set_header X-Api-Key $http_x_api_key;
    proxy_read_timeout 600s;     # long model streams
    proxy_send_timeout 600s;
    proxy_buffering off;          # stream tokens as they arrive
}
```
First-time: install `aireins-llm-gateway.service` (see top of the unit file), then `nginx -t && reload`.

## Connect a coding tool
Routing is keyed by the **agent token** (so policy is per-org/user) — the gateway swaps in the real
provider key. In Claude Code / Cursor:
```
ANTHROPIC_BASE_URL = https://<host>/aireins/llm
ANTHROPIC_API_KEY  = <your Reins agent token>
```
The gateway reads the token → fetches the org routing policy (`POST /v1/routing`, keys decrypted
server-side) → proxies to the primary, failing over down the chain on 5xx/429/timeout. The response
carries `X-Reins-Provider: <name>` so you can see who served it.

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

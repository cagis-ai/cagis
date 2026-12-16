# CAGIS on Kubernetes

One image, applied with `kustomize`. The single `cagis` image (built from the repo `Dockerfile`) runs
every service — **API, web, MCP gateway, LLM gateway** — selected by each Deployment's `command`.
Schema migration and the first-admin seed run as Kubernetes-native steps (an init container + Jobs),
so there's no `setup.sh` to run.

## What's here

| File | Purpose |
|------|---------|
| `00-namespace.yaml` | The `cagis` namespace |
| `secret.example.yaml` | Template → copy to `secret.yaml` (DB URL, `SESSION_SECRET`, gateway secret, seed creds) |
| `postgres.yaml` | In-cluster Postgres StatefulSet + Service (**delete for a managed DB**) |
| `api.yaml` | API Deployment (+ advisory-locked `migrate` **initContainer**) + Service |
| `web.yaml` | Dashboard Deployment + Service |
| `gateways.yaml` | MCP + LLM gateway Deployments + Services (**optional**) |
| `jobs.yaml` | Standalone `migrate` Job + one-shot `seed` Job (first admin) |
| `ingress.yaml` | ingress-nginx front door → `https://<host>/` (API at `/api`) |
| `seed-demo.yaml` | Optional demo-tenant seed Job (sync-wave 2). **Inert unless `DEMO_SEED=1` is in the `cagis-seed` Secret** — see below |
| `kustomization.yaml` | Ties it together + the image override point (default: `ghcr.io/cagis-ai/cagis`, pinned to a `sha-<commit>` tag) |

## How schema + seed work (the setup.sh replacement)

- **Migration**: `migrate.js` applies the idempotent `deploy/migrate.sql` (base tables + additive
  `ALTER … IF NOT EXISTS`) under a **Postgres advisory lock**, then exits. It runs as an
  **initContainer on the API pod**, so the schema is present before the API serves — on every rollout,
  safe at any replica count. (A standalone `cagis-migrate` Job is also provided for explicit/CI runs.)
  Do **not** set `DB_SYNC` on the API — migration is this step.
- **Seed**: the `cagis-seed` Job runs `seed-admin.mjs` once to create the first org + admin from the
  `cagis-seed` Secret. Idempotent (won't overwrite an existing admin).
- **Demo tenant (optional)**: `seed-demo.yaml` runs `seed-demo.mjs` at sync-wave 2 to populate ONE
  fully-featured demo org ("Demo Corp") with realistic dummy data across every dashboard (for
  walkthroughs). It is **off by default and fail-safe** — it only runs where the `cagis-seed` Secret
  carries `DEMO_SEED=1`, so the shared base never seeds a demo tenant onto a real cluster by accident.
  Its approvals/audit rows are hash-chained with the real `cagis-chain-key`, so the tamper-evident
  verify badges show "verified". Idempotent (no-op once "demo" exists); `DEMO_RESEED=1` rebuilds it. To
  enable on a demo cluster, add `DEMO_SEED=1` (and optionally `DEMO_ADMIN_PASSWORD`) to the `cagis-seed`
  Secret; to remove it entirely, drop `seed-demo.yaml` from `kustomization.yaml`.

## Deploy

```bash
# 1. The image. kustomization.yaml deploys ghcr.io/cagis-ai/cagis at the sha-<commit> tag it pins, which
#    the publish workflow (.github/workflows/docker-publish.yml) pushes. To run your own build instead,
#    push it and set it in kustomization.yaml (images: newName/newTag):
docker build -t <registry>/cagis:<tag> .
docker push <registry>/cagis:<tag>

# 2. Namespace + secrets (copy the template, fill in real values — never commit secret.yaml).
kubectl apply -f 00-namespace.yaml
cp secret.example.yaml secret.yaml && $EDITOR secret.yaml
kubectl apply -f secret.yaml

# 3. Everything else (Postgres, API, web, gateways, ingress). The API initContainer migrates first, and
#    chain-key-bootstrap (an earlier sync-wave) auto-generates the audit-chain key (cagis-chain-key
#    Secret) once — so CAGIS_CHAIN_KEY is NOT something you set. On ArgoCD this all happens on sync;
#    nothing here is a manual step. (Opt out by deleting chain-key-bootstrap.yaml from kustomization.yaml.)
kubectl apply -k .

# 4. Create the first admin (run once). jobs.yaml is applied outside kustomize, so point it at the same
#    image kustomization.yaml deploys (a bare `kubectl apply -f jobs.yaml` runs the unresolvable
#    `cagis:stack` ref).
sed 's|image: cagis:stack|image: <registry>/cagis:<tag>|' jobs.yaml | kubectl apply -f -
kubectl -n cagis wait --for=condition=complete job/cagis-seed --timeout=120s
kubectl -n cagis logs job/cagis-seed        # prints the org/username (+ password if you didn't set one)

# 5. Check it's up.
kubectl -n cagis get pods
kubectl -n cagis port-forward svc/cagis-api 8091:8091 &   # then: curl localhost:8091/healthz
```

Then browse **`https://<your-host>/`** (the dashboard is served at the root; the API is at `/api`).
Set the host + TLS secret + `ingressClassName` in `ingress.yaml`, and — if you use SSO or the gateways —
`SSO_REDIRECT_BASE=https://<host>/api` / `SSO_WEB_BASE=https://<host>` in `api.yaml` and
`CAGIS_GATEWAY_PUBLIC_URL=https://<host>/mcp` in `gateways.yaml`.

> The image serves the dashboard at the ROOT by default (`WEB_BASE_PATH` empty). To host under a
> sub-path instead, build the image with `--build-arg WEB_BASE_PATH=/cagis --build-arg
> WEB_API_URL=/cagis/api`, set `BASE_PATH=/cagis` on the web Deployment, and prefix the ingress paths.

## Notes

- **Managed DB (recommended for prod):** delete `postgres.yaml`, drop it from `kustomization.yaml`, and
  point `DATABASE_URL` (in `secret.yaml`) at your managed instance.
- **Secrets:** the plain `Secret` is fine to start, but prefer External Secrets / Sealed Secrets / Vault
  in production. Rotating `SESSION_SECRET` re-keys encrypted connector secrets + the audit HMAC, so keep
  it stable.
- **Skip the gateways** (govern only coding agents): delete `gateways.yaml` from `kustomization.yaml`.
- **East-west isolation:** `networkpolicy.yaml` (default-deny + DB-locked-to-app-tier) is opt-in — apply
  it with `kubectl apply -f networkpolicy.yaml` once your CNI enforces NetworkPolicy (Calico/Cilium;
  kind's kindnet does not) and you've set the ingress controller's namespace label in it.
- **Ingress controller:** targets ingress-nginx. Install it first (`kubectl apply -f https://raw.githubusercontent.com/kubernetes/ingress-nginx/…/deploy.yaml`)
  or translate the rewrite/timeout annotations for your controller (Traefik, cloud LB).
- **Scale:** `kubectl -n cagis scale deploy/cagis-api --replicas=3` — the advisory-locked migrate init
  makes concurrent starts safe.
- The single-host **systemd** layout (no k8s) is in [`../../DEPLOY.md`](../../DEPLOY.md); a local
  **docker compose** stack is in the repo root `docker-compose.stack.yml`.

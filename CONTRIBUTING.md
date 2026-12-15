# Contributing to CAGIS

Thanks for your interest in improving CAGIS! This guide covers how to get set up, the quality bar every
change must clear, and how to propose work.

By contributing you agree your contributions are licensed under the project's license
([AGPL-3.0](LICENSE)), and that you have the right to submit them (we follow the
[Developer Certificate of Origin](https://developercertificate.org/) — sign commits with `git commit -s`).

## Ground rules

- **Be respectful** — see [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).
- **Security issues are not PRs.** Never open a public issue/PR for a vulnerability — follow
  [`SECURITY.md`](SECURITY.md).
- **Discuss big changes first.** For anything beyond a small fix, open an issue to align before you build.

## Getting set up

Prereqs: **Node ≥ 22.12**, **npm**, and **Docker** (or a reachable **Postgres 14+**).

```bash
git clone https://github.com/cagis-ai/cagis.git && cd cagis
./setup.sh        # env files + generated secrets, deps, Postgres, migrations, build, seed admin
./start.sh        # API :8091 + web :8090 (re-applies migrations first)
```

Repository layout (see [`ARCHITECTURE.md`](ARCHITECTURE.md) for the full picture):

| Path | What |
|---|---|
| `plugin/` | The endpoint — zero-dependency Node hooks (the gate, threat catalog, DLP, inventory). |
| `platform/apps/api` | NestJS + Sequelize control-plane API (`:8091`). |
| `platform/apps/web` | Next.js dashboard (`:8090`). |
| `platform/services/*` | Optional LLM proxy (`:8093`) and MCP gateway (`:8092`). |
| `schema/` | Versioned JSON Schemas for governance events. |

## The quality bar (please run this before opening a PR)

We develop test-first and keep every suite green. For any area you touch:

| Suite | Command | Where |
|---|---|---|
| **Endpoint + gateway units** | `npm test` | repo root |
| **API — unit** | `npm run test:api` | `platform/apps/api` |
| **API — integration** (real Postgres) | `npm run test:int` | `platform/apps/api` |
| **Web type-check** | `npx tsc --noEmit` | `platform/apps/web` |
| **Web / UI e2e** | `npm run test:e2e` | `platform/apps/web` (first run: `npx playwright install chromium`) |

Integration tests need a Postgres — bring one up and point the suite at it:

```bash
docker run -d --name cagis-db-test -e POSTGRES_USER=cagis -e POSTGRES_PASSWORD=cagis -e POSTGRES_DB=cagis -p 55432:5432 postgres:16
TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis CAGIS_DEV=1 npm run test:int
```

Expectations for a change:
- **Write the test first** — a bug fix ships with a regression test that fails before the fix; a new
  behavior ships with its test. Test behavior and contracts, including authz/tenancy and the error paths.
- **`tsc` clean** (API + web); lint/format consistent with the surrounding code.
- **Org-scope every query**, validate at the boundary, and keep security paths **fail-closed**.
- **Parity:** the threat catalog, detectors, and injection rules are mirrored between the endpoint
  (`plugin/hooks/*.mjs`) and the server (`platform/apps/api/src/dlp/*.ts`) and kept byte-identical by the
  `scripts/*-parity.test.mjs` tests — change both sides together and keep those green.
- **Never log or commit secrets/PII.** Run the DLP redaction before anything leaves the process.

## Submitting a change

1. Fork and branch (`feat/…`, `fix/…`, `docs/…`).
2. Make the change with tests; run the suites above.
3. Use a clear, [Conventional Commits](https://www.conventionalcommits.org/) message
   (`feat(api): …`, `fix(web): …`), and sign off (`git commit -s`).
4. Open a PR describing **what** changed, **why**, and **how you validated it** — fill in the PR template.

Thank you — every fix, test, and doc improvement helps.

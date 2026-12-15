# Security Policy

CAGIS is a security product, so we take vulnerabilities in it seriously and ask you to report them
responsibly.

## Reporting a vulnerability

**Please do not open a public GitHub issue, PR, or discussion for a security vulnerability.**

Report it privately, by either:

- **Email** — **[admin@cagis.ai](mailto:admin@cagis.ai)** (preferred). If you want to encrypt, say so and
  we'll share a key.
- **GitHub private advisory** — [open a draft security advisory](https://github.com/cagis-ai/cagis/security/advisories/new).

Please include, as far as you can:

- the affected component (`plugin/` endpoint, `platform/apps/api`, `platform/apps/web`, `platform/services/*`),
- a description of the issue and its impact (what an attacker can do),
- a minimal proof-of-concept or reproduction steps,
- affected version/commit, and
- any suggested remediation.

## What to expect

- **Acknowledgement** within **3 business days**.
- An initial assessment (severity + whether we can reproduce) within **7 business days**.
- We'll keep you updated as we work on a fix, and coordinate a disclosure date with you.
- With your permission, we'll credit you in the advisory and release notes.

We ask that you give us a reasonable time to remediate before any public disclosure, and that your
testing does not harm users, their data, or third parties (no spam, DoS, social engineering, or access to
accounts/data that aren't yours). Good-faith research reported under this policy will not be pursued.

## Scope

In scope: the code in this repository — the endpoint plugin/hooks, the API, the web dashboard, and the
LLM/MCP gateways. Out of scope: third-party dependencies (report upstream, though we want to know), and
any **self-hosted deployment's own infrastructure/configuration** (that's the operator's responsibility —
but tell us if the issue is caused by an insecure default we ship).

## For self-hosters

Because CAGIS is self-hosted, you own your deployment's security. A few essentials, all documented in
[`platform/DEPLOY.md`](platform/DEPLOY.md):

- Set strong, unique `SESSION_SECRET` / `CAGIS_GATEWAY_SECRET` / `CAGIS_CHAIN_KEY` and keep them stable
  (the chain key underpins the tamper-evident audit — rotating it after rows are chained breaks verify).
- Terminate TLS at your edge; do not expose the raw gateway/API ports to the internet.
- Keep the self-update **signing key offline**. `plugin/hooks/update-key.pub` is the public key of the
  upstream CAGIS release-signing key: keep it to accept upstream signed releases, or generate your **own**
  keypair and replace it if you ship modified builds.
- Keep `.env`, `*.pem`, `*.key`, and `.superadmin.json` out of version control (already in `.gitignore`).

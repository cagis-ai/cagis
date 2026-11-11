<!-- Thanks for contributing to CAGIS! Please fill this in so reviewers can move fast. -->

## What

<!-- What does this change do? One or two sentences. -->

## Why

<!-- The problem it solves / the issue it closes. Link issues: Closes #123 -->

## How it was validated

<!-- Which suites you ran and that they're green. See CONTRIBUTING.md for the gate. -->

- [ ] `npm test` (endpoint + gateway units) green
- [ ] `npm run test:api` (API unit) green
- [ ] `npm run test:int` (API integration against Postgres) green — if the change touches the API
- [ ] `npx tsc --noEmit` clean (API + web, as applicable)
- [ ] New behavior / bug fix ships with a test that fails before the change and passes after
- [ ] Endpoint↔server parity kept (detectors / threat catalog / injection rules) — parity tests green
- [ ] No secrets, tokens, or PII in code, tests, logs, or fixtures

## Notes for reviewers

<!-- Anything tricky, trade-offs made, follow-ups deferred. -->

---

By submitting this PR I confirm my contribution is made under the project's
[AGPL-3.0 license](../blob/main/LICENSE) and I have signed off my commits (`git commit -s`, per the DCO).

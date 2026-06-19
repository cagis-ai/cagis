# Scope: Anthropic Compliance-API ingestion (hosted-surface visibility)

**Status:** **Phase 1 BUILT (2026-06-19)** — `compliance_anthropic` connector, `ComplianceEvent`
model, server-side `actor_ids[]` allow-list with fail-closed sync, `hosted_visibility` capability,
Activity page. Verified locally except the live Anthropic fetch (needs a real Compliance key +
employees whose emails match their Claude accounts). Spec confirmed against the live docs.
**Goal:** give Reins an org-wide *visibility* layer for the surfaces it cannot enforce on
(claude.ai web, Claude Desktop/Mobile "Chat"), by ingesting Anthropic's **Compliance API**
into the dashboard alongside the rich Claude Code telemetry it already has.

This is **visibility, not enforcement.** It does not add gating, DLP, or tokenization to hosted
surfaces — those remain Claude-Code-only (see `reins-coverage-matrix.html`). It closes the
"what is my org doing on claude.ai?" blind spot with admin + resource activity metadata.

## 0. Product decisions (locked)

- **Multi-provider from day one (design), Anthropic first (build).** Model it as a generic
  `compliance:<provider>` connector so OpenAI / Codex, Cursor, etc. can plug in later, each with its
  own provider adapter (auth + endpoint + event mapping → the shared `ComplianceEvent` shape).
  Phase 1 ships the **Anthropic** adapter only.
- **Capability-gated, default ON, org + employee.** New `hosted_visibility` capability follows the
  same `org AND user` framework (default enabled; org-disable hides the employee pill).
- **Manual sync only.** No scheduled/auto poll — an admin clicks **Sync now**. (Auto-poll is a later,
  separate decision.)
- **Per-employee exclusion is enforced SERVER-SIDE — disabled employees' data is never fetched.**
  The Anthropic Compliance API (`GET /v1/compliance/activities`) accepts an **`actor_ids[]`
  allow-list**, so the poller requests **only the enabled employees' Anthropic user-ids** and the
  provider returns only their events. Disabled employees' activity is never transmitted to us — not
  "fetched then dropped." **Fail-closed:** if the actor filter is missing/rejected or no ids resolve,
  store nothing. Requires a one-time **email → user_id** resolution (Reins keys employees by email;
  the filter is by `user_id`). (See §4.)

---

## 1. What the Compliance API gives us (and what it does not)

**Provides (metadata events):**
- Admin/system events — members added/removed, API keys created/revoked, role/permission changes, workspace changes.
- Resource activity — file and skill create / download / delete.
- An org-scoped, cursor-paginated event stream + a CSV audit-log export (narrower lookback).

**Does NOT provide (hard limits — set expectations here):**
- ❌ Prompts, completions, or any chat/message content → **no content DLP, no tokenization**.
- ❌ Cowork activity (reportedly excluded from Compliance API / Audit Logs / Data Exports).
- ❌ Any enforcement surface — read-only.

**Requires:** an Anthropic **Enterprise** plan + an org-level admin/Compliance API key.

> ⚠️ Exact endpoint paths, auth header, pagination cursor shape, event schema, and rate limits
> must be confirmed against `platform.claude.com/docs/.../compliance-api` before build — the
> fields below are the *intended* model, not copied from the spec.

---

## 2. Architecture — fits the existing connector pattern

This mirrors the **Anthropic admin/usage connector** already in the repo, so most plumbing is reuse:

| Existing piece | Reuse / extend |
|---|---|
| `connectors/connectors.service.ts` (`TYPES`) | add `anthropic_compliance` type |
| `connectors/anthropic.poller.ts` | add a `compliance.poller.ts` sibling (same `syncWindow(lastSyncAt)` shape) |
| `Connector` model (`configEncrypted`, `lastSyncAt`, `status`, `lastError`) | reuse as-is — one more row, type=`anthropic_compliance` |
| `common/crypto.ts` `encryptSecret/decryptSecret` | store the Compliance API key AES-256-GCM at rest |
| `connectors/connectors.controller.ts` | org-admin CRUD + `POST /connectors/:id/sync` already generic |
| Dashboard **Connectors** page | add "Anthropic Compliance" alongside the Claude admin-key card |

New pieces:
- A `ComplianceEvent` Sequelize model + table.
- A `compliance.poller.ts` (fetch since `lastSyncAt`, page through cursor, map → rows).
- A read API + a dashboard surface to view/filter the events.

```
Anthropic Compliance API ──(admin key, poll)──▶ compliance.poller.ts
        │  cursor-paginated events                     │
        ▼                                              ▼
  ConnectorsService.syncCompliance(orgId)  ──▶  ComplianceEvent rows  ──▶  /compliance-events (admin)
                                                                            │
                                                              Dashboard ▸ "Activity" page
```

---

## 3. Data model — `ComplianceEvent`

```
ComplianceEvent
  id          uuid (pk)
  orgId       uuid           -- Reins tenant
  externalId  text (unique)  -- Anthropic event id → dedupe / idempotent upsert
  ts          timestamptz    -- event time (indexed)
  actor       text           -- email / member id who acted
  action      text           -- e.g. member.add, apikey.create, file.download, skill.delete
  resourceType text          -- member | api_key | file | skill | workspace | ...
  resourceId  text
  surface     text           -- best-effort: claude_ai | api | console | unknown
  raw         jsonb          -- full event payload for forensics
  createdAt   timestamptz
```

Indexes: `(orgId, ts DESC)`, unique `(externalId)`. `migrate.sql` gets a `CREATE TABLE IF NOT
EXISTS compliance_events (...)` block (idempotent, same convention as the other ALTERs).

---

## 4. Sync semantics

- **Cursor + window:** poll events with `ts > lastSyncAt` (or the API's cursor token if it
  provides one — prefer the native cursor for completeness). Page until drained or a sane cap.
- **Idempotent upsert** on `externalId` so overlapping windows never double-insert.
- **Trigger:** **manual only** — admin clicks `Sync now`. No scheduled poll in Phase 1 (decided).
- **Per-employee exclusion — server-side allow-list:** fetch with `actor_ids[]` = the *enabled*
  employees' Anthropic user-ids, so disabled employees' events are **never returned/fetched** (not
  fetched-then-dropped). Resolve email→user_id from the `actor.email_address`/`actor.user_id` on
  prior events or an org member-list endpoint, cached per org. **Fail-closed:** if the filter would be
  empty/unresolved or the param is rejected, store nothing. Belt-and-suspenders: also drop, at ingest,
  any event whose actor isn't a currently-enabled employee. Re-enabling only affects future syncs.
- **Failure:** write `lastError` on the connector row, leave `lastSyncAt` unchanged so the next
  run retries the same window. Never throw to the UI.
- **Rate limits / lookback:** confirm against docs; the CSV export has a capped lookback, so for
  backfill beyond the API window we may need a one-time CSV import path (phase 2, optional).

---

## 5. Auth & secrets

- Org admin pastes an **Anthropic admin/Compliance API key** in the Connectors page.
- Stored **AES-256-GCM** via `encryptSecret` (never returned to the client, never logged) — same
  posture as the existing Claude admin-key connector.
- The poller decrypts in-process only at sync time.

---

## 6. UI

A new **Activity** page (or a tab under Audit) for org admins:
- Table: When · Actor · Action · Resource type · Resource · Surface.
- Filters (reuse the Detections/Audit filter pattern): date range, actor, action, resourceType, surface + pagination.
- Empty state explains the limitation: *"Hosted-surface activity metadata from Anthropic. No prompt/response content — enforcement is Claude Code only."*
- A small banner if no Compliance connector is configured, linking to Connectors.

Nav: add under the admin section (`dashboard/layout.tsx` NAV), e.g. **Activity** (icon: `Activity`).

---

## 7. Security / privacy posture

- Read-only ingest; no content, only metadata → low blast radius.
- Admin key encrypted at rest; per-tenant isolation by `orgId` on every query (same guard as Detections/Audit).
- `raw` jsonb retained for forensics — document retention + allow purge if a tenant requires it.
- Clearly labeled in-product as **visibility, not enforcement**, to avoid over-promising coverage.

---

## 8. Open questions (confirm before building)

1. ~~Exact base path / auth / pagination / per-actor filter?~~ ✅ **RESOLVED (verify at build):**
   `GET /v1/compliance/activities`; `x-api-key` (Compliance Access Key `sk-ant-api01-…` or Admin key
   `sk-ant-admin01-…`); cursor pagination (`after_id`/`before_id`, `limit`≤5000); **`actor_ids[]`
   allow-list** for server-side per-user filtering; `created_at[gte/lte]`, `activity_types[]`. Events
   carry `actor.email_address` + `actor.user_id`. **Must re-confirm the exact param names against live
   docs before relying on them — a silently-ignored filter would fetch everyone, so fail-closed.**
2. Event schema — do events carry a usable `surface`/origin field, or must we infer it? (If not, drop the `surface` column or mark `unknown`.)
3. Plan gating — is Compliance API Enterprise-only? Surface a clear "requires Enterprise" message if the key 403s.
4. Rate limits + max lookback window (drives backfill strategy / CSV import need).
5. Does usage/cost data overlap the existing `anthropic_admin` connector? If so, keep Compliance strictly to admin+resource events to avoid double-counting.

---

## 9. Effort & phasing

- **Phase 1 (core):** `ComplianceEvent` model + migration, `compliance.poller.ts`, `anthropic_compliance`
  connector type + Connectors-page card, `GET /compliance-events` (paginated/filtered), Activity page.
  ~ similar size to the Claude admin connector that already shipped.
- **Phase 2 (nice-to-have):** scheduled auto-sync (cron), CSV backfill import, cross-link an actor's
  hosted activity with their Claude Code identity (match on email — ties into the new employee-email field).

**Net:** a focused, self-contained connector + one read surface. No change to the enforcement
path; it strictly adds the "see everything, control what we can" half of the coverage story.

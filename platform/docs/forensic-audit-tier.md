# Scope: Forensic content-review tier (raw-body audit storage)

**Status:** design / scoping — not yet built.
**Goal:** let a tenant optionally **retain** flagged LLM request/response bodies so an admin can do
forensic review (*"what exactly was sent/returned when this secret/PII was flagged?"*), instead of
today's **scan-and-discard**.

**Product-owner decision (this drives the design):** controlled by the **tenant at org level**,
with a **per-employee enable/disable** too, and **default ON** — i.e. it follows the existing
capability framework (`gate / dlp / audit / ask / inventory`): org AND user must allow; org-disable
hides the per-employee toggle; absent = enabled.

---

## 1. What changes vs. today

Today `/v1/otlp/v1/logs` ([gateway.controller.ts](../apps/api/src/gateway/gateway.controller.ts)):
scan raw bodies → record `{detector,count}` metadata → **discard the bodies**. The guarantee is
"content is never persisted."

This tier adds an option to **persist** the bodies (encrypted) so they're reviewable. It is the
**one place Reins would store LLM content**, so the design centers on *de-risking that storage*.

---

## 2. ⚠️ The central decision — what gets stored, and in what form

"Default enabled" + "raw bodies" would mean: **by default, every tenant stores verbatim LLM
prompts/responses — including secrets, PII, proprietary code — on the server.** That inverts the
current promise. Two independent knobs decouple "feature on" from "secrets stored raw":

- **Scope** — (A) **flagged bodies only** (those with ≥1 detection) ✅ recommended  ·  (B) all bodies.
- **Form at rest** —
  - **(1) Redacted / tokenized-at-rest** ✅ recommended default: run the *same DLP* before storing —
    secrets → `RNS_` tokens, PII → masked. The stored body is fully reviewable for forensics but
    carries no live secrets; the real values are recoverable only via the **local vault** (`aireins
    reveal`), so even a Reins admin viewing the stored body can't see raw credentials.
  - **(2) Raw** (explicit, logged opt-in): verbatim bodies. Maximum fidelity, maximum liability.
- **Encryption at rest:** AES-256-GCM (reuse `encryptSecret`) in **both** forms.
- **Location:** (i) server store (egress) · (ii) **tenant-hosted / local-collector store** (zero
  third-party egress; content stays on a box the tenant controls — best for **KSA data residency**).
  The local-collector pattern already exists.

**✅ DECIDED (product owner):** default = **flagged-only + redacted-at-rest** + AES + admin-only view
+ N-day retention. **Raw** and **store-all** are explicit per-org opt-ins, recorded in the audit log.
This honors "default on" without "raw secrets stored by default" — the stored body is reviewable but
carries no live secrets (recoverable only via the local vault).

---

## 3. Control model (per the decision)

- **Capability:** add `forensics` (or `audit_content`) to the capability list — org-level + per-user,
  default ON, org-disable hides the employee pill. Pure reuse of the `effectiveCapabilities` machinery
  (`users.service.ts`) and the Team-page pills. Gate the storage write on
  `req.agent.capabilities?.forensics`.
- **Org policy object** (admin-only, not per-employee) for the *how*: `{ mode: flagged|all,
  form: redacted|raw, retentionDays, location: server|collector }`. Lives on `orgs` jsonb like
  `dlpPolicy` / `riskPolicy`.

So: **enable/disable** = capability (org + employee); **mode/form/retention** = org setting.

---

## 4. Data model — `AuditBody`

```
AuditBody
  id            uuid pk
  orgId         uuid
  userEmail     text            -- ties to the new employee-email field
  ts            timestamptz     -- indexed (orgId, ts DESC)
  surface       text            -- llm:request | llm:response
  form          text            -- redacted | raw
  bodyEncrypted text            -- AES-256-GCM (encryptSecret)
  detections    jsonb           -- [{detector,category,count}] summary for the row
  sessionId     text
  createdAt     timestamptz
  expiresAt     timestamptz     -- retention; a purge job deletes past this
```

`migrate.sql` gets an idempotent `CREATE TABLE IF NOT EXISTS audit_bodies (...)`.

---

## 5. Ingest flow (extends the existing OTLP path)

```
/v1/otlp/v1/logs:
  if !audit cap            → 200, ignore                (unchanged)
  scanWith(org detectors)  → record {detector,count}    (unchanged — metadata always)
  if forensics cap AND (mode=all OR hits>0):
     body' = form==raw ? body : applyDLP(body)          // redacted form reuses processOutput-style transform
     store AuditBody{ bodyEncrypted: encrypt(body'), form, detections, expiresAt: now+retention }
  else: discard            (today's behavior)
```

Local-collector variant: the collector applies the same transform and stores locally / forwards to
the tenant-hosted store — no body egress to Reins.

---

## 6. Presidio fold-in (this tier is its natural home)

Because content *already* (by tenant opt-in) reaches the server here, server-side enrichment is
appropriate — without touching the inline, local, regex-based enforcement path:
- **Apache Tika / `unstructured`** → extract text from documents embedded/pasted in bodies, then scan
  (closes the binary-document gap from the DLP discussion).
- **presidio-analyzer** → NER detection (names, addresses, context) beyond regex, before redaction.
- **presidio-image-redactor** → OCR for images/screenshots.

Deployed as a sidecar Python service the API calls; Phase 2.

---

## 7. Access · retention · audit-of-audit

- **Org-admin-only** viewer; per-tenant isolation by `orgId` on every query.
- **Retention:** configurable (default e.g. 30 days) + scheduled purge + manual delete.
- **Audit the auditors:** log who viewed a stored body (a `body.view` event).
- The org opt-in (and any switch to `raw`/`all`) is itself recorded; employees see the `forensics`
  pill so retention is never silent.

---

## 8. UI

- **Detections** row → a "View body" affordance (only when a body was stored + viewer has access) →
  dialog showing the (redacted) request/response with the detected spans highlighted.
- **Org settings:** forensics mode / form / retention / location.
- **Team:** the `forensics` capability pill alongside the existing per-employee toggles.

---

## 9. Privacy / compliance posture (the call-out)

- This is the **only** place Reins persists content → default **redacted-at-rest** keeps live secrets
  out even here; **raw** is a deliberate, logged choice.
- **Data residency (KSA / AstroLabs):** recommend the **tenant-hosted collector store** so bodies
  never leave the tenant's infra.
- Default-on is acceptable *with* redacted-at-rest; default-on *with raw* should require an explicit
  org acknowledgement screen.

---

## 10. Open questions

1. ~~Default form: redacted-at-rest vs raw?~~ ✅ **DECIDED: redacted-at-rest by default; raw = explicit per-org opt-in.**
2. ~~Store-all vs flagged-only default?~~ ✅ **DECIDED: flagged-only by default.**
3. Default retention window (recommend 30 days) — confirm.
4. Reuse the `audit` capability vs. a new `forensics` capability (recommend **new**, so audit-metadata and
   content-retention toggle independently) — confirm.
5. Presidio + Tika deployment (container/infra) — Phase 2.

---

## 11. Effort & phasing

- **Phase 1:** `forensics` capability (org + user, default-on), `AuditBody` model + migration,
  store-on-flag (redacted form), encrypted, admin viewer dialog on Detections, retention + purge,
  org settings. Self-contained; reuses capability + crypto + OTLP plumbing.
- **Phase 2:** raw-form opt-in (+ acknowledgement), Presidio + Tika enrichment, OCR, tenant-hosted
  collector storage for zero egress.

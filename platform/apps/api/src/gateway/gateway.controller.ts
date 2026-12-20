import { Body, Controller, Post, Req, Res, UseGuards } from "@nestjs/common";
import { AgentTokenGuard } from "../common/agent-token.guard";
import { assertGatewayService, isGatewayService } from "../common/gateway-secret";
import { PolicyService } from "../policy/policy.service";
import { ApprovalsService } from "../approvals/approvals.service";
import { DlpService } from "../dlp/dlp.service";
import { UsersService } from "../users/users.service";
import { UsageService } from "../usage/usage.service";
import { WebhooksService } from "../webhooks/webhooks.service";
import { SessionAttestationService } from "../security/session-attestation.service";
import { otlpLogRecords, otlpSource, isApiBody } from "../dlp/otlp";
import { scanWith, redactForStorage, redactedSample, DETECTORS } from "../dlp/detectors";
import { attributedAgent } from "../common/agent-source";
import { storableScalar } from "../common/storable-text";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// How long (seconds) an endpoint may trust its cached emergency-stop state while the control plane is
// unreachable. Short by default so a stop armed during an outage still takes effect quickly.
const KS_TTL_SEC = Number(process.env.CAGIS_KILLSWITCH_TTL_SEC) || 300;

// Latest plugin version the server knows about — env override, else the deployed repo's
// plugin.json (auto-tracks on deploy), else a fallback. Cached after first resolve.
let _latest: string | null = null;
function latestPluginVersion(): string {
  if (_latest) return _latest;
  if (process.env.CAGIS_PLUGIN_VERSION) return (_latest = process.env.CAGIS_PLUGIN_VERSION);
  for (const p of [
    resolve(__dirname, "../../../../../plugin/.claude-plugin/plugin.json"),
    resolve(process.cwd(), "../../plugin/.claude-plugin/plugin.json"),
    "/srv/CAGIS/plugin/.claude-plugin/plugin.json",
  ]) {
    try { return (_latest = JSON.parse(readFileSync(p, "utf8")).version); } catch { /* try next */ }
  }
  return (_latest = "0.0.0");
}

// Read a pre-signed self-update artifact ("manifest.json" / "bundle.json") from CAGIS_UPDATE_DIR. The name
// is always a fixed literal (never user input), but we still resolve + prefix-check it. Returns the raw
// bytes, or null when auto-update isn't configured / the file is missing. Never throws.
function updateArtifact(name: string): Buffer | null {
  const dir = process.env.CAGIS_UPDATE_DIR;
  if (!dir) return null;
  const base = resolve(dir);
  const p = resolve(base, name);
  if (p !== resolve(base, name.replace(/[^a-zA-Z0-9._-]/g, "")) || !p.startsWith(base + "/")) return null;
  try { return readFileSync(p); } catch { return null; }
}

// A bounded copy of a client-supplied scalar, for STORAGE and EMISSION only (audit rows, sessions, DLP rows,
// webhooks). Strings are cut (never through a surrogate pair) and made Postgres-storable (no lone surrogate,
// no NUL: common/storable-text), numbers/booleans stringified; anything else (objects, arrays) and empty
// values → undefined, so a hostile body can never make String() throw or store "[object Object]". Never
// used on the DECISION path: truncating a tool name before policy matching could make a deny rule miss.
function bounded(v: unknown, max: number): string | undefined {
  return storableScalar(v, max);
}

// A detection count from the client: a positive integer, clamped so a hostile value (NaN, negative,
// Infinity, 1e12) can't overflow the integer column and fail the insert.
function boundedCount(v: unknown): number {
  const n = Math.trunc(Number(v));
  if (!(n >= 1)) return 1; // NaN, 0, negatives
  return Math.min(n, 1_000_000); // also caps Infinity
}

// Most detection rows one client call may store (a hook sends one entry per detector, so real batches are
// far smaller). Bounds storage only — never which hits a decision considers.
const MAX_DLP_ROWS = 100;

// The hook-facing surface. Authenticated by the per-employee AGENT TOKEN
// (`req.agent`), not the dashboard JWT.
@Controller("v1")
@UseGuards(AgentTokenGuard)
export class GatewayController {
  constructor(
    private readonly policy: PolicyService,
    private readonly approvals: ApprovalsService,
    private readonly dlp: DlpService,
    private readonly users: UsersService,
    private readonly usage: UsageService,
    private readonly webhooks: WebhooksService,
    private readonly attestation: SessionAttestationService,
  ) {}

  // The LLM gateway fetches the org's routing policy here (provider keys DECRYPTED). Because that
  // exposes secrets, the per-employee agent token alone is NOT enough — the caller must also present
  // the shared gateway service secret (CAGIS_GATEWAY_SECRET). Fail closed if it's unset/mismatched,
  // so a bare employee token can never exfiltrate provider keys.
  @Post("routing")
  async routing(@Req() req: any) {
    assertGatewayService(req);
    const { orgId, id: userId, teamId } = req.agent;
    // Effective ROUTING for this user: user → team → org, most-specific non-null wins WHOLESALE.
    const routing = await this.users.getRoutingForGateway(orgId, userId || null, teamId || null);
    // BUDGETS STACK: the org cap is always enforced, and a team/user override adds a TIGHTER sub-cap
    // (never a looser one) — so the org ceiling can't be defeated. Each level's `monthlyUsdLimit` is
    // measured against that level's this-calendar-month spend; the tightest breach wins. The gateway
    // caches the whole policy ~30s, so budget state is ~30s stale.
    const orgBudget = await this.users.getBudgetPolicy(orgId);
    const { team: teamBudget, user: userBudget } = await this.users.overrideBudgets(orgId, userId || null, teamId || null);
    const { orgUsd, userUsd, teamUsd } = await this.usage.spend(orgId, req.agent.email || req.agent.username || null, teamId || null);
    const budget = this.usage.combineBudgets([
      userBudget ? this.usage.budgetVerdict(userBudget, userUsd, userUsd, "user") : null,
      teamBudget ? this.usage.budgetVerdict(teamBudget, teamUsd, userUsd, "team") : null,
      this.usage.budgetVerdict(orgBudget, orgUsd, userUsd, "org"),
    ]);
    return { ...routing, budget };
  }

  // The LLM gateway reports one usage record per proxied model call → a usage_events row
  // (source="gateway") that feeds the Usage dashboard. Gateway-only, like /routing: require the
  // shared service secret in addition to the agent token, so a bare employee token can't forge
  // usage/cost rows (which would later poison per-org budgets).
  @Post("llm/usage")
  async llmUsage(@Req() req: any, @Body() b: any) {
    assertGatewayService(req);
    await this.usage.recordGatewayUsage(req.agent.orgId, req.agent.email || req.agent.username || null, b || {}, req.agent.id || null, req.agent.teamId || null);
    return { ok: true };
  }

  // Tier 1: instant policy decision (allow/deny/ask) — the hook calls this first.
  // Action-level DLP overlay: `b.dlp` is metadata-only findings ([{detector,category,count}])
  // the hook scanned locally. We record them (never the matched value) and upgrade an
  // auto-allow to "ask" when a secret is present, so credentials never slip through silently.
  // Per-user capability toggles for the hooks to cache + self-disable on.
  @Post("capabilities")
  capabilities(@Req() req: any) {
    return { capabilities: req.agent.capabilities || {} };
  }

  // Latest plugin version — the SessionStart hook compares this to the installed version and
  // nudges the user to update if behind.
  @Post("plugin/version")
  pluginVersion() {
    return { latest: latestPluginVersion() };
  }

  // Signed self-update. The signed manifest + bundle are produced OFFLINE at release time and dropped in
  // CAGIS_UPDATE_DIR; the server only SERVES the pre-signed bytes — it never holds the signing key, so a
  // server compromise can serve old signed bundles but can't forge one. Absent dir/files → no update.
  @Post("plugin/manifest")
  pluginManifest() {
    const b = updateArtifact("manifest.json");
    if (!b) return {}; // no signed release available → the client sees no update
    try { return JSON.parse(b.toString("utf8")); } catch { return {}; }
  }

  // The bundle is returned BYTE-FOR-BYTE (the client hashes these exact bytes against the manifest's
  // sha256) — never parse+re-serialize it, or the hash won't match.
  @Post("plugin/bundle")
  pluginBundle(@Res() res: any) {
    const b = updateArtifact("bundle.json");
    if (!b) { res.status(404).end(); return; }
    res.type("application/json").send(b);
  }

  // Org-managed Claude Code permission rules ({ allow, deny, ask }) for the SessionStart hook to
  // merge into ~/.claude/settings.json — the org's allowlist/denylist propagates to every machine.
  @Post("permissions")
  permissions(@Req() req: any) {
    return this.users.getPermissions(req.agent.orgId);
  }

  // #3 — session enrollment/heartbeat beacon from the endpoint hook (SessionStart, SessionEnd). Records
  // that a governed hook IS running for this session, so a later "activity but no gate decisions" state
  // is detectable as a coverage gap. Best-effort; the hook fires-and-forgets.
  // `source` is the reporting agent, normalised to AGENT_IDS (missing → claude-code: old plugins send none;
  // "mcp-gateway" only from the attested gateway, see attributedAgent). The agent token carries no agent
  // identity, so the body is the only place the label can come from.
  @Post("session/beacon")
  async sessionBeacon(@Req() req: any, @Body() b: any) {
    return this.attestation.beacon(req.agent.orgId, req.agent.id || null, {
      sessionId: bounded(b?.sessionId, 200), source: attributedAgent(b?.source, isGatewayService(req)), cwd: bounded(b?.cwd, 500), hookVersion: bounded(b?.hookVersion, 40), ended: !!b?.ended,
    });
  }

  @Post("policy/evaluate")
  async evaluate(@Req() req: any, @Body() b: any) {
    // The DECISION uses the raw request exactly as before. The agent id (`source`) is deliberately NOT a
    // policy input: it is self-asserted and shared by every agent on one token, so it is attribution only
    // and an unknown/missing/garbled value can change the label but never the verdict.
    const result = await this.policy.evaluate(req.agent.orgId, {
      toolName: b?.toolName,
      subject: b?.subject || b?.summary,
      risk: b?.risk,
    });
    // Attribution + bounded copies of the client strings, used only for what is STORED / EMITTED below.
    // "mcp-gateway" is kept only when the CAGIS MCP gateway attests the call with its service secret.
    const agent = attributedAgent(b?.source, isGatewayService(req));
    const toolName = bounded(b?.toolName, 200);
    const sessionId = bounded(b?.sessionId, 200);
    const cwd = bounded(b?.cwd, 500);
    // Emergency-stop state the endpoint caches so it can honor an ARMED stop even when the control
    // plane is later unreachable (see plugin/hooks/killswitch.mjs). ttlSec bounds how long a cached
    // state is trusted offline. armed is authoritative: evaluate() short-circuits to matchedRule
    // kill_switch iff org.killSwitch.armed, so this is a reliable signal on every response.
    const killSwitch = { armed: result.matchedRule?.id === "kill_switch", ttlSec: KS_TTL_SEC };

    // A per-user gate opt-out lets NORMAL decisions through — but the org-wide emergency stop overrides
    // it (an emergency must apply to everyone, including users who disabled their own gating). Still
    // return killSwitch so a gate-disabled endpoint keeps a fresh cached state for the offline path.
    if (!req.agent.capabilities?.gate && result.matchedRule?.id !== "kill_switch") {
      return { decision: "allow", reason: "CAGIS gating disabled for this user.", killSwitch };
    }
    let decision = result.decision;
    let reason = result.matchedRule?.description || `default ${decision}`;
    // Name a matched behavioral threat in the audit reason. It already raised the effective risk in
    // policy.evaluate (which drove `decision`); this records WHY.
    const threat = (result as any).threat;
    if (threat) reason = `Threat ${threat.id} (${threat.severity})` + (result.matchedRule?.description ? ` — ${result.matchedRule.description}` : "");

    const rawHits = Array.isArray(b?.dlp) ? b.dlp.filter((h: any) => h && h.detector) : [];
    if (rawHits.length) {
      const overrides = await this.dlp.getPolicy(req.agent.orgId);
      const allow = await this.dlp.emailAllowlistRx(req.agent.orgId); // internal emails → not masked in the sample
      // Action surface: a detector escalates when its effective action is "block" (explicit
      // override, or default for secrets). "allow" overrides are dropped entirely.
      const hits = rawHits.filter((h: any) => overrides[h.detector] !== "allow");
      const escSet = new Set(
        hits.filter((h: any) => (overrides[h.detector] ? overrides[h.detector] === "block" : h.category === "secret")).map((h: any) => h.detector),
      );
      if (escSet.size && decision === "allow") {
        decision = "ask";
        reason = `DLP: ${[...escSet].join(", ")} → review`;
      }
      // STORED rows are bounded like /v1/dlp/event: the detector cut and made storable (a hit with no storable
      // detector is not stored), the count clamped (an out-of-range count would fail the whole insert and
      // lose the row), at most MAX_DLP_ROWS per record call. Storage only: the escalation above used every hit.
      const toRows = (hs: any[]) => {
        const rows: { detector: string; count: number }[] = [];
        for (const h of hs) {
          if (rows.length >= MAX_DLP_ROWS) break;
          const detector = bounded(h.detector, 120);
          if (detector) rows.push({ detector, count: boundedCount(h.count) });
        }
        return rows;
      };
      const esc = toRows(hits.filter((h: any) => escSet.has(h.detector)));
      const logged = toRows(hits.filter((h: any) => !escSet.has(h.detector)));
      // #3 — attach a redacted snippet of the governed action's subject so the operator can confirm on
      // row-click what triggered the detection. redactedSample derives from redactForStorage, so secrets
      // are tokenized and PII masked — never a raw value.
      const dlpSample = redactedSample(String(b?.subject || b?.summary || ""), DETECTORS, allow);
      // Surface = the tool name (legacy fallback label when absent); the agent goes to its own column.
      const surface = toolName || "claude-code";
      if (esc.length) this.dlp.record(req.agent.orgId, surface, req.agent.username || null, esc, "escalated", dlpSample, agent).catch(() => {});
      if (logged.length) this.dlp.record(req.agent.orgId, surface, req.agent.username || null, logged, "logged", dlpSample, agent).catch(() => {});
    }

    // Redact the subject BEFORE it enters the tamper-evident audit chain or leaves to a SIEM webhook.
    // The raw subject was already used for threat/DLP evaluation above; persisting or emitting it live
    // would immortalize secrets/PII in the immutable log — the opposite of the DLP promise. Built-in
    // detectors only (synchronous — no per-decision DB read on the hot path); custom detectors still
    // drove the gate via the DLP hits above.
    const storedSubject = redactForStorage(String(b?.subject || b?.summary || ""), DETECTORS);

    // #2 — persist the effective-policy snapshot this decision resolved against (content-addressed, so
    // identical policy state stores once), and bind the decision to the matched rule + snapshot hash in
    // the chained row below. Together these make the verdict deterministically replayable after the live
    // policy is edited. Fire-and-forget; no added latency.
    const policyHash: string | null = (result as any).policyHash || null;
    if (policyHash) this.policy.saveSnapshot(req.agent.orgId, policyHash, (result as any).policySnapshot).catch(() => {});

    // Log every policy decision (allow/deny/ask) to the audit trail — governance requires
    // auditing explicit-approval too. Fire-and-forget, so no added latency.
    this.approvals
      .logAuto({
        orgId: req.agent.orgId,
        userId: req.agent.id,
        source: agent, // normalised before logAuto hashes the row (source is chained content)
        toolName: toolName ?? null,
        subject: storedSubject,
        risk: b?.risk,
        decision,
        reason,
        matchedRuleId: result.matchedRule?.id || null,
        policyHash,
        sessionId: sessionId ?? null, // #15 — correlate the decision to its session
        cwd: cwd ?? null,
      })
      .catch(() => {});
    // #3 — bump the session's gate-coverage attestation (proves the hook is alive + gating this session).
    this.attestation.recordDecision(req.agent.orgId, req.agent.id || null, sessionId, agent, cwd).catch(() => {});

    // Emit a governance event to any registered client webhook (Integrations). Fire-and-forget and
    // self-contained (never throws), so a client's endpoint can't add latency to the decision.
    const eventPayload = {
      agent, // AGENT_IDS value (allow-listed → safe to emit verbatim into SIEM formats)
      tool: toolName ?? null,
      subject: storedSubject.slice(0, 500), // redacted (see storedSubject above) — never live secrets to SIEM
      risk: b?.risk || null,
      decision,
      reason,
      threat: threat?.id || null,
      user: req.agent.username || null,
    };
    if (decision === "deny" || decision === "ask") {
      this.webhooks.deliver(req.agent.orgId, decision === "deny" ? "request.blocked" : "request.flagged", eventPayload).catch(() => {});
    }
    // Full-trail streaming (opt-in): emit EVERY decision to any webhook subscribed to decision.logged,
    // so a SIEM can ingest the complete governance trail (allow included), not just blocks/flags. A
    // no-op when no webhook subscribes; fire-and-forget, so it never adds latency to the decision.
    this.webhooks.deliver(req.agent.orgId, "decision.logged", eventPayload).catch(() => {});
    // Don't ship the full policy snapshot back to the endpoint hook — it's stored server-side for replay
    // and would only bloat the hot-path response (the hook needs the decision, not the whole policy).
    const { policySnapshot: _snap, ...resultOut } = result as any;
    return { ...resultOut, decision, reason, killSwitch, dlp: rawHits.length ? { hits: rawHits } : undefined };
  }

  // DLP detection ingest for the prompt (UserPromptSubmit) and output (PostToolUse) hooks.
  // Metadata only — `dlp` is [{detector,count}]; the matched value never reaches here.
  // Here `source` is the SURFACE (prompt / output), NOT the agent: the reporting agent arrives in the
  // separate `agent` field (missing → claude-code, i.e. an old plugin). Every client string is bounded and
  // the batch capped (a hook sends one entry per detector).
  @Post("dlp/event")
  async dlpEvent(@Req() req: any, @Body() b: any) {
    if (!req.agent.capabilities?.dlp) return { ok: true, recorded: 0 };
    const raw = Array.isArray(b?.dlp) ? b.dlp : Array.isArray(b?.hits) ? b.hits : [];
    const overrides = await this.dlp.getPolicy(req.agent.orgId);
    const hits: { detector: string; count: number }[] = [];
    for (const h of raw.slice(0, MAX_DLP_ROWS)) {
      const detector = bounded(h?.detector, 120);
      if (detector && overrides[detector] !== "allow") hits.push({ detector, count: boundedCount(h.count) });
    }
    if (hits.length) {
      const surface = bounded(b?.source, 200) || "prompt";
      const action = bounded(b?.action, 40) || "logged";
      await this.dlp.record(req.agent.orgId, surface, req.agent.username || null, hits, action, null, attributedAgent(b?.agent, isGatewayService(req)));
    }
    return { ok: true, recorded: hits.length };
  }

  // Per-detector action overrides + custom detectors + the email allowlist for the hooks (prompt/output
  // enforcement). `allowlist` lets the endpoint skip flagging the org's own internal emails as PII.
  @Post("dlp/policy")
  async dlpPolicy(@Req() req: any) {
    return {
      overrides: await this.dlp.getPolicy(req.agent.orgId),
      customDetectors: await this.dlp.customDetectors(req.agent.orgId),
      allowlist: await this.dlp.getEmailAllowlist(req.agent.orgId),
    };
  }

  // OTEL raw-body audit ingest (direct/egress mode). Claude Code with OTEL_LOG_RAW_API_BODIES=1
  // exports the full Anthropic API request/response bodies here as OTLP logs. We scan them and
  // record only {detector,count} metadata — the raw bodies are NEVER persisted (scan-and-
  // discard). For zero content egress, point the exporter at the local collector instead.
  @Post("otlp/v1/logs")
  async otlpLogs(@Req() req: any, @Body() b: any) {
    if (!req.agent.capabilities?.audit) return {};
    try {
      const records = otlpLogRecords(b).slice(0, 200);
      const dets = await this.dlp.allDetectorRx(req.agent.orgId);
      // Forensic content-review tier: when the org+user `forensics` capability is on, retain the bodies —
      // redacted (secrets→tokens, PII→masked) + encrypted. Off → scan-and-discard. bodyEligible = the record
      // is a real API request/response body (isApiBody), so Capture=All doesn't flood the store with the
      // other OTLP telemetry events (internal_error, hook_registered, user_prompt, tool_decision…).
      const keepBodies = !!req.agent.capabilities?.forensics;
      const pol = keepBodies ? await this.dlp.getForensicsPolicy(req.agent.orgId) : null;
      await this.retainAndScan(req.agent, pol, dets, records.map((r) => {
        const text = String(r.text || "").slice(0, 1_000_000);
        return { surface: otlpSource(r.event, text), text, bodyEligible: isApiBody(r.event, text) };
      }));
    } catch { /* never fail the exporter */ }
    return {}; // OTLP/HTTP success
  }

  // Transcript-based forensic capture — the DESKTOP-APP path. Claude Code's OTEL raw-body export runs only in
  // the CLI; a Stop hook reads the session transcript and POSTs the turn's prompt + assistant response here,
  // so Forensic Review also covers desktop-app / Code-tab sessions. Records are already prompts/responses
  // (bodyEligible always true); dedup by ext_id (sessionId:messageUuid) makes a re-sent turn idempotent.
  // Redaction + retention policy are identical to the OTEL path (server-side redact, gated forensics + Capture).
  @Post("forensic/transcript")
  async forensicTranscript(@Req() req: any, @Body() b: any) {
    if (!req.agent.capabilities?.audit) return {};
    try {
      if (!req.agent.capabilities?.forensics) return {}; // scan-and-discard tier retains nothing here
      const pol = await this.dlp.getForensicsPolicy(req.agent.orgId);
      const dets = await this.dlp.allDetectorRx(req.agent.orgId);
      const sessionId = String(b?.sessionId || "").slice(0, 200);
      const records = (Array.isArray(b?.records) ? b.records : []).slice(0, 50);
      await this.retainAndScan(req.agent, pol, dets, records.map((r: any) => {
        const kind = r?.kind === "response" ? "response" : "request";
        const uuid = r?.uuid ? String(r.uuid).slice(0, 80) : null;
        return {
          surface: `transcript:${kind}`,
          text: String(r?.text || "").slice(0, 1_000_000),
          bodyEligible: true,
          extId: sessionId && uuid ? `${sessionId}:${uuid}` : null,
          sessionId: sessionId || null,
        };
      }));
    } catch { /* never fail the hook */ }
    return {};
  }

  // Shared forensic ingest for both surfaces above: scan every item for DLP, retain the full (redacted,
  // encrypted) body per policy — flagged → on a hit; Capture=All → any bodyEligible item — and record one
  // detection row + redacted sample per surface (honoring per-detector "allow" overrides, mirroring
  // evaluate()). Scanning ALWAYS runs, so a secret in any item is detected even when the body isn't retained.
  private async retainAndScan(
    agent: any,
    pol: { mode: string; retentionDays: number } | null,
    dets: any[],
    items: { surface: string; text: string; bodyEligible: boolean; extId?: string | null; sessionId?: string | null }[],
  ) {
    const keepBodies = !!agent.capabilities?.forensics;
    const allow = await this.dlp.emailAllowlistRx(agent.orgId); // org's internal-email allowlist → not flagged
    const agg: Record<string, Record<string, number>> = {};
    const samples: Record<string, string> = {};
    for (const it of items) {
      const text = String(it.text || "").slice(0, 1_000_000);
      if (!text) continue;
      const hits = scanWith(text, dets, allow);
      if (keepBodies && pol && (hits.length || (pol.mode === "all" && it.bodyEligible))) {
        await this.dlp.storeBody(agent.orgId, agent.username || null, it.surface, text, hits, dets, pol.retentionDays, it.extId || null, it.sessionId || null);
      }
      if (!hits.length) continue;
      if (!samples[it.surface]) samples[it.surface] = redactedSample(text, dets, allow);
      agg[it.surface] = agg[it.surface] || {};
      for (const h of hits) agg[it.surface][h.detector] = (agg[it.surface][h.detector] || 0) + h.count;
    }
    const overrides = await this.dlp.getPolicy(agent.orgId);
    for (const [src, m] of Object.entries(agg)) {
      const rows = Object.entries(m).filter(([detector]) => overrides[detector] !== "allow").map(([detector, count]) => ({ detector, count }));
      if (rows.length) await this.dlp.record(agent.orgId, src, agent.username || null, rows, "logged", samples[src] || null);
    }
  }
}

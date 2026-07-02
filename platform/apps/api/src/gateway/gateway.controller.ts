import { BadRequestException, Body, Controller, ForbiddenException, Get, Post, Req, UseGuards } from "@nestjs/common";
import { timingSafeEqual } from "node:crypto";
import { AgentTokenGuard } from "../common/agent-token.guard";
import { PolicyService } from "../policy/policy.service";
import { ApprovalsService } from "../approvals/approvals.service";
import { QuestionsService } from "../questions/questions.service";
import { DispatcherService } from "../slack/dispatcher.service";
import { DlpService } from "../dlp/dlp.service";
import { UsersService } from "../users/users.service";
import { UsageService } from "../usage/usage.service";
import { otlpLogRecords, otlpSource } from "../dlp/otlp";
import { scanWith } from "../dlp/detectors";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// Latest plugin version the server knows about — env override, else the deployed repo's
// plugin.json (auto-tracks on deploy), else a fallback. Cached after first resolve.
let _latest: string | null = null;
function latestPluginVersion(): string {
  if (_latest) return _latest;
  if (process.env.REINS_PLUGIN_VERSION) return (_latest = process.env.REINS_PLUGIN_VERSION);
  for (const p of [
    resolve(__dirname, "../../../../../plugin/.claude-plugin/plugin.json"),
    resolve(process.cwd(), "../../plugin/.claude-plugin/plugin.json"),
    "/srv/AIReins/plugin/.claude-plugin/plugin.json",
  ]) {
    try { return (_latest = JSON.parse(readFileSync(p, "utf8")).version); } catch { /* try next */ }
  }
  return (_latest = "0.0.0");
}

// The hook-facing surface. Authenticated by the per-employee AGENT TOKEN
// (`req.agent`), not the dashboard JWT.
@Controller("v1")
@UseGuards(AgentTokenGuard)
export class GatewayController {
  constructor(
    private readonly policy: PolicyService,
    private readonly approvals: ApprovalsService,
    private readonly questions: QuestionsService,
    private readonly dispatcher: DispatcherService,
    private readonly dlp: DlpService,
    private readonly users: UsersService,
    private readonly usage: UsageService,
  ) {}

  // Read-only diagnostic: the org's escalation ladder + on-timeout policy, with a flag for
  // whether the configured windows overflow the hook's blocking budget (hook self-limits at
  // ~590s, under Claude Code's 600s PreToolUse ceiling). Lets the hook/CLI surface a "your
  // last rung will be truncated" warning without needing dashboard-admin access.
  @Get("escalation")
  async escalation(@Req() req: any) {
    const orgId = req.agent.orgId;
    const chain = await this.approvals.getFullChain(orgId);
    const onTimeout = await this.approvals.getOrgTimeout(orgId);
    const dialogSec = Number(chain.find((s) => s.channel === "dialog")?.windowSec || 0);
    const remoteSec = chain.filter((s) => s.channel !== "dialog").reduce((n, s) => n + (Number(s.windowSec) || 0), 0);
    const totalSec = dialogSec + remoteSec;
    const hookBudgetSec = 590; // HOOK_TIMEOUT_MS / 1000; Claude Code's PreToolUse ceiling is 600s
    return { chain, onTimeout, dialogSec, remoteSec, totalSec, hookBudgetSec, truncated: totalSec > hookBudgetSec };
  }

  // The LLM gateway fetches the org's routing policy here (provider keys DECRYPTED). Because that
  // exposes secrets, the per-employee agent token alone is NOT enough — the caller must also present
  // the shared gateway service secret (AIREINS_GATEWAY_SECRET). Fail closed if it's unset/mismatched,
  // so a bare employee token can never exfiltrate provider keys.
  @Post("routing")
  async routing(@Req() req: any) {
    const secret = process.env.AIREINS_GATEWAY_SECRET || "";
    const presented = String(req.headers["x-reins-service"] || "");
    const ok = secret.length > 0 && presented.length === secret.length && timingSafeEqual(Buffer.from(presented), Buffer.from(secret));
    if (!ok) throw new ForbiddenException("gateway service secret required");
    const routing = await this.users.getRoutingForGateway(req.agent.orgId);
    // Attach the current budget verdict so the gateway can block/flag before proxying. Computed off
    // usage_events (this-calendar-month); the gateway caches the whole policy ~30s, so it's ~30s stale.
    const budgetPolicy = await this.users.getBudgetPolicy(req.agent.orgId);
    const { orgUsd, userUsd } = await this.usage.spend(req.agent.orgId, req.agent.email || req.agent.username || null);
    return { ...routing, budget: this.usage.budgetVerdict(budgetPolicy, orgUsd, userUsd) };
  }

  // The LLM gateway reports one usage record per proxied model call → a usage_events row
  // (source="gateway") that feeds the Usage dashboard. Gateway-only, like /routing: require the
  // shared service secret in addition to the agent token, so a bare employee token can't forge
  // usage/cost rows (which would later poison per-org budgets).
  @Post("llm/usage")
  async llmUsage(@Req() req: any, @Body() b: any) {
    const secret = process.env.AIREINS_GATEWAY_SECRET || "";
    const presented = String(req.headers["x-reins-service"] || "");
    const ok = secret.length > 0 && presented.length === secret.length && timingSafeEqual(Buffer.from(presented), Buffer.from(secret));
    if (!ok) throw new ForbiddenException("gateway service secret required");
    await this.usage.recordGatewayUsage(req.agent.orgId, req.agent.email || req.agent.username || null, b || {});
    return { ok: true };
  }

  // Agent asks the human a free-form question (delivered to Slack) and blocks for the
  // typed answer. Different from /approvals (allow/deny) — this returns text.
  @Post("ask")
  async ask(@Req() req: any, @Body() b: any) {
    if (!req.agent.capabilities?.ask) return { answer: null, error: "ask is disabled for this user" };
    const question = String(b?.question || "").trim();
    if (!question) throw new BadRequestException("question required");
    const timeoutMs = Math.min(Math.max(Number(b?.timeoutMs) || 120000, 1000), 600000);
    const id = this.questions.create();
    const delivered = await this.dispatcher.askQuestion(id, req.agent.orgId, req.agent.id, question, b?.context);
    if (!delivered) {
      return { answer: null, error: "Could not deliver the question (Slack not connected, delivery disabled, or no Slack member ID set on My Agent)." };
    }
    const answer = await this.questions.awaitAnswer(id, timeoutMs);
    if (answer === null) return { answer: null, timedOut: true };
    return { answer };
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

  // Org-managed Claude Code permission rules ({ allow, deny, ask }) for the SessionStart hook to
  // merge into ~/.claude/settings.json — the org's allowlist/denylist propagates to every machine.
  @Post("permissions")
  permissions(@Req() req: any) {
    return this.users.getPermissions(req.agent.orgId);
  }

  @Post("policy/evaluate")
  async evaluate(@Req() req: any, @Body() b: any) {
    if (!req.agent.capabilities?.gate) return { decision: "allow", reason: "Reins gating disabled for this user." };
    const result = await this.policy.evaluate(req.agent.orgId, {
      toolName: b?.toolName,
      subject: b?.subject || b?.summary,
      risk: b?.risk,
    });
    let decision = result.decision;
    let reason = result.matchedRule?.description || `default ${decision}`;

    const rawHits = Array.isArray(b?.dlp) ? b.dlp.filter((h: any) => h && h.detector) : [];
    if (rawHits.length) {
      const overrides = await this.dlp.getPolicy(req.agent.orgId);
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
      const toRows = (hs: any[]) => hs.map((h: any) => ({ detector: h.detector, count: Number(h.count) || 1 }));
      const esc = hits.filter((h: any) => escSet.has(h.detector));
      const logged = hits.filter((h: any) => !escSet.has(h.detector));
      if (esc.length) this.dlp.record(req.agent.orgId, b?.toolName || "claude-code", req.agent.username || null, toRows(esc), "escalated").catch(() => {});
      if (logged.length) this.dlp.record(req.agent.orgId, b?.toolName || "claude-code", req.agent.username || null, toRows(logged), "logged").catch(() => {});
    }

    // Log instant auto-decisions to the audit (fire-and-forget — no added latency).
    if (decision === "allow" || decision === "deny") {
      this.approvals
        .logAuto({
          orgId: req.agent.orgId,
          userId: req.agent.id,
          toolName: b?.toolName,
          subject: b?.subject || b?.summary,
          risk: b?.risk,
          decision,
          reason,
        })
        .catch(() => {});
    }
    return { ...result, decision, reason, dlp: rawHits.length ? { hits: rawHits } : undefined };
  }

  // Tier 3: escalate. Create the approval, then walk the org's escalation ladder
  // (or broadcast to all channels if no ladder is set), falling back to on-timeout.
  @Post("approvals")
  async approval(@Req() req: any, @Body() b: any) {
    const timeoutMs = Math.min(Math.max(Number(b?.timeoutMs) || 120000, 1000), 600000);
    const orgId = req.agent.orgId;
    const userId = req.agent.id;
    const info = { toolName: b?.toolName, subject: b?.subject, summary: b?.summary, risk: b?.risk, cwd: b?.cwd };
    const id = await this.approvals.create({ orgId, userId, source: b?.source || "claude-code", ...info, sessionId: b?.sessionId });

    const chain = await this.approvals.getEscalationChain(orgId);
    let decided: string | null;
    if (!chain.length) {
      // Legacy: broadcast to every enabled channel at once, one timeout window.
      await this.dispatcher.present(id, orgId, userId, info);
      decided = await this.approvals.awaitDecision(id, timeoutMs);
    } else {
      // Ordered ladder: deliver step 1 now, schedule each later step at its predecessor's
      // window, and wait once for the total (capped at the hook's timeout). Cancel pending
      // deliveries the moment a decision arrives from any channel.
      let total = chain.reduce((s, st) => s + st.windowSec, 0) * 1000;
      total = Math.min(total, timeoutMs);
      const timers: any[] = [];
      this.dispatcher.presentVia(chain[0].channel, id, orgId, userId, info).catch(() => {});
      let at = 0;
      for (let i = 1; i < chain.length; i++) {
        at += chain[i - 1].windowSec * 1000;
        const ch = chain[i].channel;
        timers.push(setTimeout(() => this.dispatcher.presentVia(ch, id, orgId, userId, info).catch(() => {}), at));
      }
      decided = await this.approvals.awaitDecision(id, total);
      timers.forEach(clearTimeout);
    }
    if (decided) return { decision: decided, approvalId: id };

    const onTimeout = await this.approvals.getOrgTimeout(orgId);
    await this.approvals.resolve(id, onTimeout, "timeout");
    return { decision: onTimeout, approvalId: id, timedOut: true };
  }

  // DLP detection ingest for the prompt (UserPromptSubmit) and output (PostToolUse) hooks.
  // Metadata only — `dlp` is [{detector,count}]; the matched value never reaches here.
  @Post("dlp/event")
  async dlpEvent(@Req() req: any, @Body() b: any) {
    if (!req.agent.capabilities?.dlp) return { ok: true, recorded: 0 };
    const raw = Array.isArray(b?.dlp) ? b.dlp : Array.isArray(b?.hits) ? b.hits : [];
    const hits = raw.filter((h: any) => h && h.detector).map((h: any) => ({ detector: String(h.detector), count: Number(h.count) || 1 }));
    if (hits.length) {
      await this.dlp.record(req.agent.orgId, String(b?.source || "prompt"), req.agent.username || null, hits, String(b?.action || "logged"));
    }
    return { ok: true, recorded: hits.length };
  }

  // Per-detector action overrides + custom detectors for the hooks (prompt/output enforcement).
  @Post("dlp/policy")
  async dlpPolicy(@Req() req: any) {
    return { overrides: await this.dlp.getPolicy(req.agent.orgId), customDetectors: await this.dlp.customDetectors(req.agent.orgId) };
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
      // Forensic content-review tier: when the org+user `forensics` capability is on, retain the
      // flagged bodies — redacted (secrets→tokens, PII→masked) + encrypted. Off → scan-and-discard.
      const keepBodies = !!req.agent.capabilities?.forensics;
      const pol = keepBodies ? await this.dlp.getForensicsPolicy(req.agent.orgId) : null;
      const agg: Record<string, Record<string, number>> = {};
      for (const r of records) {
        const text = String(r.text || "").slice(0, 1_000_000);
        const hits = scanWith(text, dets);
        const src = otlpSource(r.event, text);
        if (keepBodies && (pol!.mode === "all" || hits.length)) {
          await this.dlp.storeBody(req.agent.orgId, req.agent.username || null, src, text, hits, dets, pol!.retentionDays);
        }
        if (!hits.length) continue;
        agg[src] = agg[src] || {};
        for (const h of hits) agg[src][h.detector] = (agg[src][h.detector] || 0) + h.count;
      }
      for (const [src, m] of Object.entries(agg)) {
        await this.dlp.record(req.agent.orgId, src, req.agent.username || null, Object.entries(m).map(([detector, count]) => ({ detector, count })), "logged");
      }
    } catch { /* never fail the exporter */ }
    return {}; // OTLP/HTTP success
  }

  // Notification-only (idle / non-blocking waits).
  @Post("notify")
  async notify(@Req() req: any, @Body() b: any) {
    await this.dispatcher.notify(req.agent.orgId, req.agent.id, b?.text || b?.message || "Your AI agent is waiting for input.");
    return { ok: true };
  }
}

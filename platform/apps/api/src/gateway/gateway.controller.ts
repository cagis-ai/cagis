import { BadRequestException, Body, Controller, Post, Req, UseGuards } from "@nestjs/common";
import { AgentTokenGuard } from "../common/agent-token.guard";
import { PolicyService } from "../policy/policy.service";
import { ApprovalsService } from "../approvals/approvals.service";
import { QuestionsService } from "../questions/questions.service";
import { DispatcherService } from "../slack/dispatcher.service";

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
  ) {}

  // Agent asks the human a free-form question (delivered to Slack) and blocks for the
  // typed answer. Different from /approvals (allow/deny) — this returns text.
  @Post("ask")
  async ask(@Req() req: any, @Body() b: any) {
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
  @Post("policy/evaluate")
  async evaluate(@Req() req: any, @Body() b: any) {
    const result = await this.policy.evaluate(req.agent.orgId, {
      toolName: b?.toolName,
      subject: b?.subject || b?.summary,
      risk: b?.risk,
    });
    // Log instant auto-decisions to the audit (fire-and-forget — no added latency).
    if (result.decision === "allow" || result.decision === "deny") {
      this.approvals
        .logAuto({
          orgId: req.agent.orgId,
          userId: req.agent.id,
          toolName: b?.toolName,
          subject: b?.subject || b?.summary,
          risk: b?.risk,
          decision: result.decision,
          reason: result.matchedRule?.description || `default ${result.decision}`,
        })
        .catch(() => {});
    }
    return result;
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

  // Notification-only (idle / non-blocking waits).
  @Post("notify")
  async notify(@Req() req: any, @Body() b: any) {
    await this.dispatcher.notify(req.agent.orgId, req.agent.id, b?.text || b?.message || "Your AI agent is waiting for input.");
    return { ok: true };
  }
}

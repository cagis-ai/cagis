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

  // Tier 3: escalate. Create the approval, then wait for a decision (dashboard /
  // Slack) or fall back to the org's on-timeout behavior.
  @Post("approvals")
  async approval(@Req() req: any, @Body() b: any) {
    const timeoutMs = Math.min(Math.max(Number(b?.timeoutMs) || 120000, 1000), 600000);
    const id = await this.approvals.create({
      orgId: req.agent.orgId,
      userId: req.agent.id,
      source: b?.source || "claude-code",
      toolName: b?.toolName,
      summary: b?.summary,
      subject: b?.subject,
      risk: b?.risk,
      cwd: b?.cwd,
      sessionId: b?.sessionId,
    });

    // Deliver to Slack (DM with Approve/Deny buttons) — no-op while delivery is dormant.
    await this.dispatcher.present(id, req.agent.orgId, req.agent.id, {
      toolName: b?.toolName,
      subject: b?.subject,
      summary: b?.summary,
      risk: b?.risk,
      cwd: b?.cwd,
    });
    const decided = await this.approvals.awaitDecision(id, timeoutMs);
    if (decided) return { decision: decided, approvalId: id };

    const onTimeout = await this.approvals.getOrgTimeout(req.agent.orgId);
    await this.approvals.resolve(id, onTimeout, "timeout");
    return { decision: onTimeout, approvalId: id, timedOut: true };
  }

  // Notification-only (idle / non-blocking waits).
  @Post("notify")
  async notify(@Req() req: any, @Body() b: any) {
    await this.dispatcher.notify(req.agent.orgId, req.agent.slackUserId, b?.text || b?.message || "Your AI agent is waiting for input.");
    return { ok: true };
  }
}

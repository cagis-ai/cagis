// A single tenant's Slack connection (Bolt, Socket Mode). One instance per org's
// Slack app/tokens. The ChannelManager owns one of these per enabled Slack channel.

import Bolt from "@slack/bolt";
import type { ApprovalRequest, Decision } from "../types.ts";
import { log } from "../logger.ts";

const { App } = Bolt;
const MAX_SUBJECT = 1500;

type ResolveFn = (id: string, outcome: Decision) => boolean;

export class SlackConnection {
  private app: InstanceType<typeof App>;
  private resolveFn: ResolveFn;
  private dmCache = new Map<string, string>();
  private messages = new Map<string, { channel: string; ts: string; target?: string }>();
  connected = false;

  constructor(botToken: string, appToken: string, resolveFn: ResolveFn) {
    this.resolveFn = resolveFn;
    this.app = new App({ token: botToken, appToken, socketMode: true, logLevel: "error" as Bolt.LogLevel });
    this.registerHandlers();
  }

  private registerHandlers(): void {
    this.app.action("approve", async ({ ack, body }) => {
      await ack();
      this.onClick(body, "allow");
    });
    this.app.action("deny", async ({ ack, body }) => {
      await ack();
      this.onClick(body, "deny");
    });
  }

  private onClick(body: any, decision: "allow" | "deny"): void {
    const id: string | undefined = body?.actions?.[0]?.value;
    if (!id) return;
    const clicker: string | undefined = body?.user?.id;
    const stored = this.messages.get(id);
    if (stored?.target && clicker && stored.target !== clicker) {
      log.warn(`slack: ${clicker} tried to decide ${id} (meant for ${stored.target}); ignoring`);
      return;
    }
    const who = body?.user?.name || body?.user?.username || clicker || "slack-user";
    const outcome: Decision = {
      decision,
      by: `slack:${who}`,
      at: new Date().toISOString(),
      reason: `${decision === "allow" ? "Approved" : "Denied"} by ${who} via Slack`,
    };
    if (!this.resolveFn(id, outcome)) log.warn(`slack: tap for ${id} arrived after it was already settled`);
  }

  async start(): Promise<void> {
    await this.app.start();
    this.connected = true;
  }

  async stop(): Promise<void> {
    try {
      await this.app.stop();
    } catch {
      /* ignore */
    }
    this.connected = false;
  }

  private async dmChannelFor(slackUserId: string): Promise<string> {
    const cached = this.dmCache.get(slackUserId);
    if (cached) return cached;
    const res: any = await this.app.client.conversations.open({ users: slackUserId });
    const ch = res.channel.id;
    this.dmCache.set(slackUserId, ch);
    return ch;
  }

  async present(req: ApprovalRequest): Promise<void> {
    const target = req.targetSlackUserId;
    if (!target) {
      log.error(`slack: approval ${req.id} has no target Slack user; cannot deliver`);
      return;
    }
    const channel = await this.dmChannelFor(target);
    const res: any = await this.app.client.chat.postMessage({
      channel,
      text: `<@${target}> Approval needed: ${req.toolName} — ${req.summary}`,
      blocks: this.buildBlocks(req, target),
    });
    this.messages.set(req.id, { channel: res.channel, ts: res.ts, target });
  }

  async settle(id: string, outcome: Decision): Promise<void> {
    const m = this.messages.get(id);
    if (!m) return;
    this.messages.delete(id);
    const expired = outcome.by === "system";
    const ask = outcome.decision === "ask";
    const icon = outcome.decision === "allow" ? "✅" : ask ? "↪️" : expired ? "⏱️" : "⛔";
    const verb = outcome.decision === "allow" ? "Approved" : ask ? "Returned to the AI tool — answer there" : expired ? "Expired" : "Denied";
    await this.app.client.chat.update({
      channel: m.channel,
      ts: m.ts,
      text: `${verb}: ${id}`,
      blocks: [{ type: "section", text: { type: "mrkdwn", text: `${icon} *${verb}*\n${outcome.reason ?? ""}` } }],
    });
  }

  async notify(slackUserId: string, text: string): Promise<void> {
    const channel = await this.dmChannelFor(slackUserId);
    await this.app.client.chat.postMessage({ channel, text });
  }

  private buildBlocks(req: ApprovalRequest, target: string): unknown[] {
    const riskIcon = req.risk === "high" ? "🔴" : req.risk === "medium" ? "🟠" : "🟢";
    const blocks: unknown[] = [
      { type: "header", text: { type: "plain_text", text: `🔐 Approval needed — ${req.source}` } },
      { type: "section", text: { type: "mrkdwn", text: `<@${target}>\n*Tool:* \`${req.toolName}\`\n*Action:* ${req.summary}` } },
    ];
    if (req.subject) {
      const subj = req.subject.length > MAX_SUBJECT ? req.subject.slice(0, MAX_SUBJECT) + " …(truncated)" : req.subject;
      blocks.push({ type: "section", text: { type: "mrkdwn", text: "```\n" + subj + "\n```" } });
    }
    blocks.push({
      type: "section",
      fields: [
        { type: "mrkdwn", text: `*Risk:* ${riskIcon} ${req.risk}` },
        { type: "mrkdwn", text: `*Dir:* ${req.cwd ?? "—"}` },
      ],
    });
    blocks.push({
      type: "actions",
      block_id: `approval_${req.id}`,
      elements: [
        { type: "button", action_id: "approve", style: "primary", text: { type: "plain_text", text: "✅ Approve" }, value: req.id },
        { type: "button", action_id: "deny", style: "danger", text: { type: "plain_text", text: "⛔ Deny" }, value: req.id },
      ],
    });
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: `expires in ~${Math.round(req.timeoutMs / 1000)}s · id \`${req.id}\`` }],
    });
    return blocks;
  }
}

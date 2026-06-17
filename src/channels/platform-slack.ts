// Platform Slack connection for OAuth-installed tenants. One shared Socket Mode
// connection (platform app-level token) receives interactivity from EVERY
// workspace that installed the app; messages are posted/updated using each
// tenant's own OAuth bot token (per-call token override). Manual (paste-token)
// tenants keep their own per-org SlackConnection instead.

import Bolt from "@slack/bolt";
import type { ApprovalRequest, Decision } from "../types.ts";
import { log } from "../logger.ts";

const { App } = Bolt;
const MAX_SUBJECT = 1500;

type ResolveFn = (id: string, outcome: Decision) => boolean;

export class PlatformSlack {
  private app: InstanceType<typeof App>;
  private resolveFn: ResolveFn;
  private teamTokens = new Map<string, string>(); // teamId -> bot token
  private messages = new Map<string, { botToken: string; channel: string; ts: string; target?: string }>();
  private started = false;

  constructor(platformAppToken: string, resolveFn: ResolveFn) {
    this.resolveFn = resolveFn;
    this.app = new App({
      appToken: platformAppToken,
      socketMode: true,
      logLevel: "error" as Bolt.LogLevel,
      authorize: async ({ teamId }: any) => {
        const botToken = teamId ? this.teamTokens.get(teamId) : undefined;
        if (!botToken) throw new Error(`no installed token for team ${teamId}`);
        return { botToken };
      },
    });
    this.app.action("approve", async ({ ack, body }) => {
      await ack();
      this.onClick(body, "allow");
    });
    this.app.action("deny", async ({ ack, body }) => {
      await ack();
      this.onClick(body, "deny");
    });
  }

  addTeam(teamId: string, botToken: string): void {
    if (teamId && botToken) this.teamTokens.set(teamId, botToken);
  }
  removeTeamByToken(botToken: string): void {
    for (const [t, b] of this.teamTokens) if (b === botToken) this.teamTokens.delete(t);
  }
  hasTeams(): boolean {
    return this.teamTokens.size > 0;
  }
  async ensureStarted(): Promise<void> {
    if (this.started) return;
    await this.app.start();
    this.started = true;
    log.info("channels: platform Slack (OAuth) socket up");
  }

  private onClick(body: any, decision: "allow" | "deny"): void {
    const id: string | undefined = body?.actions?.[0]?.value;
    if (!id) return;
    const clicker: string | undefined = body?.user?.id;
    const stored = this.messages.get(id);
    if (stored?.target && clicker && stored.target !== clicker) {
      log.warn(`slack(oauth): ${clicker} tried to decide ${id} (meant for ${stored.target}); ignoring`);
      return;
    }
    const who = body?.user?.name || body?.user?.username || clicker || "slack-user";
    const outcome: Decision = {
      decision,
      by: `slack:${who}`,
      at: new Date().toISOString(),
      reason: `${decision === "allow" ? "Approved" : "Denied"} by ${who} via Slack`,
    };
    if (!this.resolveFn(id, outcome)) log.warn(`slack(oauth): tap for ${id} after it was settled`);
  }

  private async dmChannel(botToken: string, slackUserId: string): Promise<string> {
    const res: any = await this.app.client.conversations.open({ token: botToken, users: slackUserId });
    return res.channel.id;
  }

  async present(req: ApprovalRequest, botToken: string): Promise<void> {
    const target = req.targetSlackUserId;
    if (!target) return;
    const channel = await this.dmChannel(botToken, target);
    const res: any = await this.app.client.chat.postMessage({
      token: botToken,
      channel,
      text: `<@${target}> Approval needed: ${req.toolName} — ${req.summary}`,
      blocks: this.buildBlocks(req, target),
    });
    this.messages.set(req.id, { botToken, channel: res.channel, ts: res.ts, target });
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
      token: m.botToken,
      channel: m.channel,
      ts: m.ts,
      text: `${verb}: ${id}`,
      blocks: [{ type: "section", text: { type: "mrkdwn", text: `${icon} *${verb}*\n${outcome.reason ?? ""}` } }],
    });
  }

  async notify(botToken: string, target: string, text: string): Promise<void> {
    const channel = await this.dmChannel(botToken, target);
    await this.app.client.chat.postMessage({ token: botToken, channel, text });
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
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `expires in ~${Math.round(req.timeoutMs / 1000)}s · id \`${req.id}\`` }] });
    return blocks;
  }
}

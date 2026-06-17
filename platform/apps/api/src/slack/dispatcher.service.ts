import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { App, LogLevel } from "@slack/bolt";
import { ChannelsService } from "../channels/channels.service";
import { UsersService } from "../users/users.service";
import { ApprovalsService } from "../approvals/approvals.service";
import { QuestionsService } from "../questions/questions.service";
import { dmUser, updateMessage } from "./slack-api";

type PresentInfo = { toolName?: string; subject?: string; summary?: string; risk?: string; cwd?: string };

function truncate(s: string, n: number) {
  return s.length > n ? s.slice(0, n) + "…" : s;
}

function approvalBlocks(approvalId: string, info: PresentInfo, mention: string) {
  const lines = [
    `*Tool:* ${info.toolName || "?"}`,
    info.subject ? `*Action:* \`${truncate(info.subject, 300)}\`` : null,
    info.cwd ? `*Dir:* ${info.cwd}` : null,
    info.risk ? `*Risk:* ${info.risk}` : null,
  ]
    .filter(Boolean)
    .join("\n");
  const head = mention ? `${mention} — ` : "";
  return [
    { type: "section", text: { type: "mrkdwn", text: `${head}:warning: *An AI agent needs your approval*\n${lines}` } },
    {
      type: "actions",
      elements: [
        { type: "button", action_id: "approve", style: "primary", text: { type: "plain_text", text: "Approve" }, value: approvalId },
        { type: "button", action_id: "deny", style: "danger", text: { type: "plain_text", text: "Deny" }, value: approvalId },
      ],
    },
  ];
}

// The Slack delivery engine. Posting a DM and receiving the button click require a
// Socket Mode connection; that would distribute events with the still-live lean
// broker (same app token), so the socket only starts when ENABLE_SLACK_DELIVERY=1
// (flip at cutover, once the lean broker is retired). Dormant otherwise — approvals
// still resolve via the dashboard or timeout.
@Injectable()
export class DispatcherService implements OnModuleInit {
  private readonly log = new Logger("SlackDispatcher");
  private readonly enabled = process.env.ENABLE_SLACK_DELIVERY === "1";
  private readonly msgRefs = new Map<string, { botToken: string; channel: string; ts: string }>();
  private readonly askMsgRefs = new Map<string, { botToken: string; channel: string; ts: string }>();
  private readonly qText = new Map<string, string>();
  private readonly apps = new Map<string, App>();

  constructor(
    private readonly channels: ChannelsService,
    private readonly users: UsersService,
    private readonly approvals: ApprovalsService,
    private readonly questions: QuestionsService,
  ) {}

  async onModuleInit() {
    // Every resolution path (dashboard click, Slack button, timeout) flows through
    // ApprovalsService.resolve → this hook updates the Slack message to match.
    this.approvals.setSettleHook((id, decision, decidedBy) => {
      this.settle(id, decision, decidedBy).catch((e) => this.log.warn(`settle failed: ${e.message}`));
    });
    if (!this.enabled) {
      this.log.log("Slack delivery DORMANT (set ENABLE_SLACK_DELIVERY=1 at cutover to enable button delivery)");
      return;
    }
    await this.startSockets();
  }

  private async startSockets() {
    const channels = await this.channels.allEnabledSlack();
    for (const ch of channels) {
      const cfg: any = ch.config || {};
      if (!cfg.bot_token || !cfg.app_token) continue;
      try {
        const app = new App({ token: cfg.bot_token, appToken: cfg.app_token, socketMode: true, logLevel: LogLevel.ERROR });
        const handler = (decision: "allow" | "deny") => async ({ ack, body, action }: any) => {
          await ack();
          const approvalId = action?.value;
          const who = body?.user?.username || body?.user?.id || "slack";
          if (approvalId) await this.approvals.resolve(approvalId, decision, `slack:${who}`);
        };
        app.action("approve", handler("allow"));
        app.action("deny", handler("deny"));
        // ask_human: the "Answer" button opens a modal; submitting it resolves the question.
        app.action("ask_answer", async ({ ack, body, client }: any) => {
          await ack();
          const questionId = body?.actions?.[0]?.value;
          if (!questionId) return;
          try {
            await client.views.open({
              trigger_id: body.trigger_id,
              view: {
                type: "modal",
                callback_id: "ask_modal",
                private_metadata: questionId,
                title: { type: "plain_text", text: "Answer your agent" },
                submit: { type: "plain_text", text: "Send" },
                close: { type: "plain_text", text: "Cancel" },
                blocks: [
                  { type: "section", text: { type: "mrkdwn", text: this.qText.get(questionId) || "Your agent asked a question." } },
                  { type: "input", block_id: "ans", label: { type: "plain_text", text: "Your answer" }, element: { type: "plain_text_input", action_id: "val", multiline: true } },
                ],
              },
            });
          } catch (e: any) {
            this.log.error(`views.open failed: ${e.message}`);
          }
        });
        app.view("ask_modal", async ({ ack, view }: any) => {
          await ack();
          const questionId = view?.private_metadata;
          const answer = view?.state?.values?.ans?.val?.value || "";
          if (questionId) {
            this.questions.resolve(questionId, answer);
            this.settleQuestion(questionId, answer).catch((e) => this.log.warn(`settle question failed: ${e.message}`));
          }
        });
        await app.start();
        this.apps.set(ch.orgId, app);
        this.log.log(`Slack socket up for org ${ch.orgId}`);
      } catch (e: any) {
        this.log.error(`Slack socket failed for org ${ch.orgId}: ${e.message}`);
      }
    }
  }

  // Deliver an approval as a DM with Approve/Deny buttons. No-op when dormant.
  async present(approvalId: string, orgId: string, userId: string, info: PresentInfo) {
    if (!this.enabled) return;
    try {
      const ch = await this.channels.findEnabledSlack(orgId);
      const botToken = (ch?.config as any)?.bot_token;
      const user = await this.users.findById(userId);
      if (!botToken || !user?.slackUserId) {
        this.log.warn(`cannot deliver ${approvalId}: missing ${!botToken ? "channel" : "slack id"}`);
        return;
      }
      const mention = `<@${user.slackUserId}>`;
      const ref = await dmUser(botToken, user.slackUserId, `🔔 ${mention} approval needed: ${info.toolName || "tool"}`, approvalBlocks(approvalId, info, mention));
      if (ref) this.msgRefs.set(approvalId, { botToken, channel: ref.channel, ts: ref.ts });
    } catch (e: any) {
      this.log.error(`present ${approvalId} failed: ${e.message}`);
    }
  }

  private async settle(approvalId: string, decision: string, decidedBy: string) {
    const ref = this.msgRefs.get(approvalId);
    if (!ref) return;
    this.msgRefs.delete(approvalId);
    const emoji = decision === "allow" ? ":white_check_mark:" : decision === "deny" ? ":no_entry:" : ":hourglass:";
    await updateMessage(ref.botToken, ref.channel, ref.ts, `${emoji} ${decision} (by ${decidedBy})`, [
      { type: "section", text: { type: "mrkdwn", text: `${emoji} *${decision}* — decided by ${decidedBy}` } },
    ]);
  }

  async notify(orgId: string, slackUserId: string | null | undefined, text: string) {
    if (!this.enabled || !slackUserId) return;
    try {
      const ch = await this.channels.findEnabledSlack(orgId);
      const botToken = (ch?.config as any)?.bot_token;
      if (botToken) await dmUser(botToken, slackUserId, `<@${slackUserId}> ${text}`);
    } catch (e: any) {
      this.log.warn(`notify failed: ${e.message}`);
    }
  }

  // Deliver a free-form question as a DM with an "Answer" button → modal. No-op when dormant.
  async askQuestion(id: string, orgId: string, userId: string, question: string, context?: string): Promise<boolean> {
    if (!this.enabled) return false;
    try {
      const ch = await this.channels.findEnabledSlack(orgId);
      const botToken = (ch?.config as any)?.bot_token;
      const user = await this.users.findById(userId);
      if (!botToken || !user?.slackUserId) return false;
      const quoted = question.replace(/\n/g, "\n>");
      this.qText.set(id, `*Your agent asks:*\n>${quoted}` + (context ? `\n\n_${truncate(context, 300)}_` : ""));
      const mention = `<@${user.slackUserId}>`;
      const blocks = [
        { type: "section", text: { type: "mrkdwn", text: `${mention} :robot_face: *Your AI agent has a question:*\n>${quoted}` } },
        { type: "actions", elements: [{ type: "button", action_id: "ask_answer", style: "primary", text: { type: "plain_text", text: "✍️ Answer" }, value: id }] },
      ];
      const ref = await dmUser(botToken, user.slackUserId, `🤖 ${mention} your agent has a question`, blocks);
      if (ref) this.askMsgRefs.set(id, { botToken, channel: ref.channel, ts: ref.ts });
      return true;
    } catch (e: any) {
      this.log.error(`askQuestion ${id} failed: ${e.message}`);
      return false;
    }
  }

  private async settleQuestion(id: string, answer: string) {
    const ref = this.askMsgRefs.get(id);
    this.askMsgRefs.delete(id);
    this.qText.delete(id);
    if (!ref) return;
    const shown = (answer || "(no answer)").replace(/\n/g, "\n>");
    await updateMessage(ref.botToken, ref.channel, ref.ts, ":white_check_mark: Answered", [
      { type: "section", text: { type: "mrkdwn", text: `:white_check_mark: *You answered:*\n>${shown}` } },
    ]);
  }
}

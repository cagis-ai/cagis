import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { App, LogLevel } from "@slack/bolt";
import { ChannelsService } from "../channels/channels.service";
import { UsersService } from "../users/users.service";
import { ApprovalsService } from "../approvals/approvals.service";
import { QuestionsService } from "../questions/questions.service";
import { dmUser, updateMessage } from "./slack-api";
import * as tg from "../telegram/telegram-api";
import * as twilio from "../twilio/twilio-api";
import * as teams from "../teams/teams-api";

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

// Multi-channel delivery engine. Each real-time channel needs a way to RECEIVE the human's
// reply: Slack via Socket Mode (ENABLE_SLACK_DELIVERY), Telegram via getUpdates long-poll
// (ENABLE_TELEGRAM_DELIVERY) — both outbound, no public webhook. Only ONE instance should run
// each, or providers split the events. Dormant channels still resolve via dashboard/timeout.
@Injectable()
export class DispatcherService implements OnModuleInit {
  private readonly log = new Logger("Dispatcher");
  private readonly enabledSlack = process.env.ENABLE_SLACK_DELIVERY === "1";
  private readonly enabledTelegram = process.env.ENABLE_TELEGRAM_DELIVERY === "1";
  private readonly enabledTwilio = process.env.ENABLE_TWILIO_DELIVERY === "1";
  private readonly enabledTeams = process.env.ENABLE_TEAMS_DELIVERY === "1";
  private readonly msgRefs = new Map<string, { botToken: string; channel: string; ts: string }>();
  private readonly askMsgRefs = new Map<string, { botToken: string; channel: string; ts: string }>();
  private readonly qText = new Map<string, string>();
  private readonly apps = new Map<string, App>();
  // Telegram refs
  private readonly tgRefs = new Map<string, { token: string; chatId: string | number; messageId: number }>();
  private readonly tgAskRefs = new Map<string, { token: string; chatId: string | number; messageId: number }>();
  private readonly tgAskByMsg = new Map<number, string>();
  private readonly tgPollers = new Map<string, { stop: boolean }>();
  // Twilio: normalized phone -> approvalId we last messaged; the inbound reply resolves it.
  private readonly phoneToApproval = new Map<string, string>();

  constructor(
    private readonly channels: ChannelsService,
    private readonly users: UsersService,
    private readonly approvals: ApprovalsService,
    private readonly questions: QuestionsService,
  ) {}

  async onModuleInit() {
    // Every resolution path (dashboard, Slack button, Telegram button, timeout) flows through
    // ApprovalsService.resolve → update the matching message on every channel it was sent to.
    this.approvals.setSettleHook((id, decision, decidedBy) => {
      this.settle(id, decision, decidedBy).catch((e) => this.log.warn(`slack settle failed: ${e.message}`));
      this.settleTelegram(id, decision, decidedBy).catch((e) => this.log.warn(`telegram settle failed: ${e.message}`));
    });
    if (!this.enabledSlack && !this.enabledTelegram && !this.enabledTwilio && !this.enabledTeams) {
      this.log.log("Delivery DORMANT (set ENABLE_SLACK_DELIVERY / ENABLE_TELEGRAM_DELIVERY / ENABLE_TWILIO_DELIVERY / ENABLE_TEAMS_DELIVERY = 1)");
      return;
    }
    if (this.enabledSlack) await this.startSockets();
    if (this.enabledTelegram) await this.startTelegram();
  }

  // ---------------- Slack ----------------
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

  private async presentSlack(approvalId: string, orgId: string, userId: string, info: PresentInfo): Promise<boolean> {
    try {
      const ch = await this.channels.findEnabledSlack(orgId);
      const botToken = (ch?.config as any)?.bot_token;
      const user = await this.users.findById(userId);
      if (!botToken || !user?.slackUserId) {
        this.log.warn(`slack: cannot deliver ${approvalId}: missing ${!botToken ? "channel" : "slack id"}`);
        return false;
      }
      const mention = `<@${user.slackUserId}>`;
      const ref = await dmUser(botToken, user.slackUserId, `🔔 ${mention} approval needed: ${info.toolName || "tool"}`, approvalBlocks(approvalId, info, mention));
      if (ref) {
        this.msgRefs.set(approvalId, { botToken, channel: ref.channel, ts: ref.ts });
        return true;
      }
      return false;
    } catch (e: any) {
      this.log.error(`present ${approvalId} failed: ${e.message}`);
      return false;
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

  private async notifySlack(orgId: string, slackUserId: string, text: string) {
    try {
      const ch = await this.channels.findEnabledSlack(orgId);
      const botToken = (ch?.config as any)?.bot_token;
      if (botToken) await dmUser(botToken, slackUserId, `<@${slackUserId}> ${text}`);
    } catch (e: any) {
      this.log.warn(`slack notify failed: ${e.message}`);
    }
  }

  private async askQuestionSlack(id: string, orgId: string, userId: string, question: string, context?: string): Promise<boolean> {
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
      return !!ref;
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

  // ---------------- Telegram ----------------
  private async startTelegram() {
    const channels = await this.channels.allEnabledTelegram();
    for (const ch of channels) {
      const token = (ch.config as any)?.bot_token;
      if (!token) continue;
      this.pollTelegram(ch.orgId, token);
      this.log.log(`Telegram poller up for org ${ch.orgId}`);
    }
  }

  private pollTelegram(orgId: string, token: string) {
    const state = { stop: false };
    this.tgPollers.set(orgId, state);
    let offset = 0;
    (async () => {
      while (!state.stop) {
        const { updates, nextOffset } = await tg.getUpdates(token, offset, 50);
        offset = nextOffset;
        for (const u of updates) {
          try {
            if (u.callback_query) {
              const cq = u.callback_query;
              await tg.answerCallback(token, cq.id);
              const [action, id] = String(cq.data || "").split(":");
              const who = cq.from?.username || cq.from?.id || "telegram";
              if (id && (action === "approve" || action === "deny")) {
                await this.approvals.resolve(id, action === "approve" ? "allow" : "deny", `telegram:${who}`);
              }
            } else if (u.message) {
              const msg = u.message;
              if (msg.reply_to_message) {
                const qId = this.tgAskByMsg.get(msg.reply_to_message.message_id);
                if (qId) {
                  const answer = msg.text || "";
                  this.questions.resolve(qId, answer);
                  this.settleQuestionTelegram(qId, answer).catch(() => {});
                }
              } else if (msg.chat?.id) {
                // Any direct message → reply with the chat id so the user can register it on My Agent.
                tg.sendMessage(token, msg.chat.id, `👋 Reins bot here. Your Telegram chat ID is:\n${msg.chat.id}\n\nPaste it into the dashboard → My Agent → Telegram to receive approval requests here.`).catch(() => {});
              }
            }
          } catch (e: any) {
            this.log.warn(`telegram update skipped: ${e.message}`);
          }
        }
      }
    })().catch((e) => this.log.error(`telegram poll failed for ${orgId}: ${e?.message || e}`));
  }

  private async presentTelegram(approvalId: string, orgId: string, userId: string, info: PresentInfo): Promise<boolean> {
    try {
      const ch = await this.channels.findEnabledTelegram(orgId);
      const token = (ch?.config as any)?.bot_token;
      const user = await this.users.findById(userId);
      if (!token || !user?.telegramChatId) return false;
      const lines = [
        `Tool: ${info.toolName || "?"}`,
        info.subject ? `Action: ${truncate(info.subject, 300)}` : null,
        info.cwd ? `Dir: ${info.cwd}` : null,
        info.risk ? `Risk: ${info.risk}` : null,
      ]
        .filter(Boolean)
        .join("\n");
      const ref = await tg.sendMessage(token, user.telegramChatId, `⚠️ An AI agent needs your approval\n${lines}`, [
        [{ text: "✅ Approve", data: `approve:${approvalId}` }, { text: "⛔ Deny", data: `deny:${approvalId}` }],
      ]);
      if (ref) {
        this.tgRefs.set(approvalId, { token, chatId: ref.chatId, messageId: ref.messageId });
        return true;
      }
      return false;
    } catch (e: any) {
      this.log.error(`telegram present ${approvalId} failed: ${e.message}`);
      return false;
    }
  }

  private async settleTelegram(approvalId: string, decision: string, decidedBy: string) {
    const r = this.tgRefs.get(approvalId);
    if (!r) return;
    this.tgRefs.delete(approvalId);
    const emoji = decision === "allow" ? "✅" : decision === "deny" ? "⛔" : "⌛";
    await tg.editMessage(r.token, r.chatId, r.messageId, `${emoji} ${decision} — decided by ${decidedBy}`);
  }

  private async notifyTelegram(orgId: string, user: any, text: string) {
    try {
      if (!user?.telegramChatId) return;
      const ch = await this.channels.findEnabledTelegram(orgId);
      const token = (ch?.config as any)?.bot_token;
      if (token) await tg.sendMessage(token, user.telegramChatId, text);
    } catch (e: any) {
      this.log.warn(`telegram notify failed: ${e.message}`);
    }
  }

  private async askQuestionTelegram(id: string, orgId: string, userId: string, question: string, context?: string): Promise<boolean> {
    try {
      const ch = await this.channels.findEnabledTelegram(orgId);
      const token = (ch?.config as any)?.bot_token;
      const user = await this.users.findById(userId);
      if (!token || !user?.telegramChatId) return false;
      const text = `🤖 Your AI agent asks:\n${question}` + (context ? `\n\n${truncate(context, 300)}` : "") + `\n\n↩️ Reply to this message with your answer.`;
      const ref = await tg.sendMessage(token, user.telegramChatId, text, undefined, true);
      if (ref) {
        this.tgAskRefs.set(id, { token, chatId: ref.chatId, messageId: ref.messageId });
        this.tgAskByMsg.set(ref.messageId, id);
      }
      return !!ref;
    } catch (e: any) {
      this.log.error(`telegram askQuestion ${id} failed: ${e.message}`);
      return false;
    }
  }

  private async settleQuestionTelegram(id: string, answer: string) {
    const r = this.tgAskRefs.get(id);
    if (!r) return;
    this.tgAskRefs.delete(id);
    this.tgAskByMsg.delete(r.messageId);
    await tg.editMessage(r.token, r.chatId, r.messageId, `✅ You answered: ${truncate(answer || "(no answer)", 300)}`);
  }

  // ---------------- Twilio (SMS / WhatsApp) ----------------
  private async presentTwilio(mode: "sms" | "whatsapp", approvalId: string, orgId: string, userId: string, info: PresentInfo): Promise<boolean> {
    try {
      const ch = await this.channels.findEnabledTwilio(orgId);
      const cfg: any = ch?.config || {};
      const user = await this.users.findById(userId);
      if (!cfg.account_sid || !cfg.auth_token || !user?.phone) return false;
      const wa = (n: string) => (n.startsWith("whatsapp:") ? n : `whatsapp:${n}`);
      const from = mode === "whatsapp" ? (cfg.whatsapp_from ? wa(cfg.whatsapp_from) : "") : cfg.sms_from || "";
      if (!from) return false;
      const to = mode === "whatsapp" ? wa(user.phone) : user.phone;
      const detail = [info.toolName ? `Tool: ${info.toolName}` : null, info.subject ? `Action: ${truncate(info.subject, 180)}` : null, info.risk ? `Risk: ${info.risk}` : null]
        .filter(Boolean)
        .join(" | ");
      const body = `Reins: an AI agent needs your approval. ${detail}\nReply ALLOW or DENY.`;
      const ok = await twilio.sendMessage(cfg.account_sid, cfg.auth_token, from, to, body);
      if (ok) this.phoneToApproval.set(twilio.normalizePhone(user.phone), approvalId);
      return ok;
    } catch (e: any) {
      this.log.error(`twilio present ${approvalId} failed: ${e.message}`);
      return false;
    }
  }

  // Inbound SMS/WhatsApp reply (from the public webhook) → resolve the approval last sent to that phone.
  handleTwilioReply(from: string, body: string) {
    const phone = twilio.normalizePhone(from);
    const decision = twilio.parseDecision(body);
    const approvalId = this.phoneToApproval.get(phone);
    if (!decision || !approvalId) return;
    this.phoneToApproval.delete(phone);
    this.approvals.resolve(approvalId, decision, `twilio:${phone}`).catch(() => {});
  }

  // Place a voice call; the approvalId is carried in the TwiML callback URL (no phone map needed).
  private async presentTwilioVoice(approvalId: string, orgId: string, userId: string): Promise<boolean> {
    try {
      const ch = await this.channels.findEnabledTwilio(orgId);
      const cfg: any = ch?.config || {};
      const user = await this.users.findById(userId);
      const base = (process.env.TWILIO_PUBLIC_BASE || "").replace(/\/+$/, "");
      const secret = process.env.TWILIO_WEBHOOK_SECRET || "";
      if (!cfg.account_sid || !cfg.auth_token || !cfg.sms_from || !user?.phone || !base) return false;
      const url = `${base}/v1/twilio/voice/${approvalId}?s=${encodeURIComponent(secret)}`;
      return twilio.makeCall(cfg.account_sid, cfg.auth_token, cfg.sms_from, user.phone, url);
    } catch (e: any) {
      this.log.error(`twilio voice ${approvalId} failed: ${e.message}`);
      return false;
    }
  }

  // Verify an inbound Twilio request's X-Twilio-Signature. Returns false ONLY when a signature
  // is present but invalid (→ reject); true otherwise (no signature / unresolved token → the
  // caller still requires the URL secret, so this is strict-when-possible defense-in-depth).
  async verifyTwilio(publicUrl: string, params: any, signature: string): Promise<boolean> {
    if (!signature) return true;
    const ch = await this.channels.findTwilioByNumber(params?.To || "");
    const authToken = (ch?.config as any)?.auth_token;
    if (!authToken) return true; // can't resolve token → rely on the URL secret
    return twilio.validateSignature(authToken, publicUrl, params, signature);
  }

  // DTMF from the voice Gather webhook → resolve (1 = approve, 2 = deny).
  handleVoiceGather(approvalId: string, digits: string) {
    const d = String(digits || "").trim();
    const decision = d === "1" ? "allow" : d === "2" ? "deny" : null;
    if (decision) this.approvals.resolve(approvalId, decision, "twilio:voice").catch(() => {});
  }

  // ---------------- Microsoft Teams (Bot Framework) ----------------
  private async presentTeams(approvalId: string, orgId: string, userId: string, info: PresentInfo): Promise<boolean> {
    try {
      const ch = await this.channels.findEnabledTeams(orgId);
      const cfg: any = ch?.config || {};
      const user = await this.users.findById(userId);
      const ref: any = user?.teamsRef;
      if (!cfg.app_id || !cfg.app_password || !ref?.serviceUrl || !ref?.conversationId) return false;
      const token = await teams.getToken(cfg.app_id, cfg.app_password);
      if (!token) return false;
      const detail = [info.toolName ? `Tool: ${info.toolName}` : null, info.subject ? `Action: ${truncate(info.subject, 200)}` : null, info.risk ? `Risk: ${info.risk}` : null]
        .filter(Boolean)
        .join("\n");
      return teams.sendActivity(ref.serviceUrl, token, ref.conversationId, teams.approvalCard(`⚠️ An AI agent needs your approval\n${detail}`, approvalId));
    } catch (e: any) {
      this.log.error(`teams present ${approvalId} failed: ${e.message}`);
      return false;
    }
  }

  // Inbound Teams activity (public webhook): an Approve/Deny card submit → resolve; a plain
  // message containing the user's link code → store the conversation reference on that user.
  async handleTeamsActivity(activity: any) {
    try {
      const val = activity?.value;
      if (val && val.approvalId && (val.action === "approve" || val.action === "deny")) {
        await this.approvals.resolve(val.approvalId, val.action === "approve" ? "allow" : "deny", "teams");
        return;
      }
      if (activity?.type !== "message") return;
      const serviceUrl = activity.serviceUrl;
      const conversationId = activity.conversation?.id;
      if (!serviceUrl || !conversationId) return;
      const botId = String(activity.recipient?.id || "").replace(/^28:/, "");
      const ch = await this.channels.findTeamsByAppId(botId);
      const cfg: any = ch?.config || {};
      if (!cfg.app_id || !cfg.app_password) return;
      const token = await teams.getToken(cfg.app_id, cfg.app_password);
      const code = String(activity.text || "").trim().toUpperCase().replace(/[^0-9A-F]/g, "");
      const user = code ? await this.users.findByTeamsLinkCode(code) : null;
      let reply: string;
      if (user) {
        await this.users.setTeamsRef(user.id, { serviceUrl, conversationId });
        reply = "✅ Linked! You'll receive Reins approval requests here.";
      } else {
        reply = "👋 Reins bot. Get a link code from the dashboard → My Agent → Microsoft Teams, then send it here.";
      }
      if (token) await teams.sendActivity(serviceUrl, token, conversationId, teams.textActivity(reply));
    } catch (e: any) {
      this.log.warn(`teams activity skipped: ${e.message}`);
    }
  }

  // ---------------- public, multi-channel ----------------
  async present(approvalId: string, orgId: string, userId: string, info: PresentInfo) {
    if (this.enabledSlack) await this.presentSlack(approvalId, orgId, userId, info);
    if (this.enabledTelegram) await this.presentTelegram(approvalId, orgId, userId, info);
  }

  // Deliver to a single named channel (used by the escalation ladder). Returns whether delivered.
  async presentVia(channel: string, approvalId: string, orgId: string, userId: string, info: PresentInfo): Promise<boolean> {
    if (channel === "slack" && this.enabledSlack) return this.presentSlack(approvalId, orgId, userId, info);
    if (channel === "telegram" && this.enabledTelegram) return this.presentTelegram(approvalId, orgId, userId, info);
    if ((channel === "sms" || channel === "whatsapp") && this.enabledTwilio) return this.presentTwilio(channel, approvalId, orgId, userId, info);
    if (channel === "voice" && this.enabledTwilio) return this.presentTwilioVoice(approvalId, orgId, userId);
    if (channel === "teams" && this.enabledTeams) return this.presentTeams(approvalId, orgId, userId, info);
    return false;
  }

  async notify(orgId: string, userId: string, text: string) {
    const user = await this.users.findById(userId);
    if (this.enabledSlack && user?.slackUserId) await this.notifySlack(orgId, user.slackUserId, text);
    if (this.enabledTelegram) await this.notifyTelegram(orgId, user, text);
  }

  async askQuestion(id: string, orgId: string, userId: string, question: string, context?: string): Promise<boolean> {
    let delivered = false;
    if (this.enabledSlack) delivered = (await this.askQuestionSlack(id, orgId, userId, question, context)) || delivered;
    if (this.enabledTelegram) delivered = (await this.askQuestionTelegram(id, orgId, userId, question, context)) || delivered;
    return delivered;
  }
}

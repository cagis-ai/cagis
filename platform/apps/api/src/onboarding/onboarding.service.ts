import { BadRequestException, Injectable } from "@nestjs/common";
import { randomBytes } from "node:crypto";
import { ChannelsService } from "../channels/channels.service";
import { UsersService } from "../users/users.service";
import { fetchUsers, dmUser } from "../slack/slack-api";

@Injectable()
export class OnboardingService {
  constructor(
    private readonly channels: ChannelsService,
    private readonly users: UsersService,
  ) {}

  private async botToken(orgId: string): Promise<string> {
    const ch = await this.channels.findEnabledSlack(orgId);
    const token = (ch?.config as any)?.bot_token;
    if (!token) throw new BadRequestException("No enabled Slack channel for this org — connect Slack first.");
    return token;
  }

  async slackUsers(orgId: string) {
    return fetchUsers(await this.botToken(orgId));
  }

  // Create member accounts from picked Slack users, set their slack id, and DM each
  // their username + temp password. Returns temp passwords (shown once).
  async createFromSlack(orgId: string, picks: Array<{ slackUserId: string; username?: string; role?: string }>) {
    const token = await this.botToken(orgId);
    const results = [];
    for (const p of picks) {
      const username = (p.username || p.slackUserId).trim();
      const tempPassword = "aia-" + randomBytes(5).toString("hex");
      try {
        const role = p.role === "tenant_admin" ? "tenant_admin" : "member";
        const u = await this.users.create(orgId, { username, password: tempPassword, role });
        await this.users.setSlack(u.id, p.slackUserId);
        let dmed = false;
        try {
          await dmUser(
            token,
            p.slackUserId,
            `:wave: You've been added to *AiActions* (approve your AI agents from Slack).\n*Username:* ${username}\n*Temporary password:* ${tempPassword}\nPlease sign in and change it.`,
          );
          dmed = true;
        } catch {
          /* DM failure shouldn't fail account creation */
        }
        results.push({ username, slackUserId: p.slackUserId, tempPassword, dmed });
      } catch (e: any) {
        results.push({ username, slackUserId: p.slackUserId, error: e.message || "failed" });
      }
    }
    return results;
  }
}

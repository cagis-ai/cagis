import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { McpOauthCode } from "../models";
import { McpOauthService } from "./mcp-oauth.service";
import { McpOauthController } from "./mcp-oauth.controller";
import { UsersModule } from "../users/users.module";
import { UsageModule } from "../usage/usage.module";
import { PolicyModule } from "../policy/policy.module";
import { ApprovalsModule } from "../approvals/approvals.module";
import { QuestionsModule } from "../questions/questions.module";
import { SlackModule } from "../slack/slack.module";
import { AgentTokenGuard } from "../common/agent-token.guard";
import { WebhookThrottleGuard } from "../common/webhook-throttle.guard";
import { ChannelsModule } from "../channels/channels.module";
import { DlpModule } from "../dlp/dlp.module";
import { GatewayController } from "./gateway.controller";
import { TwilioController } from "./twilio.controller";
import { TeamsController } from "./teams.controller";

@Module({
  imports: [SequelizeModule.forFeature([McpOauthCode]), UsersModule, UsageModule, PolicyModule, ApprovalsModule, QuestionsModule, SlackModule, ChannelsModule, DlpModule],
  providers: [AgentTokenGuard, WebhookThrottleGuard, McpOauthService],
  controllers: [GatewayController, McpOauthController, TwilioController, TeamsController],
})
export class GatewayModule {}

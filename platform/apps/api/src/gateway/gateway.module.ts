import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { McpOauthCode } from "../models";
import { McpOauthService } from "./mcp-oauth.service";
import { McpOauthController } from "./mcp-oauth.controller";
import { UsersModule } from "../users/users.module";
import { UsageModule } from "../usage/usage.module";
import { PolicyModule } from "../policy/policy.module";
import { ApprovalsModule } from "../approvals/approvals.module";
import { AgentTokenGuard } from "../common/agent-token.guard";
import { DlpModule } from "../dlp/dlp.module";
import { WebhooksModule } from "../webhooks/webhooks.module";
import { SecurityModule } from "../security/security.module";
import { GatewayController } from "./gateway.controller";

@Module({
  imports: [SequelizeModule.forFeature([McpOauthCode]), UsersModule, UsageModule, PolicyModule, ApprovalsModule, DlpModule, WebhooksModule, SecurityModule],
  providers: [AgentTokenGuard, McpOauthService],
  controllers: [GatewayController, McpOauthController],
})
export class GatewayModule {}

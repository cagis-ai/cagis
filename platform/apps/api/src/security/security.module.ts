import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { SecurityFinding, Approval, Org, User, AgentSession } from "../models";
import { AuthModule } from "../auth/auth.module";
import { UsersModule } from "../users/users.module";
import { WebhooksModule } from "../webhooks/webhooks.module";
import { AgentTokenGuard } from "../common/agent-token.guard";
import { SecurityService } from "./security.service";
import { SecurityAnalyticsService } from "./security-analytics.service";
import { SessionAttestationService } from "./session-attestation.service";
import { SecurityController, SecurityIngestController } from "./security.controller";

// Prompt-injection detections (from the hooks) + MCP threat findings (from inventory ingest).
// AuthModule → JwtGuard (dashboard read); UsersModule → AgentTokenGuard (agent ingest); WebhooksModule
// → fan findings out to client webhooks. Exports SecurityService so InventoryModule can record MCP findings.
@Module({
  imports: [SequelizeModule.forFeature([SecurityFinding, Approval, Org, User, AgentSession]), AuthModule, UsersModule, WebhooksModule],
  providers: [SecurityService, SecurityAnalyticsService, SessionAttestationService, AgentTokenGuard],
  controllers: [SecurityIngestController, SecurityController],
  exports: [SecurityService, SessionAttestationService],
})
export class SecurityModule {}

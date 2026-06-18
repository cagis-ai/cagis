import { Module } from "@nestjs/common";
import { UsersModule } from "../users/users.module";
import { PolicyModule } from "../policy/policy.module";
import { ApprovalsModule } from "../approvals/approvals.module";
import { QuestionsModule } from "../questions/questions.module";
import { SlackModule } from "../slack/slack.module";
import { AgentTokenGuard } from "../common/agent-token.guard";
import { GatewayController } from "./gateway.controller";
import { TwilioController } from "./twilio.controller";
import { TeamsController } from "./teams.controller";

@Module({
  imports: [UsersModule, PolicyModule, ApprovalsModule, QuestionsModule, SlackModule],
  providers: [AgentTokenGuard],
  controllers: [GatewayController, TwilioController, TeamsController],
})
export class GatewayModule {}

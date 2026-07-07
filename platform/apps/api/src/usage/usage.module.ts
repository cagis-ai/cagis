import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { UsageEvent, CcAnalyticsDay } from "../models";
import { AuthModule } from "../auth/auth.module";
import { UsersModule } from "../users/users.module";
import { AgentTokenGuard } from "../common/agent-token.guard";
import { UsageService } from "./usage.service";
import { UsageController } from "./usage.controller";

@Module({
  imports: [SequelizeModule.forFeature([UsageEvent, CcAnalyticsDay]), AuthModule, UsersModule],
  providers: [UsageService, AgentTokenGuard],
  controllers: [UsageController],
  exports: [UsageService],
})
export class UsageModule {}

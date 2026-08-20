import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { Approval, User, ChainHead } from "../models";
import { AuthModule } from "../auth/auth.module";
import { WebhooksModule } from "../webhooks/webhooks.module";
import { ApprovalsService } from "./approvals.service";
import { ApprovalsController } from "./approvals.controller";

@Module({
  imports: [SequelizeModule.forFeature([Approval, User, ChainHead]), AuthModule, WebhooksModule],
  providers: [ApprovalsService],
  controllers: [ApprovalsController],
  exports: [ApprovalsService],
})
export class ApprovalsModule {}

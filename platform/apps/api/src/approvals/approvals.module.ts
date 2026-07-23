import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { Approval, Org, User } from "../models";
import { AuthModule } from "../auth/auth.module";
import { ApprovalsService } from "./approvals.service";
import { ApprovalsController } from "./approvals.controller";

@Module({
  imports: [SequelizeModule.forFeature([Approval, Org, User]), AuthModule],
  providers: [ApprovalsService],
  controllers: [ApprovalsController],
  exports: [ApprovalsService],
})
export class ApprovalsModule {}

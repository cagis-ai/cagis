import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { Detection, Org, AuditBody } from "../models";
import { AuthModule } from "../auth/auth.module";
import { WebhooksModule } from "../webhooks/webhooks.module";
import { DlpService } from "./dlp.service";
import { DlpController } from "./dlp.controller";

@Module({
  imports: [SequelizeModule.forFeature([Detection, Org, AuditBody]), AuthModule, WebhooksModule],
  providers: [DlpService],
  controllers: [DlpController],
  exports: [DlpService],
})
export class DlpModule {}

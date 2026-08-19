import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { Webhook } from "../models";
import { AuthModule } from "../auth/auth.module";
import { AuditModule } from "../audit/audit.module";
import { WebhooksService } from "./webhooks.service";
import { WebhooksController } from "./webhooks.controller";

// Self-contained: depends only on the Webhook model (+ Auth/Audit for the admin controller). Exports
// WebhooksService so the gate (GatewayModule) and DLP (DlpModule) can emit events without a cycle.
@Module({
  imports: [SequelizeModule.forFeature([Webhook]), AuthModule, AuditModule],
  providers: [WebhooksService],
  controllers: [WebhooksController],
  exports: [WebhooksService],
})
export class WebhooksModule {}

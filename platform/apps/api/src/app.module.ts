import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { ALL_MODELS } from "./models";
import { HealthController } from "./health.controller";
import { DownloadController } from "./download.controller";
import { AuthModule } from "./auth/auth.module";
import { OrgsModule } from "./orgs/orgs.module";
import { UsersModule } from "./users/users.module";
import { PolicyModule } from "./policy/policy.module";
import { ChannelsModule } from "./channels/channels.module";
import { ApprovalsModule } from "./approvals/approvals.module";
import { SlackModule } from "./slack/slack.module";
import { OnboardingModule } from "./onboarding/onboarding.module";
import { GatewayModule } from "./gateway/gateway.module";
import { InventoryModule } from "./inventory/inventory.module";
import { UsageModule } from "./usage/usage.module";
import { DlpModule } from "./dlp/dlp.module";
import { ConnectorsModule } from "./connectors/connectors.module";
import { AuditModule } from "./audit/audit.module";

@Module({
  imports: [
    SequelizeModule.forRoot({
      dialect: "postgres",
      uri: process.env.DATABASE_URL,
      models: ALL_MODELS,
      synchronize: process.env.DB_SYNC === "1", // prod stays false (use migrate.sql); DB_SYNC=1 bootstraps a fresh/local DB
      logging: false,
    }),
    SequelizeModule.forFeature(ALL_MODELS),
    AuthModule,
    OrgsModule,
    UsersModule,
    PolicyModule,
    ChannelsModule,
    ApprovalsModule,
    SlackModule,
    OnboardingModule,
    GatewayModule,
    InventoryModule,
    UsageModule,
    DlpModule,
    ConnectorsModule,
    AuditModule,
  ],
  controllers: [HealthController, DownloadController],
})
export class AppModule {}

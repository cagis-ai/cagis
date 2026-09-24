import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { ALL_MODELS } from "./models";
import { HealthController } from "./health.controller";
import { DownloadController, ReleaseAssetsController } from "./download.controller";
import { ContactController } from "./contact.controller";
import { AuthModule } from "./auth/auth.module";
import { OrgsModule } from "./orgs/orgs.module";
import { UsersModule } from "./users/users.module";
import { PolicyModule } from "./policy/policy.module";
import { ApprovalsModule } from "./approvals/approvals.module";
import { GatewayModule } from "./gateway/gateway.module";
import { InventoryModule } from "./inventory/inventory.module";
import { UsageModule } from "./usage/usage.module";
import { DlpModule } from "./dlp/dlp.module";
import { ConnectorsModule } from "./connectors/connectors.module";
import { AuditModule } from "./audit/audit.module";
import { ComplianceModule } from "./compliance/compliance.module";
import { SsoModule } from "./auth/sso.module";
import { SamlModule } from "./auth/saml.module";
import { WebhooksModule } from "./webhooks/webhooks.module";
import { SecurityModule } from "./security/security.module";
import { PackagesModule } from "./packages/packages.module";
import { RecommendationsModule } from "./recommendations/recommendations.module";
import { QualityModule } from "./quality/quality.module";

@Module({
  imports: [
    SequelizeModule.forRoot({
      dialect: "postgres",
      uri: process.env.DATABASE_URL,
      models: ALL_MODELS,
      synchronize: process.env.DB_SYNC === "1", // prod stays false (use migrate.sql); DB_SYNC=1 bootstraps a fresh/local DB
      // SQL logging off by default; CAGIS_DEBUG=1 logs each statement (values are bound params, not
      // inlined). Debug aid — leave off in prod so query text (table/column names) stays out of logs.
      logging: process.env.CAGIS_DEBUG === "1" ? (sql: string) => console.debug("[sql]", sql) : false,
    }),
    SequelizeModule.forFeature(ALL_MODELS),
    AuthModule,
    OrgsModule,
    UsersModule,
    PolicyModule,
    ApprovalsModule,
    GatewayModule,
    InventoryModule,
    UsageModule,
    DlpModule,
    ConnectorsModule,
    AuditModule,
    ComplianceModule,
    SsoModule,
    SamlModule,
    WebhooksModule,
    SecurityModule,
    PackagesModule,
    RecommendationsModule,
    QualityModule,
  ],
  controllers: [HealthController, DownloadController, ReleaseAssetsController, ContactController],
})
export class AppModule {}

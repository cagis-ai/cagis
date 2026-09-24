import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { Connector, UsageEvent, ComplianceEvent, CcAnalyticsDay, EngagementDay, UserActivityDay, Org, User } from "../models";
import { AuthModule } from "../auth/auth.module";
import { DlpModule } from "../dlp/dlp.module";
import { ConnectorsService } from "./connectors.service";
import { ConnectorsController } from "./connectors.controller";

@Module({
  imports: [SequelizeModule.forFeature([Connector, UsageEvent, ComplianceEvent, CcAnalyticsDay, EngagementDay, UserActivityDay, Org, User]), AuthModule, DlpModule],
  providers: [ConnectorsService],
  controllers: [ConnectorsController],
})
export class ConnectorsModule {}

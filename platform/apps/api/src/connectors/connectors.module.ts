import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { Connector, UsageEvent, ComplianceEvent, CcAnalyticsDay, EngagementDay, Org, User } from "../models";
import { AuthModule } from "../auth/auth.module";
import { ConnectorsService } from "./connectors.service";
import { ConnectorsController } from "./connectors.controller";

@Module({
  imports: [SequelizeModule.forFeature([Connector, UsageEvent, ComplianceEvent, CcAnalyticsDay, EngagementDay, Org, User]), AuthModule],
  providers: [ConnectorsService],
  controllers: [ConnectorsController],
})
export class ConnectorsModule {}

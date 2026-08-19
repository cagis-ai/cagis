import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { AuditLog, Approval, Detection, Device, User, PolicyRule, UsageEvent, SecurityFinding } from "../models";
import { AuthModule } from "../auth/auth.module";
import { ComplianceService } from "./compliance.service";
import { ComplianceController } from "./compliance.controller";

@Module({
  imports: [SequelizeModule.forFeature([AuditLog, Approval, Detection, Device, User, PolicyRule, UsageEvent, SecurityFinding]), AuthModule],
  providers: [ComplianceService],
  controllers: [ComplianceController],
  exports: [ComplianceService],
})
export class ComplianceModule {}

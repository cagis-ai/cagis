import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { AuditLog, AuditChainHead } from "../models";
import { AuthModule } from "../auth/auth.module";
import { AuditService } from "./audit.service";
import { AuditController } from "./audit.controller";

@Module({
  imports: [SequelizeModule.forFeature([AuditLog, AuditChainHead]), AuthModule],
  providers: [AuditService],
  controllers: [AuditController],
  exports: [AuditService],
})
export class AuditModule {}

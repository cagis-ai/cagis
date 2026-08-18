import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { Org, User } from "../models";
import { AuthModule } from "./auth.module";
import { AuditModule } from "../audit/audit.module";
import { SsoService } from "./sso.service";
import { SsoController } from "./sso.controller";

// Separate from AuthModule so it can pull in AuditModule (which imports AuthModule) without a cycle.
// AuthModule re-exports JwtModule + JwtGuard, so SsoService gets JwtService and the config routes are
// JWT-guarded.
@Module({
  imports: [SequelizeModule.forFeature([Org, User]), AuthModule, AuditModule],
  providers: [SsoService],
  controllers: [SsoController],
  exports: [SsoService],
})
export class SsoModule {}

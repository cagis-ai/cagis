import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { Org, User } from "../models";
import { AuthModule } from "./auth.module";
import { AuditModule } from "../audit/audit.module";
import { SamlService } from "./saml.service";
import { SamlController } from "./saml.controller";

// Mirrors SsoModule (OIDC): separate from AuthModule so it can pull in AuditModule (which imports
// AuthModule) without a cycle. AuthModule re-exports JwtModule + JwtGuard, so SamlService gets
// JwtService (RelayState + session mint) and the config routes are JWT-guarded.
@Module({
  imports: [SequelizeModule.forFeature([Org, User]), AuthModule, AuditModule],
  providers: [SamlService],
  controllers: [SamlController],
  exports: [SamlService],
})
export class SamlModule {}

import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { User, Org } from "../models";
import { AuthModule } from "../auth/auth.module";
import { AuditModule } from "../audit/audit.module";
import { UsersService } from "./users.service";
import { UsersController } from "./users.controller";

@Module({
  imports: [SequelizeModule.forFeature([User, Org]), AuthModule, AuditModule],
  providers: [UsersService],
  controllers: [UsersController],
  exports: [UsersService],
})
export class UsersModule {}

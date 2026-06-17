import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { Org, PolicyRule } from "../models";
import { AuthModule } from "../auth/auth.module";
import { PolicyService } from "./policy.service";
import { PolicyController } from "./policy.controller";

@Module({
  imports: [SequelizeModule.forFeature([Org, PolicyRule]), AuthModule],
  providers: [PolicyService],
  controllers: [PolicyController],
  exports: [PolicyService],
})
export class PolicyModule {}

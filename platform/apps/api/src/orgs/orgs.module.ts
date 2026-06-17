import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { Org, User } from "../models";
import { AuthModule } from "../auth/auth.module";
import { OrgsService } from "./orgs.service";
import { OrgsController } from "./orgs.controller";

@Module({
  imports: [SequelizeModule.forFeature([Org, User]), AuthModule],
  providers: [OrgsService],
  controllers: [OrgsController],
  exports: [OrgsService],
})
export class OrgsModule {}

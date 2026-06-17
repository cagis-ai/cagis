import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { Channel } from "../models";
import { AuthModule } from "../auth/auth.module";
import { ChannelsService } from "./channels.service";
import { ChannelsController } from "./channels.controller";

@Module({
  imports: [SequelizeModule.forFeature([Channel]), AuthModule],
  providers: [ChannelsService],
  controllers: [ChannelsController],
  exports: [ChannelsService],
})
export class ChannelsModule {}

import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { Detection, Org } from "../models";
import { AuthModule } from "../auth/auth.module";
import { DlpService } from "./dlp.service";
import { DlpController } from "./dlp.controller";

@Module({
  imports: [SequelizeModule.forFeature([Detection, Org]), AuthModule],
  providers: [DlpService],
  controllers: [DlpController],
  exports: [DlpService],
})
export class DlpModule {}

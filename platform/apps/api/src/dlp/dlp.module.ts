import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { Detection } from "../models";
import { AuthModule } from "../auth/auth.module";
import { DlpService } from "./dlp.service";
import { DlpController } from "./dlp.controller";

@Module({
  imports: [SequelizeModule.forFeature([Detection]), AuthModule],
  providers: [DlpService],
  controllers: [DlpController],
  exports: [DlpService],
})
export class DlpModule {}

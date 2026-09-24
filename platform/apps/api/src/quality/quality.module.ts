import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { AssetUsageEvent } from "../models";
import { AuthModule } from "../auth/auth.module";
import { QualityService } from "./quality.service";
import { QualityController } from "./quality.controller";

// Phase 0 quality-evaluation layer. Deterministic first-party scores computed on read from existing
// governance/usage tables via raw SQL (AssetUsageEvent supplies the Sequelize connection). No new tables.
@Module({
  imports: [SequelizeModule.forFeature([AssetUsageEvent]), AuthModule],
  providers: [QualityService],
  controllers: [QualityController],
  exports: [QualityService],
})
export class QualityModule {}

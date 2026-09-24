import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { AssetUsageEvent, QualityScore } from "../models";
import { AuthModule } from "../auth/auth.module";
import { QualityService } from "./quality.service";
import { QualityController } from "./quality.controller";

// Quality-evaluation layer. Deterministic first-party scores computed on read from existing governance/
// usage tables (Phase 0), plus a persisted quality_scores time series written by a pluggable evaluator —
// the rule scorer now, the Jev LLM-judge + GitHub PR scorer later.
@Module({
  imports: [SequelizeModule.forFeature([AssetUsageEvent, QualityScore]), AuthModule],
  providers: [QualityService],
  controllers: [QualityController],
  exports: [QualityService],
})
export class QualityModule {}

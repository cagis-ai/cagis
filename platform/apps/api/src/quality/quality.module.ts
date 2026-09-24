import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { AssetUsageEvent, QualityScore, Org } from "../models";
import { AuthModule } from "../auth/auth.module";
import { DlpModule } from "../dlp/dlp.module";
import { QualityService } from "./quality.service";
import { QualityController } from "./quality.controller";

// Quality-evaluation layer. Deterministic first-party scores computed on read from existing governance/
// usage tables (Phase 0), a persisted quality_scores time series written by a pluggable evaluator, and
// (Phase 1b) the Jev/TypeSafe LLM-judge over REDACTED transcripts (DlpModule supplies the session reader).
@Module({
  imports: [SequelizeModule.forFeature([AssetUsageEvent, QualityScore, Org]), AuthModule, DlpModule],
  providers: [QualityService],
  controllers: [QualityController],
  exports: [QualityService],
})
export class QualityModule {}

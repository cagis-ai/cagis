import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { AssetUsageEvent, QualityScore, Org, User } from "../models";
import { AuthModule } from "../auth/auth.module";
import { DlpModule } from "../dlp/dlp.module";
import { UsersModule } from "../users/users.module";
import { QualityService } from "./quality.service";
import { QualityController } from "./quality.controller";

// Quality-evaluation layer. Deterministic first-party scores computed on read from existing governance/
// usage tables (Phase 0), a persisted quality_scores time series written by a pluggable evaluator,
// (Phase 1b) the Jev/TypeSafe LLM-judge over REDACTED transcripts (DlpModule supplies the session reader),
// (Phase 2) GitHub/CodeRabbit PR scoring, and (Phase 3) the team-lead leaderboard + per-person Coach
// (UsersModule supplies team scope; the User model attributes sessions to people).
@Module({
  imports: [SequelizeModule.forFeature([AssetUsageEvent, QualityScore, Org, User]), AuthModule, DlpModule, UsersModule],
  providers: [QualityService],
  controllers: [QualityController],
  exports: [QualityService],
})
export class QualityModule {}

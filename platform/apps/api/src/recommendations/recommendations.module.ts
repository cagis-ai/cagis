import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { AssetUsageEvent, User, Asset, AuditBody } from "../models";
import { AuthModule } from "../auth/auth.module";
import { RecommendationsService } from "./recommendations.service";
import { SkillDraftService } from "./skill-draft.service";
import { RecommendationsController } from "./recommendations.controller";

@Module({
  imports: [SequelizeModule.forFeature([AssetUsageEvent, User, Asset, AuditBody]), AuthModule],
  providers: [RecommendationsService, SkillDraftService],
  controllers: [RecommendationsController],
  exports: [RecommendationsService, SkillDraftService],
})
export class RecommendationsModule {}

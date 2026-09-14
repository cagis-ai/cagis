import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { AssetUsageEvent, User, Asset } from "../models";
import { AuthModule } from "../auth/auth.module";
import { RecommendationsService } from "./recommendations.service";
import { RecommendationsController } from "./recommendations.controller";

@Module({
  imports: [SequelizeModule.forFeature([AssetUsageEvent, User, Asset]), AuthModule],
  providers: [RecommendationsService],
  controllers: [RecommendationsController],
  exports: [RecommendationsService],
})
export class RecommendationsModule {}

import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { Device, Asset, User, AssetUsageEvent, ToolOutcome } from "../models";
import { AuthModule } from "../auth/auth.module";
import { UsersModule } from "../users/users.module";
import { SecurityModule } from "../security/security.module";
import { AgentTokenGuard } from "../common/agent-token.guard";
import { InventoryService } from "./inventory.service";
import { AssetUsageService } from "./asset-usage.service";
import { InventoryController } from "./inventory.controller";

@Module({
  imports: [SequelizeModule.forFeature([Device, Asset, User, AssetUsageEvent, ToolOutcome]), AuthModule, UsersModule, SecurityModule],
  providers: [InventoryService, AssetUsageService, AgentTokenGuard],
  controllers: [InventoryController],
  exports: [InventoryService, AssetUsageService],
})
export class InventoryModule {}

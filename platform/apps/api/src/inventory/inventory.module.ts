import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { Device, Asset, User } from "../models";
import { AuthModule } from "../auth/auth.module";
import { UsersModule } from "../users/users.module";
import { SecurityModule } from "../security/security.module";
import { AgentTokenGuard } from "../common/agent-token.guard";
import { InventoryService } from "./inventory.service";
import { InventoryController } from "./inventory.controller";

@Module({
  imports: [SequelizeModule.forFeature([Device, Asset, User]), AuthModule, UsersModule, SecurityModule],
  providers: [InventoryService, AgentTokenGuard],
  controllers: [InventoryController],
  exports: [InventoryService],
})
export class InventoryModule {}

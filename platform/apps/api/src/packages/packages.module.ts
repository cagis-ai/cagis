import { Module } from "@nestjs/common";
import { SequelizeModule } from "@nestjs/sequelize";
import { Package, Org } from "../models";
import { AuthModule } from "../auth/auth.module";
import { PackagesService } from "./packages.service";
import { PackagesController } from "./packages.controller";

// Platform-level tenant packages (super-admin). Imports AuthModule for JwtGuard; NOT imported by
// Auth/Users (they inject the Package model directly), so there is no module cycle.
@Module({
  imports: [SequelizeModule.forFeature([Package, Org]), AuthModule],
  controllers: [PackagesController],
  providers: [PackagesService],
  exports: [PackagesService],
})
export class PackagesModule {}

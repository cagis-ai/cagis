import { Module } from "@nestjs/common";
import { ChannelsModule } from "../channels/channels.module";
import { UsersModule } from "../users/users.module";
import { AuthModule } from "../auth/auth.module";
import { OnboardingService } from "./onboarding.service";
import { OnboardingController } from "./onboarding.controller";

@Module({
  imports: [ChannelsModule, UsersModule, AuthModule],
  providers: [OnboardingService],
  controllers: [OnboardingController],
})
export class OnboardingModule {}

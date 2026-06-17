import { Module } from "@nestjs/common";
import { ChannelsModule } from "../channels/channels.module";
import { UsersModule } from "../users/users.module";
import { ApprovalsModule } from "../approvals/approvals.module";
import { QuestionsModule } from "../questions/questions.module";
import { DispatcherService } from "./dispatcher.service";

@Module({
  imports: [ChannelsModule, UsersModule, ApprovalsModule, QuestionsModule],
  providers: [DispatcherService],
  exports: [DispatcherService],
})
export class SlackModule {}

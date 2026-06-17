// Builds the set of enabled channel adapters from config.
// Adding a new messaging system (Telegram, MS Teams, ...) means:
//   1. implement ChannelAdapter in ./<name>.ts
//   2. add its config to BrokerConfig
//   3. push it here behind a config check.

import { SlackChannel } from "./slack.ts";
import type { BrokerConfig } from "../config.ts";
import type { ChannelAdapter, ResolveFn } from "../types.ts";

export function buildChannels(cfg: BrokerConfig, resolveFn: ResolveFn): ChannelAdapter[] {
  const channels: ChannelAdapter[] = [];

  if (cfg.slack) {
    channels.push(new SlackChannel(cfg.slack, resolveFn));
  }

  // Future:
  // if (cfg.telegram) channels.push(new TelegramChannel(cfg.telegram, resolveFn));
  // if (cfg.teams) channels.push(new TeamsChannel(cfg.teams, resolveFn));

  if (channels.length === 0) {
    throw new Error("No channels enabled. Configure at least one in .env.");
  }
  return channels;
}

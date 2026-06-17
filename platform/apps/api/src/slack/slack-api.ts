import { WebClient } from "@slack/web-api";

export type SlackUser = { id: string; name: string; realName: string; email: string | null };

// Read-only — uses the bot token's Web API, no socket. Safe to call alongside the
// lean broker's socket.
export async function fetchUsers(botToken: string): Promise<SlackUser[]> {
  const client = new WebClient(botToken);
  const out: SlackUser[] = [];
  let cursor: string | undefined;
  do {
    const res: any = await client.users.list({ limit: 200, cursor });
    for (const m of res.members || []) {
      if (m.is_bot || m.deleted || m.id === "USLACKBOT") continue;
      out.push({
        id: m.id,
        name: m.name,
        realName: m.profile?.real_name || m.real_name || m.name,
        email: m.profile?.email || null,
      });
    }
    cursor = res.response_metadata?.next_cursor || undefined;
  } while (cursor);
  return out;
}

export async function dmUser(
  botToken: string,
  slackUserId: string,
  text: string,
  blocks?: any[],
): Promise<{ channel: string; ts: string } | null> {
  const client = new WebClient(botToken);
  const open: any = await client.conversations.open({ users: slackUserId });
  const channel = open.channel?.id;
  if (!channel) return null;
  const res: any = await client.chat.postMessage({ channel, text, blocks });
  return { channel, ts: res.ts as string };
}

export async function updateMessage(botToken: string, channel: string, ts: string, text: string, blocks?: any[]) {
  const client = new WebClient(botToken);
  await client.chat.update({ channel, ts, text, blocks });
}

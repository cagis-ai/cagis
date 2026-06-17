// Plain Slack Web API helpers (no socket) for onboarding: list workspace users
// and DM a user. Used by the "Import teammates from Slack" flow.

export interface SlackMember {
  id: string;
  name: string;
  real_name: string;
  display_name: string;
  email: string | null;
}

export async function fetchSlackUsers(botToken: string): Promise<SlackMember[]> {
  const members: SlackMember[] = [];
  let cursor = "";
  do {
    const url = `https://slack.com/api/users.list?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${botToken}` } });
    const data: any = await res.json();
    if (!data.ok) throw new Error(data.error || "users.list failed");
    for (const m of data.members || []) {
      if (m.deleted || m.is_bot || m.id === "USLACKBOT") continue;
      members.push({
        id: m.id,
        name: m.name || "",
        real_name: m.real_name || m.profile?.real_name || "",
        display_name: m.profile?.display_name || "",
        email: m.profile?.email || null,
      });
    }
    cursor = data.response_metadata?.next_cursor || "";
  } while (cursor);
  return members;
}

export async function dmUser(botToken: string, slackUserId: string, text: string): Promise<void> {
  const open: any = await (
    await fetch("https://slack.com/api/conversations.open", {
      method: "POST",
      headers: { Authorization: `Bearer ${botToken}`, "content-type": "application/json" },
      body: JSON.stringify({ users: slackUserId }),
    })
  ).json();
  if (!open.ok) throw new Error(open.error || "conversations.open failed");
  const post: any = await (
    await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: { Authorization: `Bearer ${botToken}`, "content-type": "application/json" },
      body: JSON.stringify({ channel: open.channel.id, text }),
    })
  ).json();
  if (!post.ok) throw new Error(post.error || "chat.postMessage failed");
}

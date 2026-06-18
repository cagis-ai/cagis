// Microsoft Bot Framework helper — zero-dep (global fetch). Sends PROACTIVE Teams messages
// (Adaptive Cards) with an app-only token. Teams pushes inbound activities (card submits + the
// link message) to a PUBLIC webhook (TeamsController). Untested scaffold — needs an Azure Bot.
import { randomBytes } from "node:crypto";

let cache: { appId: string; token: string; exp: number } = { appId: "", token: "", exp: 0 };

// Short code the user sends to the bot to link their Teams conversation to their account.
export function linkCode(): string {
  return randomBytes(3).toString("hex").toUpperCase(); // e.g. "9F3A1C"
}

// App-only token for the Bot Framework Connector (client-credentials).
export async function getToken(appId: string, appPassword: string): Promise<string | null> {
  if (cache.appId === appId && cache.exp > Date.now() + 60000) return cache.token;
  try {
    const params = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: appId,
      client_secret: appPassword,
      scope: "https://api.botframework.com/.default",
    });
    const res = await fetch("https://login.microsoftonline.com/botframework.com/oauth2/v2.0/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: params,
    });
    if (!res.ok) return null;
    const data: any = await res.json();
    cache = { appId, token: data.access_token, exp: Date.now() + (Number(data.expires_in) || 3600) * 1000 };
    return data.access_token;
  } catch {
    return null;
  }
}

// Post an activity to an existing conversation (proactive or reply). serviceUrl + conversationId
// come from the stored conversation reference captured when the user first messaged the bot.
export async function sendActivity(serviceUrl: string, token: string, conversationId: string, activity: any): Promise<boolean> {
  try {
    const base = String(serviceUrl).replace(/\/+$/, "");
    const res = await fetch(`${base}/v3/conversations/${encodeURIComponent(conversationId)}/activities`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(activity),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export function approvalCard(text: string, approvalId: string) {
  return {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.4",
          body: [{ type: "TextBlock", text, wrap: true }],
          actions: [
            { type: "Action.Submit", title: "✅ Approve", data: { action: "approve", approvalId } },
            { type: "Action.Submit", title: "⛔ Deny", data: { action: "deny", approvalId } },
          ],
        },
      },
    ],
  };
}

export function textActivity(text: string) {
  return { type: "message", text };
}

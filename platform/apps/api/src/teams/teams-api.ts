// Microsoft Bot Framework helper — zero-dep (global fetch). Sends PROACTIVE Teams messages
// (Adaptive Cards) with an app-only token. Teams pushes inbound activities (card submits + the
// link message) to a PUBLIC webhook (TeamsController). Untested scaffold — needs an Azure Bot.
import { randomBytes, createPublicKey, verify as cryptoVerify } from "node:crypto";

let cache: { appId: string; token: string; exp: number } = { appId: "", token: "", exp: 0 };
let jwksCache: { exp: number; keys: any[] } = { exp: 0, keys: [] };

async function getJwks(): Promise<any[]> {
  if (jwksCache.exp > Date.now() && jwksCache.keys.length) return jwksCache.keys;
  try {
    const cfg: any = await (await fetch("https://login.botframework.com/v1/.well-known/openidconfiguration")).json();
    const jwks: any = await (await fetch(cfg.jwks_uri)).json();
    jwksCache = { exp: Date.now() + 12 * 3600 * 1000, keys: jwks.keys || [] };
    return jwksCache.keys;
  } catch {
    return jwksCache.keys;
  }
}

// Validate the Bot Framework JWT on an inbound activity (Authorization: Bearer …): RS256
// signature against the live JWKS, issuer = https://api.botframework.com, audience = our bot's
// app id, not expired. Returns false on any failure. Zero-dep (node:crypto JWK keys).
export async function verifyInboundJwt(authHeader: string, expectedAppId: string): Promise<boolean> {
  try {
    const m = /^Bearer\s+(.+)$/i.exec(authHeader || "");
    if (!m) return false;
    const parts = m[1].split(".");
    if (parts.length !== 3) return false;
    const [h, p, sig] = parts;
    const header: any = JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
    const payload: any = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
    if (payload.iss !== "https://api.botframework.com") return false;
    if (expectedAppId && payload.aud !== expectedAppId) return false;
    if (typeof payload.exp === "number" && payload.exp * 1000 < Date.now() - 60000) return false;
    const jwk = (await getJwks()).find((k: any) => k.kid === header.kid);
    if (!jwk) return false;
    const pub = createPublicKey({ key: jwk, format: "jwk" });
    return cryptoVerify("RSA-SHA256", Buffer.from(`${h}.${p}`), pub, Buffer.from(sig, "base64url"));
  } catch {
    return false;
  }
}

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

// Twilio REST helper — zero-dep (global fetch + Basic auth). Sends SMS / WhatsApp messages.
// Replies arrive via the inbound webhook (TwilioController), so Twilio needs a PUBLIC URL —
// unlike Slack (Socket Mode) and Telegram (long-poll).
import { createHmac, timingSafeEqual } from "node:crypto";

// Validate the X-Twilio-Signature header: HMAC-SHA1 of (full request URL + POST params sorted
// by key, name+value concatenated), base64, keyed by the account Auth Token. Verified against
// Twilio's documented test vector.
export function validateSignature(authToken: string, url: string, params: Record<string, any>, signature: string): boolean {
  if (!authToken || !signature) return false;
  let data = url;
  for (const k of Object.keys(params || {}).sort()) data += k + (params[k] ?? "");
  const expected = createHmac("sha1", authToken).update(Buffer.from(data, "utf8")).digest("base64");
  try {
    const a = Buffer.from(expected);
    const b = Buffer.from(signature);
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function normalizePhone(p: string): string {
  return String(p || "").replace(/^whatsapp:/i, "").replace(/[^\d+]/g, "");
}

// Interpret a free-text reply as an approve/deny, or null if unrecognized.
export function parseDecision(body: string): "allow" | "deny" | null {
  const t = String(body || "").trim().toLowerCase();
  if (/^(allow|approve|approved|yes|y|ok|1)\b/.test(t)) return "allow";
  if (/^(deny|denied|reject|no|n|2)\b/.test(t)) return "deny";
  return null;
}

// Place a voice call; Twilio fetches TwiML from twimlUrl when it connects.
export async function makeCall(sid: string, token: string, from: string, to: string, twimlUrl: string): Promise<boolean> {
  try {
    const auth = Buffer.from(`${sid}:${token}`).toString("base64");
    const params = new URLSearchParams({ From: from, To: to, Url: twimlUrl });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls.json`, {
      method: "POST",
      headers: { authorization: `Basic ${auth}`, "content-type": "application/x-www-form-urlencoded" },
      body: params,
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

export async function sendMessage(sid: string, token: string, from: string, to: string, body: string): Promise<boolean> {
  try {
    const auth = Buffer.from(`${sid}:${token}`).toString("base64");
    const params = new URLSearchParams({ From: from, To: to, Body: body });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: "POST",
      headers: { authorization: `Basic ${auth}`, "content-type": "application/x-www-form-urlencoded" },
      body: params,
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

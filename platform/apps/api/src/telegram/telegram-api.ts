// Telegram Bot API helper — zero-dep (global fetch). The Telegram channel adapter uses
// this to DM approvals (inline Approve/Deny buttons) + questions (force-reply), and to
// long-poll getUpdates for the human's response. No public webhook needed (outbound poll).

const url = (token: string, method: string) => `https://api.telegram.org/bot${token}/${method}`;

async function call(token: string, method: string, body: any, timeoutMs = 15000): Promise<any> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url(token, method), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const data: any = await res.json();
    return data?.ok ? data.result : null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

export type TgRef = { chatId: string | number; messageId: number };
export type TgButton = { text: string; data: string };

function inlineKeyboard(rows?: TgButton[][]) {
  if (!rows) return undefined;
  return { inline_keyboard: rows.map((r) => r.map((b) => ({ text: b.text, callback_data: b.data }))) };
}

export async function sendMessage(
  token: string,
  chatId: string | number,
  text: string,
  buttons?: TgButton[][],
  forceReply = false,
): Promise<TgRef | null> {
  const reply_markup = forceReply ? { force_reply: true } : inlineKeyboard(buttons);
  const r = await call(token, "sendMessage", { chat_id: chatId, text, ...(reply_markup ? { reply_markup } : {}) });
  return r ? { chatId, messageId: r.message_id } : null;
}

export async function editMessage(token: string, chatId: string | number, messageId: number, text: string, buttons?: TgButton[][]) {
  const reply_markup = inlineKeyboard(buttons);
  await call(token, "editMessageText", { chat_id: chatId, message_id: messageId, text, ...(reply_markup ? { reply_markup } : {}) });
}

export async function answerCallback(token: string, callbackQueryId: string, text?: string) {
  await call(token, "answerCallbackQuery", { callback_query_id: callbackQueryId, ...(text ? { text } : {}) });
}

// Long-poll for updates. Holds up to timeoutSec server-side; returns the batch + the next offset.
export async function getUpdates(token: string, offset: number, timeoutSec = 50): Promise<{ updates: any[]; nextOffset: number }> {
  const r = await call(token, "getUpdates", { offset, timeout: timeoutSec, allowed_updates: ["callback_query", "message"] }, (timeoutSec + 10) * 1000);
  const updates: any[] = Array.isArray(r) ? r : [];
  const nextOffset = updates.length ? updates[updates.length - 1].update_id + 1 : offset;
  return { updates, nextOffset };
}

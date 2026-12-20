/**
 * Helper utilities for Telegram Bot API integration and bulk Gemini API key parsing.
 * Never logs or returns raw Bot Tokens or API Keys in error messages.
 */

import { redactSecrets } from "../../../packages/shared/src/index.ts";
import { isAllowedPublicHttpsUrl } from "./security.ts";

export interface ParsedApiKeyItem {
  label: string;
  projectId: string;
  rawKey: string;
}

/**
 * Parses a multiline/comma-separated list of Gemini API keys.
 * Supported formats per line:
 * - AIza...
 * - my-label|AIza...
 * - my-label|gcp-project-1|AIza...
 */
export function parseBulkApiKeys(input: string): ParsedApiKeyItem[] {
  const lines = input
    .split(/[\r\n,;]+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));

  const seen = new Set<string>();
  const out: ParsedApiKeyItem[] = [];
  let idx = 1;

  for (const line of lines) {
    const parts = line.split("|").map((p) => p.trim());
    let label = `Key ${idx}`;
    let projectId = "default";
    let rawKey = line;

    if (parts.length === 2 && parts[1]) {
      label = parts[0] || label;
      rawKey = parts[1];
    } else if (parts.length >= 3 && parts[2]) {
      label = parts[0] || label;
      projectId = parts[1] || projectId;
      rawKey = parts[2];
    }

    if (rawKey.length < 16 || seen.has(rawKey)) continue;
    seen.add(rawKey);
    out.push({ label: label.slice(0, 64), projectId: projectId.slice(0, 64), rawKey });
    idx += 1;
  }

  return out;
}

export interface TelegramBotInfo {
  id: number;
  username: string;
  firstName: string;
}

export async function verifyTelegramBotToken(
  botToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<TelegramBotInfo> {
  if (!botToken || botToken.trim().length < 20) {
    throw new Error("Bot Token không hợp lệ");
  }
  const url = `https://api.telegram.org/bot${botToken.trim()}/getMe`;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    description?: string;
    result?: { id?: number; username?: string; first_name?: string };
  };
  if (!res.ok || !data.ok || !data.result?.id) {
    throw new Error(redactSecrets(data.description || `Telegram API error HTTP ${res.status}`));
  }
  return {
    id: data.result.id,
    username: data.result.username ?? "",
    firstName: data.result.first_name ?? "Bot",
  };
}

export async function getTelegramWebhookInfo(
  botToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ url: string; pendingUpdateCount: number; lastErrorMessage: string | null }> {
  const url = `https://api.telegram.org/bot${botToken.trim()}/getWebhookInfo`;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    result?: { url?: string; pending_update_count?: number; last_error_message?: string };
  };
  if (!res.ok || !data.ok) {
    throw new Error(`Không thể đọc trạng thái webhook (HTTP ${res.status})`);
  }
  return {
    url: data.result?.url ?? "",
    pendingUpdateCount: Number(data.result?.pending_update_count ?? 0),
    lastErrorMessage: data.result?.last_error_message ? redactSecrets(data.result.last_error_message) : null,
  };
}

export async function registerTelegramWebhook(
  botToken: string,
  webhookUrl: string,
  secretToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!isAllowedPublicHttpsUrl(webhookUrl)) {
    throw new Error("Webhook URL phải là địa chỉ HTTPS công khai hợp lệ");
  }
  const url = `https://api.telegram.org/bot${botToken.trim()}/setWebhook`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url: webhookUrl,
      secret_token: secretToken,
      allowed_updates: ["message"],
      drop_pending_updates: false,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
  if (!res.ok || !data.ok) {
    throw new Error(redactSecrets(data.description || `Không thể đăng ký webhook (HTTP ${res.status})`));
  }
}

export async function sendTelegramText(
  botToken: string,
  chatId: string | number,
  text: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const url = `https://api.telegram.org/bot${botToken.trim()}/sendMessage`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: redactSecrets(text).slice(0, 4000),
      disable_web_page_preview: true,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
  if (!res.ok || !data.ok) {
    throw new Error(redactSecrets(data.description || `Không thể gửi tin nhắn test (HTTP ${res.status})`));
  }
}

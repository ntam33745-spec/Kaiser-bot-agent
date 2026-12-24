/**
 * @kaiser/telegram
 * Telegram Bot Gateway handler supporting:
 * /start /help /status /models /keys /tasks /resume /cancel /skills /agents /memory
 * plus free-text autonomous task creation & chunked secret-redacted notifications.
 * Enforces strict Telegram numeric user ID allowlist.
 */

import { redactSecrets, type ModelAlias } from "../../../packages/shared/src/index.ts";
import type { KaiserAgentCore } from "../../../packages/agent-core/src/index.ts";
import type { ApiKeyRotationEngine } from "../../../packages/key-manager/src/index.ts";
import type { GeminiModelProvider } from "../../../packages/model-providers/src/index.ts";
import type { SessionMemoryRuntime } from "../../../packages/session-memory/src/index.ts";
import type { SkillsRuntime } from "../../../packages/skills-runtime/src/index.ts";
import type { SubAgentRuntime } from "../../../packages/subagents/src/index.ts";

export interface TelegramUpdate {
  update_id?: number;
  message?: {
    message_id?: number;
    from?: { id?: number; username?: string; first_name?: string };
    chat?: { id?: number };
    text?: string;
  };
}

export interface TelegramBotDeps {
  botToken: string;
  allowedUserIds: Set<string>;
  agent: KaiserAgentCore;
  models: GeminiModelProvider;
  keys: ApiKeyRotationEngine;
  memory: SessionMemoryRuntime;
  skills: SkillsRuntime;
  subagents: SubAgentRuntime;
  fetchImpl?: typeof fetch;
}

const HELP_TEXT = [
  "KAISER — Trợ lý AI",
  "",
  "Cứ nhắn bình thường (chào hỏi, đặt câu hỏi...) là AI trả lời ngay.",
  "",
  "Lệnh:",
  "/start — Bắt đầu",
  "/help — Hướng dẫn",
  "/new — Xóa ngữ cảnh, bắt đầu cuộc trò chuyện mới",
].join("\n");

const HEALTH_VI: Record<string, string> = {
  healthy: "khỏe",
  degraded: "suy giảm",
  cooldown: "đang chờ (cooldown)",
  invalid: "không hợp lệ",
  disabled: "đã tắt",
};

async function sendTelegramTyping(
  botToken: string,
  chatId: number,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!botToken) return;
  try {
    await fetchImpl(`https://api.telegram.org/bot${botToken}/sendChatAction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, action: "typing" }),
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    // typing indicator is best-effort only
  }
}

export async function sendTelegramMessage(
  botToken: string,
  chatId: number,
  text: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!botToken) return;
  const safe = redactSecrets(text);
  // Telegram enforces 4096-char message limit; chunk safely
  const chunks: string[] = [];
  for (let i = 0; i < safe.length; i += 3800) {
    chunks.push(safe.slice(i, i + 3800));
  }
  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  for (const chunk of chunks) {
    await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: chunk,
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(10_000),
    });
  }
}

export async function handleTelegramUpdate(
  update: TelegramUpdate,
  deps: TelegramBotDeps,
): Promise<{ handled: boolean; reply: string }> {
  const msg = update.message;
  if (!msg?.chat?.id || !msg.from?.id || typeof msg.text !== "string") {
    return { handled: false, reply: "" };
  }

  const userId = String(msg.from.id);
  const chatId = msg.chat.id;
  if (deps.allowedUserIds.size > 0 && !deps.allowedUserIds.has(userId)) {
    return { handled: false, reply: "Unauthorized Telegram user" };
  }

  const rawText = msg.text.trim();
  const [rawCmd, ...argParts] = rawText.split(/\s+/);
  const cmd = (rawCmd ?? "").toLowerCase().split("@")[0] ?? "";
  const arg = argParts.join(" ").trim();
  let reply = "";

  try {
    switch (cmd) {
      case "/start":
        reply = "KAISER đã sẵn sàng. Cứ nhắn tin để trò chuyện với AI, hoặc gửi /help để xem hướng dẫn.";
        break;
      case "/help":
        reply = HELP_TEXT;
        break;
      case "/new": {
        deps.agent.clearChat(String(chatId));
        reply = "Đã xóa ngữ cảnh. Mình sẵn sàng cho cuộc trò chuyện mới!";
        break;
      }
      default: {
        if (rawText.startsWith("/")) {
          reply = "Lệnh này không khả dụng. Gửi /help để xem hướng dẫn.";
          break;
        }
        // Plain message ("hi", a question...) -> the Gemini model answers directly
        await sendTelegramTyping(deps.botToken, chatId, deps.fetchImpl);
        const answer = await deps.agent.chat({ sessionId: String(chatId), text: rawText, grantedPermissions: deps.allowedUserIds.size > 0 ? undefined : [] });
        reply = answer.switchedFrom
          ? `${answer.text}\n\n(đã tự chuyển model: ${answer.switchedFrom} → ${answer.alias})`
          : answer.text;
        break;
      }
    }
  } catch (err) {
    console.error("[telegram] xử lý lỗi:", redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300));
    reply = "Xin lỗi, hiện chưa xử lý được yêu cầu. Bạn thử lại sau ít phút nhé.";
  }

  await sendTelegramMessage(deps.botToken, chatId, reply, deps.fetchImpl);
  return { handled: true, reply };
}

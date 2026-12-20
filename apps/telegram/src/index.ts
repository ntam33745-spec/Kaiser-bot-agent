
/**
 * @kaiser/telegram
 * KAISER Telegram Gateway
 *
 * Normal messages -> Direct AI Chat
 * /task -> Agent Task Runtime
 */

import {
  redactSecrets,
  type ModelAlias,
} from "../../../packages/shared/src/index.ts";

import type {
  KaiserAgentCore,
} from "../../../packages/agent-core/src/index.ts";

import type {
  ApiKeyRotationEngine,
} from "../../../packages/key-manager/src/index.ts";

import type {
  GeminiModelProvider,
} from "../../../packages/model-providers/src/index.ts";

import type {
  SessionMemoryRuntime,
} from "../../../packages/session-memory/src/index.ts";

import type {
  SkillsRuntime,
} from "../../../packages/skills-runtime/src/index.ts";

import type {
  SubAgentRuntime,
} from "../../../packages/subagents/src/index.ts";

// =====================================================
// TELEGRAM TYPES
// =====================================================

export interface TelegramUpdate {
  update_id?: number;

  message?: {
    message_id?: number;

    from?: {
      id?: number;
      username?: string;
      first_name?: string;
    };

    chat?: {
      id?: number;
    };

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

// =====================================================
// HELP
// =====================================================

const HELP_TEXT = [
  "KAISER — AI Assistant",
  "",
  "Gửi tin nhắn bình thường để trò chuyện trực tiếp với AI.",
  "",
  "COMMANDS:",
  "/start — Khởi động Kaiser",
  "/help — Hướng dẫn sử dụng",
  "/new — Bắt đầu hội thoại mới",
  "/task <description> — Chạy Agent Task",
  "/status — Trạng thái hệ thống",
  "/models — Danh sách model",
  "/models helium — Chọn Gemini Helium",
  "/models angon — Chọn Gemini Angon",
  "/models carbon — Chọn Gemini Carbon",
  "/keys — Kiểm tra API Keys",
  "/tasks — Danh sách Task",
  "/resume <task_id> — Tiếp tục Task",
  "/cancel <task_id> — Hủy Task",
  "/skills — Danh sách Skills",
  "/agents — Danh sách Agents",
  "/memory — Kiểm tra Memory",
  "/prompt [text] — Quản lý System Prompt",
].join("\n");

const HEALTH_VI: Record<string, string> = {
  healthy: "khỏe",
  degraded: "suy giảm",
  cooldown: "đang cooldown",
  invalid: "không hợp lệ",
  disabled: "đã tắt",
};

// =====================================================
// TYPING INDICATOR
// =====================================================

async function sendTelegramTyping(
  botToken: string,
  chatId: number,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!botToken) return;

  try {
    await fetchImpl(
      `https://api.telegram.org/bot${botToken}/sendChatAction`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          chat_id: chatId,
          action: "typing",
        }),
        signal: AbortSignal.timeout(5000),
      }
    );
  } catch {
    // Typing indicator is optional.
  }
}

// =====================================================
// SEND TELEGRAM MESSAGE
// =====================================================

export async function sendTelegramMessage(
  botToken: string,
  chatId: number,
  text: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!botToken) return;

  const safeText = redactSecrets(text);

  const chunks: string[] = [];

  for (
    let i = 0;
    i < safeText.length;
    i += 3800
  ) {
    chunks.push(
      safeText.slice(i, i + 3800)
    );
  }

  if (chunks.length === 0) {
    chunks.push("Không có nội dung phản hồi.");
  }

  const url =
    `https://api.telegram.org/bot${botToken}/sendMessage`;

  for (const chunk of chunks) {
    const response = await fetchImpl(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          chat_id: chatId,
          text: chunk,
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(10000),
      }
    );

    if (!response.ok) {
      throw new Error(
        `Telegram sendMessage failed: ${response.status}`
      );
    }
  }
}

// =====================================================
// MAIN UPDATE HANDLER
// =====================================================

export async function handleTelegramUpdate(
  update: TelegramUpdate,
  deps: TelegramBotDeps,
): Promise<{
  handled: boolean;
  reply: string;
}> {
  const msg = update.message;

  if (
    !msg?.chat?.id ||
    !msg.from?.id ||
    typeof msg.text !== "string"
  ) {
    return {
      handled: false,
      reply: "",
    };
  }

  const userId = String(msg.from.id);
  const chatId = msg.chat.id;

  // Authorization
  if (
    deps.allowedUserIds.size > 0 &&
    !deps.allowedUserIds.has(userId)
  ) {
    return {
      handled: false,
      reply: "Unauthorized Telegram user",
    };
  }

  const rawText = msg.text.trim();

  if (!rawText) {
    return {
      handled: false,
      reply: "",
    };
  }

  const [rawCmd, ...argParts] =
    rawText.split(/\s+/);

  const cmd =
    (rawCmd ?? "")
      .toLowerCase()
      .split("@")[0] ?? "";

  const arg = argParts.join(" ").trim();

  let reply = "";

  try {
    switch (cmd) {

      // =============================================
      // START
      // =============================================

      case "/start": {
        reply = [
          "KAISER ONLINE",
          "",
          `Operator ${userId} verified.`,
          "",
          "Tôi đã sẵn sàng trò chuyện với bạn.",
          "Hãy gửi tin nhắn bất kỳ để bắt đầu.",
          "",
          "Gửi /help để xem lệnh.",
        ].join("\n");

        break;
      }

      // =============================================
      // HELP
      // =============================================

      case "/help": {
        reply = HELP_TEXT;
        break;
      }

      // =============================================
      // NEW CHAT
      // =============================================

      case "/new": {
        deps.agent.clearChat(
          String(chatId)
        );

        reply =
          "Đã xóa lịch sử hội thoại.\n" +
          "KAISER sẵn sàng cho cuộc trò chuyện mới.";

        break;
      }

      // =============================================
      // EXPLICIT TASK EXECUTION
      // =============================================

      case "/task": {
        if (!arg) {
          reply =
            "Cách sử dụng:\n" +
            "/task <mô tả công việc>";

          break;
        }

        const created =
          await deps.agent.createTask({
            source: "telegram",
            requesterId: userId,
            prompt: arg,
          });

        await sendTelegramMessage(
          deps.botToken,
          chatId,
          [
            "KAISER TASK",
            `Task ID: ${created.id}`,
            `Plan: ${created.subtasks.length} subtask(s)`,
            `Model: ${created.modelAlias}`,
            "",
            "Đang thực thi...",
          ].join("\n"),
          deps.fetchImpl
        );

        const completed =
          await deps.agent.runTask(
            created.id
          );

        const answers =
          completed.subtasks
            .filter(
              (s) =>
                s.status === "completed" &&
                s.summary
            )
            .map(
              (s) => s.summary as string
            );

        reply = [
          ...(answers.length > 0
            ? [
                answers.join("\n\n"),
                "",
                "----------------",
              ]
            : []),

          `KAISER REPORT — ${completed.id}`,

          `Status: ${completed.status.toUpperCase()}`,

          ...completed.subtasks.map(
            (s) =>
              `• [${s.status}] ${s.title} (${s.assignedAgent})`
          ),

          "",

          completed.executionSummaries
            .slice(-1)
            .join("\n"),
        ].join("\n");

        break;
      }

      // =============================================
      // STATUS
      // =============================================

      case "/status": {
        const def =
          deps.models.getDefaultModel();

        const keyViews =
          deps.keys.listPublicViews();

        const healthy =
          keyViews.filter(
            (k) => k.health === "healthy"
          ).length;

        const tasks =
          await deps.memory.listTasks();

        const active =
          tasks.filter(
            (t) =>
              t.status === "running" ||
              t.status === "planning"
          ).length;

        const prompt =
          await deps.memory.getActiveSystemPrompt();

        const lastSwitch =
          deps.models.getLastFailoverEvent();

        reply = [
          "KAISER STATUS",
          "",
          `Default Model: ${def.displayName}`,
          `Alias: ${def.alias}`,
          `Model ID: ${def.modelId}`,
          "",
          `Auto Failover: enabled`,
          lastSwitch
            ? `Last Failover: ${lastSwitch.fromAlias} -> ${lastSwitch.toAlias}`
            : "Last Failover: none",
          "",
          `System Prompt: v${prompt.version}`,
          `API Keys: ${keyViews.length}/100`,
          `Healthy Keys: ${healthy}`,
          `Rotation: ${deps.keys.getStrategy()}`,
          "",
          `Tasks: ${tasks.length}`,
          `Active Tasks: ${active}`,
          `Skills: ${deps.skills.listSkills().filter((s) => s.enabled).length}`,
          `Agents: ${deps.subagents.listAgents().filter((a) => a.enabled).length}`,
        ].join("\n");

        break;
      }

      // =============================================
      // MODELS
      // =============================================

      case "/models": {
        if (
          arg &&
          ["helium", "angon", "carbon"].includes(
            arg.toLowerCase()
          )
        ) {
          const alias =
            arg.toLowerCase() as ModelAlias;

          const updated =
            deps.models.updateModel(
              alias,
              {
                isDefault: true,
                enabled: true,
              }
            );

          reply =
            `Đã chuyển model mặc định sang ${updated.displayName}.\n` +
            `Model ID: ${updated.modelId}`;

        } else {
          const healthMap =
            new Map(
              deps.models
                .getModelHealth()
                .map((h) => [h.alias, h])
            );

          reply =
            deps.models
              .listModels()
              .map((m) => {
                const health =
                  healthMap.get(m.alias);

                const cooldown =
                  health?.inCooldown
                    ? " | COOLDOWN"
                    : "";

                return [
                  m.isDefault
                    ? "[DEFAULT] "
                    : "",
                  `${m.displayName} (${m.alias})`,
                  `Model: ${m.modelId}`,
                  `Fallback: ${m.fallbackAlias ?? "none"}`,
                  `Status: ${m.enabled ? "enabled" : "disabled"}`,
                  cooldown,
                ].join(" | ");
              })
              .join("\n\n");
        }

        break;
      }

      // =============================================
      // API KEYS
      // =============================================

      case "/keys": {
        const views =
          deps.keys.listPublicViews();

        if (views.length === 0) {
          reply =
            "Chưa có Gemini API Key nào được cấu hình.";
          break;
        }

        reply = [
          `API KEY POOL (${views.length}/100)`,
          "",
          ...views
            .slice(0, 20)
            .map(
              (k) =>
                `• ${k.label} | ${k.maskedKey}\n` +
                `  Status: ${HEALTH_VI[k.health] ?? k.health}\n` +
                `  Success: ${k.successCount} | Errors: ${k.failureCount}` +
                (
                  k.lastErrorMessage
                    ? `\n  Last error: ${k.lastErrorMessage}`
                    : ""
                )
            ),
          views.length > 20
            ? `...and ${views.length - 20} more.`
            : "",
        ].filter(Boolean).join("\n");

        break;
      }

      // =============================================
      // TASK LIST
      // =============================================

      case "/tasks": {
        const tasks =
          (
            await deps.memory.listTasks()
          ).slice(0, 10);

        if (tasks.length === 0) {
          reply = "Chưa có Task nào.";
        } else {
          reply = tasks
            .map(
              (t) =>
                `• ${t.id}\n` +
                `  ${t.title}\n` +
                `  Status: ${t.status}\n` +
                `  Model: ${t.modelAlias}\n` +
                `  Subtasks: ${t.subtasks.length}`
            )
            .join("\n\n");
        }

        break;
      }

      // =============================================
      // RESUME
      // =============================================

      case "/resume": {
        if (!arg) {
          reply =
            "Usage: /resume <task_id>";
          break;
        }

        const resumed =
          await deps.agent.resumeTask(arg);

        reply = [
          `Task: ${resumed.id}`,
          `Status: ${resumed.status}`,
          "",
          resumed.executionSummaries
            .slice(-2)
            .join("\n"),
        ].join("\n");

        break;
      }

      // =============================================
      // CANCEL
      // =============================================

      case "/cancel": {
        if (!arg) {
          reply =
            "Usage: /cancel <task_id>";
          break;
        }

        const cancelled =
          await deps.agent.cancelTask(arg);

        reply =
          `Task ${cancelled.id} status: ${cancelled.status}`;

        break;
      }

      // =============================================
      // SKILLS
      // =============================================

      case "/skills": {
        reply =
          deps.skills
            .listSkills()
            .map(
              (s) =>
                `• ${s.name}@${s.version} ` +
                `[${s.enabled ? "on" : "off"}] — ${s.description}`
            )
            .join("\n") ||
          "No skills available.";

        break;
      }

      // =============================================
      // AGENTS
      // =============================================

      case "/agents": {
        reply =
          deps.subagents
            .listAgents()
            .map(
              (a) =>
                `• ${a.displayName} (${a.role})\n` +
                `  Model: ${a.preferredModelAlias}\n` +
                `  Permissions: ${a.permissions.join(", ")}`
            )
            .join("\n") ||
          "No agents available.";

        break;
      }

      // =============================================
      // MEMORY
      // =============================================

      case "/memory": {
        const entries =
          await deps.memory.listMemory(
            undefined,
            8
          );

        reply =
          entries.length === 0
            ? "Memory store is empty."
            : entries
                .map(
                  (e) =>
                    `• [${e.scope}] ${e.key}: ${e.value.slice(0, 100)}`
                )
                .join("\n");

        break;
      }

      // =============================================
      // SYSTEM PROMPT
      // =============================================

      case "/prompt": {
        if (arg) {
          const saved =
            await deps.memory.updateSystemPrompt(
              arg,
              `telegram:${userId}`,
              "Updated via Telegram"
            );

          reply =
            `System Prompt saved: v${saved.version}`;
        } else {
          const current =
            await deps.memory.getActiveSystemPrompt();

          reply = [
            `SYSTEM PROMPT v${current.version}`,
            `Author: ${current.author}`,
            "",
            current.content,
          ].join("\n");
        }

        break;
      }

      // =============================================
      // UNKNOWN COMMAND OR DIRECT AI CHAT
      // =============================================

      default: {
        if (rawText.startsWith("/")) {
          reply =
            `Lệnh không hợp lệ: ${cmd}\n` +
            "Gửi /help để xem danh sách lệnh.";

          break;
        }

        // Normal message -> direct AI response
        await sendTelegramTyping(
          deps.botToken,
          chatId,
          deps.fetchImpl
        );

        const answer =
          await deps.agent.chat({
            sessionId: String(chatId),
            text: rawText,
          });

        reply = answer.text;

        if (answer.switchedFrom) {
          reply +=
            `\n\n[Model failover: ${answer.switchedFrom} → ${answer.alias}]`;
        }

        break;
      }
    }

  } catch (err) {
    reply =
      `Lỗi KAISER: ${
        redactSecrets(
          err instanceof Error
            ? err.message
            : String(err)
        )
      }`;
  }

  await sendTelegramMessage(
    deps.botToken,
    chatId,
    reply,
    deps.fetchImpl
  );

  return {
    handled: true,
    reply,
  };
}

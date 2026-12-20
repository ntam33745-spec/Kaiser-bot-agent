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
  "KAISER Autonomous Agent Harness",
  "",
  "Commands:",
  "/start — Welcome & authorization check",
  "/help — List all commands",
  "/status — Agent, model & API key health summary",
  "/models [alias] — View or switch default Gemini alias (helium|neon|carbon|argon)",
  "/keys — View masked API key pool health (max 100)",
  "/tasks — List recent tasks & verification status",
  "/resume <task_id> — Resume a paused/failed task from checkpoint",
  "/cancel <task_id> — Cancel an active task",
  "/skills — List loaded/available skills",
  "/agents — List specialized sub-agents",
  "/memory — Inspect recent execution & recovery memory",
  "/prompt [new text] — View or update versioned System Prompt",
  "",
  "Send any plain engineering request to create & run a structured task.",
].join("\n");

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
        reply = `KAISER online. Operator ${userId} verified.\nUse /help for commands or send a task description.`;
        break;
      case "/help":
        reply = HELP_TEXT;
        break;
      case "/status": {
        const def = deps.models.getDefaultModel();
        const keyViews = deps.keys.listPublicViews();
        const healthy = keyViews.filter((k) => k.health === "healthy").length;
        const tasks = await deps.memory.listTasks();
        const active = tasks.filter((t) => t.status === "running" || t.status === "planning").length;
        const prompt = await deps.memory.getActiveSystemPrompt();
        const lastSwitch = deps.models.getLastFailoverEvent();
        reply = [
          "KAISER STATUS",
          `Default Model: ${def.displayName} (${def.alias} -> ${def.modelId})`,
          `503 Auto-Failover: enabled${lastSwitch ? ` (last: ${lastSwitch.fromAlias} -> ${lastSwitch.toAlias})` : ""}`,
          `System Prompt: v${prompt.version}`,
          `API Keys: ${keyViews.length}/100 configured (${healthy} healthy)`,
          `Rotation Strategy: ${deps.keys.getStrategy()}`,
          `Tasks: ${tasks.length} total, ${active} active`,
          `Skills: ${deps.skills.listSkills().filter((s) => s.enabled).length} enabled`,
          `Sub-Agents: ${deps.subagents.listAgents().filter((a) => a.enabled).length} active`,
        ].join("\n");
        break;
      }
      case "/models": {
        if (arg && ["helium", "neon", "carbon", "argon"].includes(arg.toLowerCase())) {
          const alias = arg.toLowerCase() as ModelAlias;
          const updated = deps.models.updateModel(alias, { isDefault: true, enabled: true });
          reply = `Default model switched to ${updated.displayName} (${updated.modelId}).`;
        } else {
          const healthMap = new Map(deps.models.getModelHealth().map((h) => [h.alias, h]));
          const list = deps.models.listModels();
          reply = list
            .map((m) => {
              const h = healthMap.get(m.alias);
              const cd = h?.inCooldown ? " | 503-COOLDOWN" : "";
              return `${m.isDefault ? "[DEFAULT] " : ""}${m.displayName} (${m.alias}) -> ${m.modelId} | fallback=${m.fallbackAlias ?? "auto"} | ${m.enabled ? "enabled" : "disabled"}${cd}`;
            })
            .join("\n");
        }
        break;
      }
      case "/prompt": {
        if (arg) {
          const saved = await deps.memory.updateSystemPrompt(arg, `telegram:${userId}`, "Updated via Telegram");
          reply = `System Prompt saved as v${saved.version}. All new requests will apply it immediately.`;
        } else {
          const current = await deps.memory.getActiveSystemPrompt();
          reply = `SYSTEM PROMPT v${current.version} (${current.author}):\n\n${current.content}`;
        }
        break;
      }
      case "/keys": {
        const views = deps.keys.listPublicViews();
        if (views.length === 0) {
          reply = "No Gemini API keys configured yet. Add keys from the Dashboard API Key Manager.";
        } else {
          const summary = views
            .slice(0, 20)
            .map(
              (k) =>
                `• ${k.label} [${k.projectId}] ${k.maskedKey} — ${k.health} (ok:${k.successCount} err:${k.failureCount})${k.lastErrorMessage ? `\n  last error: ${k.lastErrorMessage}` : ""}`,
            )
            .join("\n");
          reply = `API Key Pool (${views.length}/100):\n${summary}${views.length > 20 ? `\n...and ${views.length - 20} more.` : ""}`;
        }
        break;
      }
      case "/tasks": {
        const tasks = (await deps.memory.listTasks()).slice(0, 10);
        if (tasks.length === 0) {
          reply = "No tasks recorded yet.";
        } else {
          reply = tasks
            .map((t) => `• ${t.id}\n  ${t.title}\n  status=${t.status} | model=${t.modelAlias} | subtasks=${t.subtasks.length}`)
            .join("\n");
        }
        break;
      }
      case "/resume": {
        if (!arg) {
          reply = "Usage: /resume <task_id>";
        } else {
          const resumed = await deps.agent.resumeTask(arg);
          reply = `Task ${resumed.id} resumed -> status=${resumed.status}\n${resumed.executionSummaries.slice(-2).join("\n")}`;
        }
        break;
      }
      case "/cancel": {
        if (!arg) {
          reply = "Usage: /cancel <task_id>";
        } else {
          const cancelled = await deps.agent.cancelTask(arg);
          reply = `Task ${cancelled.id} marked ${cancelled.status}.`;
        }
        break;
      }
      case "/skills": {
        reply = deps.skills
          .listSkills()
          .map((s) => `• ${s.name}@${s.version} [${s.enabled ? "on" : "off"}] — ${s.description}`)
          .join("\n");
        break;
      }
      case "/agents": {
        reply = deps.subagents
          .listAgents()
          .map((a) => `• ${a.displayName} (${a.role}) [${a.preferredModelAlias}] — perms: ${a.permissions.join(",")}`)
          .join("\n");
        break;
      }
      case "/memory": {
        const entries = await deps.memory.listMemory(undefined, 8);
        reply =
          entries.length === 0
            ? "Memory store is empty."
            : entries
                .map((e) => `• [${e.scope}] ${e.key}: ${e.value.slice(0, 100)}`)
                .join("\n");
        break;
      }
      default: {
        // Free-text message creates and executes an autonomous engineering task
        const created = await deps.agent.createTask({
          source: "telegram",
          requesterId: userId,
          prompt: rawText,
        });
        await sendTelegramMessage(
          deps.botToken,
          chatId,
          `Task created: ${created.id}\nPlan: ${created.subtasks.length} subtask(s)\nModel: ${created.modelAlias}\nStarting execution...`,
          deps.fetchImpl,
        );
        const completed = await deps.agent.runTask(created.id);
        reply = [
          `KAISER REPORT — ${completed.id}`,
          `Status: ${completed.status.toUpperCase()}`,
          ...completed.subtasks.map(
            (s) => `• [${s.status}] ${s.title} (${s.assignedAgent})${s.error ? `\n  error: ${s.error}` : ""}`,
          ),
          "",
          completed.executionSummaries.slice(-2).join("\n"),
        ].join("\n");
        break;
      }
    }
  } catch (err) {
    reply = `KAISER Error: ${redactSecrets(err instanceof Error ? err.message : String(err))}`;
  }

  await sendTelegramMessage(deps.botToken, chatId, reply, deps.fetchImpl);
  return { handled: true, reply };
}

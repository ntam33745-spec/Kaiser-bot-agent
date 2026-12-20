
/**
 * @kaiser/agent-core
 * KAISER Agent Core
 *
 * Supports:
 * - Direct AI conversation
 * - Persistent Task execution through existing runtime
 * - System Prompt
 * - Model failover
 * - Secret redaction
 */

import {
  HarnessContext,
  StructuredLogger,
  createId,
  nowIso,
  redactSecrets,
  type ModelAlias,
  type TaskRecord,
} from "../../shared/src/index.ts";

import { GeminiModelProvider } from "../../model-providers/src/index.ts";
import { SessionMemoryRuntime } from "../../session-memory/src/index.ts";
import { SkillsRuntime } from "../../skills-runtime/src/index.ts";
import { McpRuntime } from "../../mcp-runtime/src/index.ts";
import { ToolRuntime } from "../../tool-runtime/src/index.ts";
import { SubAgentRuntime } from "../../subagents/src/index.ts";

import {
  analyzeTaskRequest,
  buildDefaultRecoveryPlan,
} from "../../planning/src/index.ts";

import { ExecutionRuntime } from "../../execution/src/index.ts";

import {
  summarizeTaskVerification,
  verifySubtaskOutput,
} from "../../verification/src/index.ts";

export interface KaiserOrchestratorDeps {
  harness: HarnessContext;
  models: GeminiModelProvider;
  memory: SessionMemoryRuntime;
  skills: SkillsRuntime;
  mcp: McpRuntime;
  tools: ToolRuntime;
  subagents: SubAgentRuntime;
  executor: ExecutionRuntime;
  logger: StructuredLogger;
}

type ChatMessage = {
  role: "user" | "model";
  text: string;
};

export class KaiserAgentCore {
  private readonly deps: KaiserOrchestratorDeps;

  private readonly chatHistory = new Map<
    string,
    ChatMessage[]
  >();

  constructor(deps: KaiserOrchestratorDeps) {
    this.deps = deps;
  }

  // =====================================================
  // DIRECT AI CHAT
  // =====================================================

  async chat(input: {
    sessionId: string;
    text: string;
    modelAlias?: ModelAlias;
  }): Promise<{
    text: string;
    alias: ModelAlias;
    modelId: string;
    switchedFrom: ModelAlias | null;
  }> {
    const userText = input.text.trim();

    if (!userText) {
      throw new Error("Tin nhắn không được để trống.");
    }

    if (!input.sessionId) {
      throw new Error("Chat session ID không hợp lệ.");
    }

    const activePrompt =
      await this.deps.memory.getActiveSystemPrompt();

    const systemPrompt = [
      activePrompt.content,
      "",
      "You are KAISER, an advanced AI assistant.",
      "You are communicating directly with the user.",
      "Respond naturally and intelligently.",
      "Use Vietnamese when the user speaks Vietnamese.",
      "Answer ordinary questions directly.",
      "Do not create Task IDs for ordinary conversations.",
      "Do not produce artificial task reports.",
      "Never claim that an action was completed unless it was actually executed.",
      "When the user requests coding, provide complete and useful code.",
      "When the user requests explanations, explain clearly.",
    ].join("\n");

    const previous =
      this.chatHistory.get(input.sessionId) ?? [];

    const messages: ChatMessage[] = [
      ...previous,
      {
        role: "user",
        text: userText,
      },
    ];

    const response = await this.deps.models.generate({
      alias: input.modelAlias,
      systemPrompt,
      messages,
    });

    const answer = redactSecrets(response.text);

    if (!answer.trim()) {
      throw new Error("Model trả về nội dung rỗng.");
    }

    const updatedHistory: ChatMessage[] = [
      ...messages,
      {
        role: "model",
        text: answer,
      },
    ].slice(-20);

    this.chatHistory.set(
      input.sessionId,
      updatedHistory
    );

    // Limit memory usage
    if (this.chatHistory.size > 200) {
      const oldestSession =
        this.chatHistory.keys().next().value;

      if (oldestSession !== undefined) {
        this.chatHistory.delete(oldestSession);
      }
    }

    this.deps.logger.info(
      "agent-core",
      "Direct chat completed",
      {
        sessionId: input.sessionId,
        modelAlias: response.alias,
        modelId: response.modelId,
        responseLength: answer.length,
      }
    );

    return {
      text: answer,
      alias: response.alias,
      modelId: response.modelId,
      switchedFrom: response.switchedFrom,
    };
  }

  // =====================================================
  // CLEAR CHAT
  // =====================================================

  clearChat(sessionId: string): void {
    this.chatHistory.delete(sessionId);

    this.deps.logger.info(
      "agent-core",
      "Chat history cleared",
      { sessionId }
    );
  }

  // =====================================================
  // CREATE TASK
  // =====================================================

  async createTask(input: {
    source: TaskRecord["source"];
    requesterId: string;
    prompt: string;
    modelAlias?: ModelAlias;
    title?: string;
  }): Promise<TaskRecord> {
    const prompt = input.prompt.trim();

    if (!prompt) {
      throw new Error("Task prompt cannot be empty.");
    }

    const understanding = analyzeTaskRequest(prompt);

    const id = createId("task");
    const ts = nowIso();

    const task: TaskRecord = {
      id,
      source: input.source,
      requesterId: input.requesterId,
      title:
        input.title?.trim() ||
        understanding.objective.slice(0, 72),
      prompt,
      status: "planning",
      modelAlias:
        input.modelAlias ??
        this.deps.models.getDefaultModel().alias,
      subtasks: buildDefaultRecoveryPlan(
        id,
        understanding
      ),
      executionSummaries: [
        `Objective parsed: ${understanding.relevantAreas.join(", ")} | tools: ${understanding.requiredTools.join(", ")}`,
      ],
      createdAt: ts,
      updatedAt: ts,
    };

    await this.deps.memory.saveTask(task);

    await this.deps.memory.createCheckpoint(
      task,
      "Initial task plan persisted"
    );

    await this.deps.harness.emit(
      "task:created",
      {
        taskId: task.id,
        title: task.title,
      }
    );

    this.deps.logger.info(
      "agent-core",
      "Task created",
      {
        taskId: task.id,
        subtasks: task.subtasks.length,
        modelAlias: task.modelAlias,
      }
    );

    return task;
  }

  // =====================================================
  // RUN TASK
  // =====================================================

  async runTask(taskId: string): Promise<TaskRecord> {
    const task =
      await this.deps.memory.getTask(taskId);

    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }

    if (task.status === "cancelled") {
      return task;
    }

    const activePrompt =
      await this.deps.memory.getActiveSystemPrompt();

    const relevantSkills =
      this.deps.skills.discoverForTask(
        task.prompt,
        3
      );

    const skillContext =
      this.deps.skills.formatPromptContext(
        relevantSkills
      );

    await this.deps.harness.emit(
      "task:status",
      {
        taskId: task.id,
        status: "running",
      }
    );

    await this.deps.executor.executeTask(task, {
      runSubtask: async (subtask) => {
        const agent =
          this.deps.subagents.getProfile(
            subtask.assignedAgent
          );

        const systemPrompt = [
          activePrompt.content,
          `Active Sub-Agent: ${agent.displayName} (${agent.role})`,
          `Mission: ${agent.mission}`,
          `Permitted Levels: ${agent.permissions.join(", ")}`,
          skillContext
            ? `Relevant Skills:\n${skillContext}`
            : "",
          "Provide a concise engineering execution summary.",
          "Do not claim unverified tool success.",
        ]
          .filter(Boolean)
          .join("\n");

        const response =
          await this.deps.models.generate({
            alias: task.modelAlias,
            systemPrompt,
            messages: [
              {
                role: "user",
                text: [
                  `Parent Task: ${task.title}`,
                  `Original Request: ${task.prompt}`,
                  `Subtask: ${subtask.title} — ${subtask.description}`,
                  `Expected Result: ${subtask.expectedResult}`,
                ].join("\n"),
              },
            ],
            dedupeKey:
              `${task.id}:${subtask.id}:${subtask.attempts}`,
          });

        if (response.switchedFrom) {
          task.executionSummaries.push(
            `Model auto-switched: ${response.switchedFrom} -> ${response.alias} (${response.modelId})`
          );
        }

        const safeText =
          redactSecrets(response.text);

        const verification =
          verifySubtaskOutput(
            subtask,
            safeText,
            [
              {
                check: "provider_response_received",
                passed: safeText.length > 0,
                detail:
                  `Model ${response.alias} (${response.modelId}) returned ${safeText.length} chars`,
              },
              {
                check: "system_prompt_applied",
                passed: response.systemPromptApplied,
                detail: response.systemPromptApplied
                  ? `Applied System Prompt v${activePrompt.version} (${agent.role})`
                  : "No system prompt attached",
              },
              {
                check: "secret_redaction_clean",
                passed: safeText === response.text,
                detail: safeText === response.text
                  ? "No raw secrets detected"
                  : "Sensitive patterns were redacted",
              },
            ]
          );

        subtask.evidence = verification.evidence;
        subtask.summary = safeText.slice(0, 3500);

        return {
          ok: verification.status === "completed",
          summary: subtask.summary,
          error:
            verification.status === "completed"
              ? undefined
              : "Verification marked subtask partial/failed",
        };
      },

      onCheckpoint: async (
        updatedTask,
        summary
      ) => {
        updatedTask.executionSummaries.push(
          summary
        );

        const checkpoint =
          await this.deps.memory.createCheckpoint(
            updatedTask,
            summary
          );

        await this.deps.harness.emit(
          "task:checkpoint",
          {
            taskId: updatedTask.id,
            checkpointId: checkpoint.id,
          }
        );
      },
    });

    const report =
      summarizeTaskVerification(task);

    task.status = report.overallStatus;

    task.executionSummaries.push(
      `Verification: ${report.evidenceSummary}`
    );

    await this.deps.memory.saveTask(task);

    await this.deps.memory.remember(
      "execution",
      `task:${task.id}`,
      `${task.title} -> ${task.status} (${report.evidenceSummary})`,
      {
        modelAlias: task.modelAlias,
        skills: relevantSkills.map(
          (skill) => skill.name
        ),
      }
    );

    await this.deps.harness.emit(
      "task:status",
      {
        taskId: task.id,
        status: task.status,
        detail: report.evidenceSummary,
      }
    );

    return task;
  }

  // =====================================================
  // PAUSE TASK
  // =====================================================

  async pauseTask(
    taskId: string
  ): Promise<TaskRecord> {
    const task =
      await this.deps.memory.getTask(taskId);

    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }

    this.deps.executor.cancelTask(taskId);

    task.status = "paused";

    await this.deps.memory.createCheckpoint(
      task,
      "Paused by operator"
    );

    return task;
  }

  // =====================================================
  // CANCEL TASK
  // =====================================================

  async cancelTask(
    taskId: string
  ): Promise<TaskRecord> {
    const task =
      await this.deps.memory.getTask(taskId);

    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }

    this.deps.executor.cancelTask(taskId);

    task.status = "cancelled";

    await this.deps.memory.createCheckpoint(
      task,
      "Cancelled by operator"
    );

    return task;
  }

  // =====================================================
  // RESUME TASK
  // =====================================================

  async resumeTask(
    taskId: string
  ): Promise<TaskRecord> {
    const task =
      await this.deps.memory.getTask(taskId);

    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }

    for (const subtask of task.subtasks) {
      if (
        subtask.status === "failed" ||
        subtask.status === "paused"
      ) {
        subtask.status = "pending";
        subtask.attempts = 0;
      }
    }

    task.status = "running";

    await this.deps.memory.saveTask(task);

    return this.runTask(taskId);
  }
}

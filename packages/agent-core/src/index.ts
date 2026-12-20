/**
 * @kaiser/agent-core
 * Main KAISER Orchestrator tying together the Cordis-inspired HarnessContext,
 * GeminiModelProvider, SessionMemoryRuntime, SkillsRuntime, McpRuntime,
 * ToolRuntime, SubAgentRuntime, Planning, Execution, and Verification.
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

export class KaiserAgentCore {
  private readonly deps: KaiserOrchestratorDeps;

  constructor(deps: KaiserOrchestratorDeps) {
    this.deps = deps;
  }

  async createTask(input: {
    source: TaskRecord["source"];
    requesterId: string;
    prompt: string;
    modelAlias?: ModelAlias;
    title?: string;
  }): Promise<TaskRecord> {
    const understanding = analyzeTaskRequest(input.prompt);
    const id = createId("task");
    const ts = nowIso();
    const task: TaskRecord = {
      id,
      source: input.source,
      requesterId: input.requesterId,
      title: input.title?.trim() || understanding.objective.slice(0, 72),
      prompt: input.prompt.trim(),
      status: "planning",
      modelAlias: input.modelAlias ?? this.deps.models.getDefaultModel().alias,
      subtasks: buildDefaultRecoveryPlan(id, understanding),
      executionSummaries: [
        `Objective parsed: ${understanding.relevantAreas.join(", ")} | tools: ${understanding.requiredTools.join(", ")}`,
      ],
      createdAt: ts,
      updatedAt: ts,
    };

    await this.deps.memory.saveTask(task);
    await this.deps.memory.createCheckpoint(task, "Initial task plan persisted");
    await this.deps.harness.emit("task:created", { taskId: task.id, title: task.title });
    this.deps.logger.info("agent-core", "Task created", {
      taskId: task.id,
      subtasks: task.subtasks.length,
      modelAlias: task.modelAlias,
    });
    return task;
  }

  async runTask(taskId: string): Promise<TaskRecord> {
    const task = await this.deps.memory.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.status === "cancelled") return task;

    const activePrompt = await this.deps.memory.getActiveSystemPrompt();
    const relevantSkills = this.deps.skills.discoverForTask(task.prompt, 3);
    const skillContext = this.deps.skills.formatPromptContext(relevantSkills);

    await this.deps.harness.emit("task:status", { taskId: task.id, status: "running" });

    await this.deps.executor.executeTask(task, {
      runSubtask: async (subtask) => {
        const agent = this.deps.subagents.getProfile(subtask.assignedAgent);
        const systemPrompt = [
          activePrompt.content,
          `\nActive Sub-Agent: ${agent.displayName} (${agent.role})`,
          `Mission: ${agent.mission}`,
          `Permitted Levels: ${agent.permissions.join(", ")}`,
          skillContext ? `\nRelevant Skills:\n${skillContext}` : "",
          "\nProvide a concise engineering execution summary. Do not claim unverified tool success.",
        ]
          .filter(Boolean)
          .join("\n");

        const response = await this.deps.models.generate({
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
          dedupeKey: `${task.id}:${subtask.id}:${subtask.attempts}`,
        });

        if (response.switchedFrom) {
          task.executionSummaries.push(
            `Model auto-switched: ${response.switchedFrom} -> ${response.alias} (${response.modelId}) [${response.failoverReason ?? "failover"}]`,
          );
        }

        const safeText = redactSecrets(response.text);
        const verification = verifySubtaskOutput(subtask, safeText, [
          {
            check: "provider_response_received",
            passed: safeText.length > 0,
            detail: `Model ${response.alias} (${response.modelId}) returned ${safeText.length} chars${response.usedFallback ? ` after failover from ${response.switchedFrom}` : ""}`,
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
            detail:
              safeText === response.text
                ? "No raw secrets detected in model output"
                : "Sensitive patterns were redacted from model output",
          },
        ]);

        subtask.evidence = verification.evidence;
        subtask.summary = safeText.slice(0, 1200);
        return {
          ok: verification.status === "completed",
          summary: subtask.summary,
          error: verification.status === "completed" ? undefined : "Verification marked subtask partial/failed",
        };
      },
      onCheckpoint: async (updatedTask, summary) => {
        updatedTask.executionSummaries.push(summary);
        const cp = await this.deps.memory.createCheckpoint(updatedTask, summary);
        await this.deps.harness.emit("task:checkpoint", {
          taskId: updatedTask.id,
          checkpointId: cp.id,
        });
      },
    });

    const report = summarizeTaskVerification(task);
    task.status = report.overallStatus;
    task.executionSummaries.push(`Verification: ${report.evidenceSummary}`);
    await this.deps.memory.saveTask(task);
    await this.deps.memory.remember(
      "execution",
      `task:${task.id}`,
      `${task.title} -> ${task.status} (${report.evidenceSummary})`,
      { modelAlias: task.modelAlias, skills: relevantSkills.map((s) => s.name) },
    );
    await this.deps.harness.emit("task:status", {
      taskId: task.id,
      status: task.status,
      detail: report.evidenceSummary,
    });
    return task;
  }

  async pauseTask(taskId: string): Promise<TaskRecord> {
    const task = await this.deps.memory.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    this.deps.executor.cancelTask(taskId);
    task.status = "paused";
    await this.deps.memory.createCheckpoint(task, "Paused by operator");
    return task;
  }

  async cancelTask(taskId: string): Promise<TaskRecord> {
    const task = await this.deps.memory.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    this.deps.executor.cancelTask(taskId);
    task.status = "cancelled";
    await this.deps.memory.createCheckpoint(task, "Cancelled by operator");
    return task;
  }

  async resumeTask(taskId: string): Promise<TaskRecord> {
    const task = await this.deps.memory.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    for (const s of task.subtasks) {
      if (s.status === "failed" || s.status === "paused") {
        s.status = "pending";
        s.attempts = 0;
      }
    }
    task.status = "running";
    await this.deps.memory.saveTask(task);
    return this.runTask(taskId);
  }
}

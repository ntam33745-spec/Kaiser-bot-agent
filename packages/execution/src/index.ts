/**
 * @kaiser/execution
 * Dependency-aware Execution Runtime supporting:
 * - Parallel wave execution of independent subtasks
 * - Retry budgets, per-step timeouts, cooperative cancellation
 * - Checkpoint emission after every wave for crash/restart recovery
 */

import { computeExecutionBatches } from "../../planning/src/index.ts";
import { nowIso, type SubTask, type TaskRecord } from "../../shared/src/index.ts";

export interface ExecutionCallbacks {
  runSubtask(subtask: SubTask, signal: AbortSignal): Promise<{ ok: boolean; summary: string; error?: string }>;
  onCheckpoint(task: TaskRecord, summary: string): Promise<void>;
}

export class ExecutionRuntime {
  private readonly controllers = new Map<string, AbortController>();

  cancelTask(taskId: string): boolean {
    const ctrl = this.controllers.get(taskId);
    if (!ctrl) return false;
    ctrl.abort();
    return true;
  }

  async executeTask(
    task: TaskRecord,
    callbacks: ExecutionCallbacks,
    options?: { stepTimeoutMs?: number },
  ): Promise<TaskRecord> {
    const controller = new AbortController();
    this.controllers.set(task.id, controller);
    const stepTimeoutMs = options?.stepTimeoutMs ?? 45_000;

    try {
      const batches = computeExecutionBatches(task.subtasks);
      task.status = "running";
      task.updatedAt = nowIso();

      for (const batch of batches) {
        if (controller.signal.aborted) {
          task.status = "cancelled";
          await callbacks.onCheckpoint(task, "Task cancelled by operator");
          return task;
        }

        const pending = batch.filter((s) => s.status !== "completed" && s.status !== "cancelled");
        if (pending.length === 0) continue;

        await Promise.all(
          pending.map(async (subtask) => {
            subtask.status = "running";
            let lastError: string | undefined;

            while (subtask.attempts < subtask.maxAttempts) {
              if (controller.signal.aborted) {
                subtask.status = "cancelled";
                return;
              }
              subtask.attempts += 1;
              const stepCtrl = new AbortController();
              const onParentAbort = () => stepCtrl.abort();
              controller.signal.addEventListener("abort", onParentAbort, { once: true });
              const timer = setTimeout(() => stepCtrl.abort(), stepTimeoutMs);

              try {
                const outcome = await callbacks.runSubtask(subtask, stepCtrl.signal);
                if (outcome.ok) {
                  subtask.status = "completed";
                  subtask.summary = outcome.summary;
                  subtask.error = undefined;
                  subtask.checkpointAt = nowIso();
                  return;
                }
                lastError = outcome.error ?? outcome.summary;
              } catch (err) {
                lastError = err instanceof Error ? err.message : String(err);
              } finally {
                clearTimeout(timer);
                controller.signal.removeEventListener("abort", onParentAbort);
              }
            }

            subtask.status = controller.signal.aborted ? "cancelled" : "failed";
            subtask.error = lastError ?? "Exceeded retry attempts";
            subtask.checkpointAt = nowIso();
          }),
        );

        const doneNames = pending
          .filter((s) => s.status === "completed")
          .map((s) => s.title)
          .join(", ");
        await callbacks.onCheckpoint(
          task,
          doneNames ? `Wave completed: ${doneNames}` : "Wave finished with failures",
        );
      }

      return task;
    } finally {
      this.controllers.delete(task.id);
    }
  }
}

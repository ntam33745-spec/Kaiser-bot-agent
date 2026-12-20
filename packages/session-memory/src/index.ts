/**
 * @kaiser/session-memory
 * Persistent multi-scope memory runtime (swap point for D1, PostgreSQL, or in-memory).
 * Scopes: short_term, long_term, execution, project, recovery.
 * Also manages versioned system prompts and resumable task checkpoints.
 */

import {
  DEFAULT_SYSTEM_PROMPT,
  createId,
  nowIso,
  type MemoryScope,
  type TaskRecord,
  type TaskStatus,
} from "../../shared/src/index.ts";

export interface MemoryEntry {
  id: string;
  scope: MemoryScope;
  key: string;
  value: string;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface TaskCheckpoint {
  id: string;
  taskId: string;
  status: TaskStatus;
  completedSubtaskIds: string[];
  pendingSubtaskIds: string[];
  summary: string;
  createdAt: string;
}

export interface PromptVersion {
  version: number;
  content: string;
  author: string;
  note: string;
  createdAt: string;
}

export interface MemoryStoreAdapter {
  putMemory(entry: MemoryEntry): Promise<void>;
  listMemory(scope?: MemoryScope, limit?: number): Promise<MemoryEntry[]>;
  deleteMemory(id: string): Promise<boolean>;
  saveTask(task: TaskRecord): Promise<void>;
  getTask(taskId: string): Promise<TaskRecord | null>;
  listTasks(status?: TaskStatus): Promise<TaskRecord[]>;
  saveCheckpoint(cp: TaskCheckpoint): Promise<void>;
  listCheckpoints(taskId: string): Promise<TaskCheckpoint[]>;
  savePromptVersion(pv: PromptVersion): Promise<void>;
  listPromptVersions(): Promise<PromptVersion[]>;
}

export class InMemoryStoreAdapter implements MemoryStoreAdapter {
  private readonly memories = new Map<string, MemoryEntry>();
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly checkpoints = new Map<string, TaskCheckpoint[]>();
  private readonly prompts: PromptVersion[] = [];

  async putMemory(entry: MemoryEntry): Promise<void> {
    this.memories.set(entry.id, { ...entry });
  }

  async listMemory(scope?: MemoryScope, limit = 100): Promise<MemoryEntry[]> {
    const items = [...this.memories.values()].filter((m) => !scope || m.scope === scope);
    return items
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit);
  }

  async deleteMemory(id: string): Promise<boolean> {
    return this.memories.delete(id);
  }

  async saveTask(task: TaskRecord): Promise<void> {
    this.tasks.set(task.id, structuredClone(task));
  }

  async getTask(taskId: string): Promise<TaskRecord | null> {
    const found = this.tasks.get(taskId);
    return found ? structuredClone(found) : null;
  }

  async listTasks(status?: TaskStatus): Promise<TaskRecord[]> {
    return [...this.tasks.values()]
      .filter((t) => !status || t.status === status)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((t) => structuredClone(t));
  }

  async saveCheckpoint(cp: TaskCheckpoint): Promise<void> {
    const list = this.checkpoints.get(cp.taskId) ?? [];
    list.push({ ...cp });
    this.checkpoints.set(cp.taskId, list);
  }

  async listCheckpoints(taskId: string): Promise<TaskCheckpoint[]> {
    return (this.checkpoints.get(taskId) ?? []).map((c) => ({ ...c })).reverse();
  }

  async savePromptVersion(pv: PromptVersion): Promise<void> {
    this.prompts.push({ ...pv });
  }

  async listPromptVersions(): Promise<PromptVersion[]> {
    return [...this.prompts].sort((a, b) => b.version - a.version);
  }
}

export class SessionMemoryRuntime {
  private readonly adapter: MemoryStoreAdapter;

  constructor(adapter: MemoryStoreAdapter) {
    this.adapter = adapter;
  }

  async remember(
    scope: MemoryScope,
    key: string,
    value: string,
    metadata: Record<string, unknown> = {},
  ): Promise<MemoryEntry> {
    const ts = nowIso();
    const entry: MemoryEntry = {
      id: createId("mem"),
      scope,
      key,
      value,
      metadata,
      createdAt: ts,
      updatedAt: ts,
    };
    await this.adapter.putMemory(entry);
    return entry;
  }

  listMemory(scope?: MemoryScope, limit = 100): Promise<MemoryEntry[]> {
    return this.adapter.listMemory(scope, limit);
  }

  deleteMemory(id: string): Promise<boolean> {
    return this.adapter.deleteMemory(id);
  }

  async saveTask(task: TaskRecord): Promise<void> {
    task.updatedAt = nowIso();
    await this.adapter.saveTask(task);
  }

  getTask(taskId: string): Promise<TaskRecord | null> {
    return this.adapter.getTask(taskId);
  }

  listTasks(status?: TaskStatus): Promise<TaskRecord[]> {
    return this.adapter.listTasks(status);
  }

  async createCheckpoint(task: TaskRecord, summary: string): Promise<TaskCheckpoint> {
    const completed = task.subtasks
      .filter((s) => s.status === "completed")
      .map((s) => s.id);
    const pending = task.subtasks
      .filter((s) => s.status !== "completed" && s.status !== "cancelled")
      .map((s) => s.id);
    const cp: TaskCheckpoint = {
      id: createId("cp"),
      taskId: task.id,
      status: task.status,
      completedSubtaskIds: completed,
      pendingSubtaskIds: pending,
      summary,
      createdAt: nowIso(),
    };
    task.lastCheckpointId = cp.id;
    await this.adapter.saveCheckpoint(cp);
    await this.adapter.saveTask(task);
    await this.remember("recovery", `checkpoint:${task.id}`, summary, {
      checkpointId: cp.id,
      status: task.status,
      pendingCount: pending.length,
    });
    return cp;
  }

  listCheckpoints(taskId: string): Promise<TaskCheckpoint[]> {
    return this.adapter.listCheckpoints(taskId);
  }

  async getRecoverableTasks(): Promise<TaskRecord[]> {
    const all = await this.adapter.listTasks();
    return all.filter((t) =>
      ["running", "paused", "verifying", "failed", "partially_completed"].includes(t.status),
    );
  }

  async getActiveSystemPrompt(): Promise<PromptVersion> {
    const versions = await this.adapter.listPromptVersions();
    if (versions.length > 0) return versions[0]!;
    const initial: PromptVersion = {
      version: 1,
      content: DEFAULT_SYSTEM_PROMPT,
      author: "system",
      note: "Default Kaiser autonomous identity",
      createdAt: nowIso(),
    };
    await this.adapter.savePromptVersion(initial);
    return initial;
  }

  async listPromptVersions(): Promise<PromptVersion[]> {
    await this.getActiveSystemPrompt();
    return this.adapter.listPromptVersions();
  }

  async updateSystemPrompt(content: string, author: string, note: string): Promise<PromptVersion> {
    const trimmed = content.trim();
    if (!trimmed) throw new Error("System prompt cannot be empty");
    const versions = await this.adapter.listPromptVersions();
    const nextVersion = versions.length > 0 ? Math.max(...versions.map((v) => v.version)) + 1 : 1;
    const record: PromptVersion = {
      version: nextVersion,
      content: trimmed,
      author,
      note: note.trim() || `Revision v${nextVersion}`,
      createdAt: nowIso(),
    };
    await this.adapter.savePromptVersion(record);
    return record;
  }

  async restorePromptVersion(version: number, author: string): Promise<PromptVersion> {
    const versions = await this.adapter.listPromptVersions();
    const target = versions.find((v) => v.version === version);
    if (!target) throw new Error(`Prompt version v${version} not found`);
    return this.updateSystemPrompt(target.content, author, `Restored from v${version}`);
  }
}

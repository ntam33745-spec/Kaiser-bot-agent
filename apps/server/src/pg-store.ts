/**
 * PostgreSQL + In-Memory hybrid persistence store for KAISER on Render.
 * Uses strictly parameterized queries ($1, $2, ...).
 * When DATABASE_URL is configured, connects lazily via `pg` and runs idempotent schema setup.
 * When DATABASE_URL is omitted (local dev/tests), gracefully falls back to in-memory storage.
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { StoredApiKeyRecord } from "../../../packages/key-manager/src/index.ts";
import {
  InMemoryStoreAdapter,
  type MemoryEntry,
  type MemoryStoreAdapter,
  type PromptVersion,
  type TaskCheckpoint,
} from "../../../packages/session-memory/src/index.ts";
import {
  createId,
  nowIso,
  redactSecrets,
  type MemoryScope,
  type ModelAlias,
  type ModelConfig,
  type TaskRecord,
  type TaskStatus,
} from "../../../packages/shared/src/index.ts";

export interface StoredSetting {
  key: string;
  value: string;
  encrypted: boolean;
  iv: string | null;
  updatedAt: string;
}

export interface KaiserStore extends MemoryStoreAdapter {
  readonly mode: "postgresql" | "in-memory-ephemeral";
  init(): Promise<void>;
  getSetting(key: string): Promise<StoredSetting | null>;
  setSetting(key: string, value: string, encrypted?: boolean, iv?: string | null): Promise<void>;
  deleteSetting(key: string): Promise<void>;
  loadApiKeys(): Promise<StoredApiKeyRecord[]>;
  syncApiKeys(records: StoredApiKeyRecord[]): Promise<void>;
  loadModels(): Promise<ModelConfig[]>;
  saveModel(model: ModelConfig): Promise<void>;
  writeAudit(actor: string, action: string, target: string, outcome: string, detail: string): Promise<void>;
  close(): Promise<void>;
}

interface PgPoolLike {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
  end(): Promise<void>;
}

export class InMemoryKaiserStore extends InMemoryStoreAdapter implements KaiserStore {
  readonly mode = "in-memory-ephemeral" as const;
  private readonly settings = new Map<string, StoredSetting>();
  private apiKeys: StoredApiKeyRecord[] = [];
  private readonly models = new Map<ModelAlias, ModelConfig>();

  async init(): Promise<void> {}

  async getSetting(key: string): Promise<StoredSetting | null> {
    const found = this.settings.get(key);
    return found ? { ...found } : null;
  }

  async setSetting(key: string, value: string, encrypted = false, iv: string | null = null): Promise<void> {
    this.settings.set(key, { key, value, encrypted, iv, updatedAt: nowIso() });
  }

  async deleteSetting(key: string): Promise<void> {
    this.settings.delete(key);
  }

  async loadApiKeys(): Promise<StoredApiKeyRecord[]> {
    return this.apiKeys.map((r) => ({ ...r }));
  }

  async syncApiKeys(records: StoredApiKeyRecord[]): Promise<void> {
    this.apiKeys = records.map((r) => ({ ...r }));
  }

  async loadModels(): Promise<ModelConfig[]> {
    return [...this.models.values()].map((m) => ({ ...m }));
  }

  async saveModel(model: ModelConfig): Promise<void> {
    this.models.set(model.alias, { ...model });
  }

  async writeAudit(): Promise<void> {}

  async close(): Promise<void> {}
}

export class PostgresKaiserStore implements KaiserStore {
  readonly mode = "postgresql" as const;
  private readonly connectionString: string;
  private readonly schemaPath: string;
  private pool: PgPoolLike | null = null;

  constructor(connectionString: string, schemaPath?: string) {
    this.connectionString = connectionString;
    this.schemaPath = schemaPath ?? resolve(process.cwd(), "database", "schema.postgres.sql");
  }

  async init(): Promise<void> {
    const pgModule = (await import("pg")) as {
      default?: { Pool: new (cfg: Record<string, unknown>) => PgPoolLike };
      Pool?: new (cfg: Record<string, unknown>) => PgPoolLike;
    };
    const PoolCtor = pgModule.Pool ?? pgModule.default?.Pool;
    if (!PoolCtor) {
      throw new Error("Could not load PostgreSQL Pool constructor from 'pg'");
    }
    const isLocal = /localhost|127\.0\.0\.1/i.test(this.connectionString);
    this.pool = new PoolCtor({
      connectionString: this.connectionString,
      ssl: isLocal ? undefined : { rejectUnauthorized: false },
      max: 8,
    });
    const sql = await readFile(this.schemaPath, "utf-8");
    await this.pool.query(sql);
  }

  private db(): PgPoolLike {
    if (!this.pool) throw new Error("PostgreSQL store not initialized");
    return this.pool;
  }

  async getSetting(key: string): Promise<StoredSetting | null> {
    const res = await this.db().query(
      `SELECT setting_key, setting_value, encrypted, iv, updated_at FROM app_settings WHERE setting_key = $1`,
      [key],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      key: String(r.setting_key),
      value: String(r.setting_value),
      encrypted: Boolean(r.encrypted),
      iv: r.iv ? String(r.iv) : null,
      updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
    };
  }

  async setSetting(key: string, value: string, encrypted = false, iv: string | null = null): Promise<void> {
    await this.db().query(
      `INSERT INTO app_settings (setting_key, setting_value, encrypted, iv, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (setting_key) DO UPDATE SET
         setting_value = EXCLUDED.setting_value,
         encrypted = EXCLUDED.encrypted,
         iv = EXCLUDED.iv,
         updated_at = NOW()`,
      [key, value, encrypted, iv],
    );
  }

  async deleteSetting(key: string): Promise<void> {
    await this.db().query(`DELETE FROM app_settings WHERE setting_key = $1`, [key]);
  }

  async putMemory(entry: MemoryEntry): Promise<void> {
    await this.db().query(
      `INSERT INTO memory_entries (id, scope, mem_key, mem_value, metadata, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)
       ON CONFLICT (id) DO UPDATE SET
         scope = EXCLUDED.scope,
         mem_key = EXCLUDED.mem_key,
         mem_value = EXCLUDED.mem_value,
         metadata = EXCLUDED.metadata,
         updated_at = EXCLUDED.updated_at`,
      [
        entry.id,
        entry.scope,
        entry.key,
        redactSecrets(entry.value),
        JSON.stringify(entry.metadata),
        entry.createdAt,
        entry.updatedAt,
      ],
    );
  }

  async listMemory(scope?: MemoryScope, limit = 100): Promise<MemoryEntry[]> {
    const safeLimit = Math.min(200, Math.max(1, limit));
    const res = scope
      ? await this.db().query(
          `SELECT * FROM memory_entries WHERE scope = $1 ORDER BY updated_at DESC LIMIT $2`,
          [scope, safeLimit],
        )
      : await this.db().query(
          `SELECT * FROM memory_entries ORDER BY updated_at DESC LIMIT $1`,
          [safeLimit],
        );
    return res.rows.map((r) => ({
      id: String(r.id),
      scope: String(r.scope) as MemoryScope,
      key: String(r.mem_key),
      value: String(r.mem_value),
      metadata: (typeof r.metadata === "object" && r.metadata !== null ? r.metadata : {}) as Record<string, unknown>,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
    }));
  }

  async deleteMemory(id: string): Promise<boolean> {
    const res = await this.db().query(`DELETE FROM memory_entries WHERE id = $1`, [id]);
    return (res.rowCount ?? 0) > 0;
  }

  async saveTask(task: TaskRecord): Promise<void> {
    await this.db().query(
      `INSERT INTO tasks (id, source, requester_id, title, prompt, status, model_alias, payload_json, last_checkpoint_id, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11)
       ON CONFLICT (id) DO UPDATE SET
         title = EXCLUDED.title,
         prompt = EXCLUDED.prompt,
         status = EXCLUDED.status,
         model_alias = EXCLUDED.model_alias,
         payload_json = EXCLUDED.payload_json,
         last_checkpoint_id = EXCLUDED.last_checkpoint_id,
         updated_at = EXCLUDED.updated_at`,
      [
        task.id,
        task.source,
        task.requesterId,
        task.title,
        redactSecrets(task.prompt),
        task.status,
        task.modelAlias,
        redactSecrets(JSON.stringify(task)),
        task.lastCheckpointId ?? null,
        task.createdAt,
        task.updatedAt,
      ],
    );
  }

  async getTask(taskId: string): Promise<TaskRecord | null> {
    const res = await this.db().query(`SELECT payload_json FROM tasks WHERE id = $1`, [taskId]);
    const payload = res.rows[0]?.payload_json;
    if (!payload) return null;
    return (typeof payload === "string" ? JSON.parse(payload) : payload) as TaskRecord;
  }

  async listTasks(status?: TaskStatus): Promise<TaskRecord[]> {
    const res = status
      ? await this.db().query(
          `SELECT payload_json FROM tasks WHERE status = $1 ORDER BY updated_at DESC LIMIT 100`,
          [status],
        )
      : await this.db().query(`SELECT payload_json FROM tasks ORDER BY updated_at DESC LIMIT 100`);
    return res.rows.map((r) =>
      (typeof r.payload_json === "string" ? JSON.parse(r.payload_json) : r.payload_json) as TaskRecord,
    );
  }

  async saveCheckpoint(cp: TaskCheckpoint): Promise<void> {
    await this.db().query(
      `INSERT INTO task_checkpoints (id, task_id, status, completed_subtask_ids, pending_subtask_ids, summary, created_at)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7)
       ON CONFLICT (id) DO UPDATE SET
         status = EXCLUDED.status,
         completed_subtask_ids = EXCLUDED.completed_subtask_ids,
         pending_subtask_ids = EXCLUDED.pending_subtask_ids,
         summary = EXCLUDED.summary`,
      [
        cp.id,
        cp.taskId,
        cp.status,
        JSON.stringify(cp.completedSubtaskIds),
        JSON.stringify(cp.pendingSubtaskIds),
        redactSecrets(cp.summary),
        cp.createdAt,
      ],
    );
  }

  async listCheckpoints(taskId: string): Promise<TaskCheckpoint[]> {
    const res = await this.db().query(
      `SELECT * FROM task_checkpoints WHERE task_id = $1 ORDER BY created_at ASC`,
      [taskId],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      taskId: String(r.task_id),
      status: String(r.status) as TaskStatus,
      completedSubtaskIds: Array.isArray(r.completed_subtask_ids)
        ? (r.completed_subtask_ids as string[])
        : JSON.parse(String(r.completed_subtask_ids || "[]")),
      pendingSubtaskIds: Array.isArray(r.pending_subtask_ids)
        ? (r.pending_subtask_ids as string[])
        : JSON.parse(String(r.pending_subtask_ids || "[]")),
      summary: String(r.summary),
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    }));
  }

  async savePromptVersion(pv: PromptVersion): Promise<void> {
    await this.db().query(
      `INSERT INTO system_prompt_versions (version, content, author, note, created_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (version) DO UPDATE SET
         content = EXCLUDED.content,
         author = EXCLUDED.author,
         note = EXCLUDED.note`,
      [pv.version, pv.content, pv.author, pv.note, pv.createdAt],
    );
  }

  async listPromptVersions(): Promise<PromptVersion[]> {
    const res = await this.db().query(`SELECT * FROM system_prompt_versions ORDER BY version ASC`);
    return res.rows.map((r) => ({
      version: Number(r.version),
      content: String(r.content),
      author: String(r.author),
      note: String(r.note),
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    }));
  }

  async loadApiKeys(): Promise<StoredApiKeyRecord[]> {
    const res = await this.db().query(`SELECT * FROM api_keys ORDER BY created_at ASC`);
    return res.rows.map((r) => ({
      id: String(r.id),
      label: String(r.label),
      projectId: String(r.project_id),
      encryptedKey: String(r.encrypted_key),
      iv: String(r.iv),
      maskedKey: String(r.masked_key),
      enabled: Boolean(r.enabled),
      health: String(r.health) as StoredApiKeyRecord["health"],
      successCount: Number(r.success_count ?? 0),
      failureCount: Number(r.failure_count ?? 0),
      consecutiveFailures: Number(r.consecutive_failures ?? 0),
      quotaExhaustedCount: Number(r.quota_exhausted_count ?? 0),
      lastSuccessAt: r.last_success_at ? new Date(String(r.last_success_at)).toISOString() : null,
      lastErrorAt: r.last_error_at ? new Date(String(r.last_error_at)).toISOString() : null,
      lastErrorKind: r.last_error_kind ? (String(r.last_error_kind) as StoredApiKeyRecord["lastErrorKind"]) : null,
      lastErrorMessage: r.last_error_message ? String(r.last_error_message) : null,
      cooldownUntil: r.cooldown_until ? new Date(String(r.cooldown_until)).toISOString() : null,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
    }));
  }

  async syncApiKeys(records: StoredApiKeyRecord[]): Promise<void> {
    const keepIds = new Set(records.map((r) => r.id));
    const existing = await this.db().query(`SELECT id FROM api_keys`);
    for (const row of existing.rows) {
      const id = String(row.id);
      if (!keepIds.has(id)) {
        await this.db().query(`DELETE FROM api_keys WHERE id = $1`, [id]);
      }
    }
    for (const rec of records) {
      await this.db().query(
        `INSERT INTO api_keys (
           id, label, project_id, encrypted_key, iv, masked_key, enabled, health,
           success_count, failure_count, consecutive_failures, quota_exhausted_count,
           last_success_at, last_error_at, last_error_kind, last_error_message,
           cooldown_until, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8,
           $9, $10, $11, $12,
           $13, $14, $15, $16,
           $17, $18, $19
         )
         ON CONFLICT (id) DO UPDATE SET
           label = EXCLUDED.label,
           project_id = EXCLUDED.project_id,
           encrypted_key = EXCLUDED.encrypted_key,
           iv = EXCLUDED.iv,
           masked_key = EXCLUDED.masked_key,
           enabled = EXCLUDED.enabled,
           health = EXCLUDED.health,
           success_count = EXCLUDED.success_count,
           failure_count = EXCLUDED.failure_count,
           consecutive_failures = EXCLUDED.consecutive_failures,
           quota_exhausted_count = EXCLUDED.quota_exhausted_count,
           last_success_at = EXCLUDED.last_success_at,
           last_error_at = EXCLUDED.last_error_at,
           last_error_kind = EXCLUDED.last_error_kind,
           last_error_message = EXCLUDED.last_error_message,
           cooldown_until = EXCLUDED.cooldown_until,
           updated_at = EXCLUDED.updated_at`,
        [
          rec.id,
          rec.label,
          rec.projectId,
          rec.encryptedKey,
          rec.iv,
          rec.maskedKey,
          rec.enabled,
          rec.health,
          rec.successCount,
          rec.failureCount,
          rec.consecutiveFailures,
          rec.quotaExhaustedCount,
          rec.lastSuccessAt,
          rec.lastErrorAt,
          rec.lastErrorKind,
          rec.lastErrorMessage ? redactSecrets(rec.lastErrorMessage) : null,
          rec.cooldownUntil,
          rec.createdAt,
          rec.updatedAt,
        ],
      );
    }
  }

  async loadModels(): Promise<ModelConfig[]> {
    const res = await this.db().query(`SELECT * FROM model_configs ORDER BY alias ASC`);
    return res.rows.map((r) => ({
      alias: String(r.alias) as ModelAlias,
      displayName: String(r.display_name),
      modelId: String(r.model_id),
      enabled: Boolean(r.enabled),
      isDefault: Boolean(r.is_default),
      fallbackAlias: r.fallback_alias ? (String(r.fallback_alias) as ModelAlias) : null,
      timeoutMs: Number(r.timeout_ms ?? 30_000),
      maxOutputTokens: Number(r.max_output_tokens ?? 4096),
      temperature: Number(r.temperature ?? 0.3),
      updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
    }));
  }

  async saveModel(model: ModelConfig): Promise<void> {
    await this.db().query(
      `INSERT INTO model_configs (alias, display_name, model_id, enabled, is_default, fallback_alias, timeout_ms, max_output_tokens, temperature, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (alias) DO UPDATE SET
         display_name = EXCLUDED.display_name,
         model_id = EXCLUDED.model_id,
         enabled = EXCLUDED.enabled,
         is_default = EXCLUDED.is_default,
         fallback_alias = EXCLUDED.fallback_alias,
         timeout_ms = EXCLUDED.timeout_ms,
         max_output_tokens = EXCLUDED.max_output_tokens,
         temperature = EXCLUDED.temperature,
         updated_at = EXCLUDED.updated_at`,
      [
        model.alias,
        model.displayName,
        model.modelId,
        model.enabled,
        model.isDefault,
        model.fallbackAlias,
        model.timeoutMs,
        model.maxOutputTokens,
        model.temperature,
        model.updatedAt,
      ],
    );
  }

  async writeAudit(actor: string, action: string, target: string, outcome: string, detail: string): Promise<void> {
    await this.db().query(
      `INSERT INTO audit_logs (id, actor, action, target, outcome, detail, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [createId("aud"), actor, action, target, outcome, redactSecrets(detail), nowIso()],
    );
  }

  async close(): Promise<void> {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
    }
  }
}

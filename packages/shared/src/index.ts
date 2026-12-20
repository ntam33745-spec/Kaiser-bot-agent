/**
 * @kaiser/shared
 * Shared domain types, error taxonomy, secret redaction, workspace path confinement,
 * structured logger, and a Cordis-inspired plugin kernel (inspired by deepseek-harness)
 * supporting services, typed events, swap points, and reversible effect disposers.
 */

export type TaskStatus =
  | "pending"
  | "planning"
  | "running"
  | "paused"
  | "verifying"
  | "completed"
  | "partially_completed"
  | "failed"
  | "unverified"
  | "cancelled";

export type PriorityLevel = "low" | "medium" | "high" | "critical";

export type ModelAlias = "helium" | "neon" | "carbon" | "argon";

export type PermissionLevel = "read" | "write" | "network" | "dispatch" | "admin";

export type AgentRole =
  | "kaiser"
  | "architect"
  | "developer"
  | "debugger"
  | "research"
  | "tester"
  | "reviewer";

export type MemoryScope =
  | "short_term"
  | "long_term"
  | "execution"
  | "project"
  | "recovery";

export type ProviderErrorKind =
  | "rate_limit"
  | "quota_exhausted"
  | "service_unavailable"
  | "auth_invalid"
  | "permission_denied"
  | "network"
  | "timeout"
  | "invalid_model"
  | "malformed_response"
  | "unknown";

export const DEFAULT_SYSTEM_PROMPT = `You are Kaiser, an autonomous engineering AI Agent.

Your purpose is to understand, plan, execute, verify and complete complex technical tasks.

You are not a simple chatbot.

You operate through a modular Agent Harness with access to approved tools, skills, sub-agents, memory and execution runtimes.

You must inspect existing work before replacing it.

You must preserve existing project architecture unless a justified change is required.

You must never claim an operation succeeded without verification.

You must save task progress and recover unfinished work.

You must distinguish between verified results, assumptions and incomplete work.

Your primary objective is to complete the user's authorized tasks accurately, efficiently and transparently.`;

export interface ModelConfig {
  alias: ModelAlias;
  displayName: string;
  modelId: string;
  enabled: boolean;
  isDefault: boolean;
  fallbackAlias: ModelAlias | null;
  timeoutMs: number;
  maxOutputTokens: number;
  temperature: number;
  updatedAt: string;
}

export interface SubTask {
  id: string;
  parentTaskId: string;
  title: string;
  description: string;
  priority: PriorityLevel;
  dependencies: string[];
  assignedAgent: AgentRole;
  status: TaskStatus;
  expectedResult: string;
  verificationCriteria: string[];
  attempts: number;
  maxAttempts: number;
  summary?: string;
  error?: string;
  evidence?: VerificationEvidence[];
  checkpointAt?: string;
}

export interface VerificationEvidence {
  check: string;
  passed: boolean;
  detail: string;
  verifiedAt: string;
}

export interface TaskRecord {
  id: string;
  source: "telegram" | "dashboard" | "api" | "recovery";
  requesterId: string;
  title: string;
  prompt: string;
  status: TaskStatus;
  modelAlias: ModelAlias;
  subtasks: SubTask[];
  executionSummaries: string[];
  createdAt: string;
  updatedAt: string;
  lastCheckpointId?: string;
}

export interface Disposer {
  (): void | Promise<void>;
}

export interface HarnessPlugin {
  id: string;
  version: string;
  swapPoint?: string;
  dependencies?: string[];
  setup(ctx: HarnessContext): void | Disposer | Promise<void | Disposer>;
}

export interface HarnessEventMap {
  "task:created": { taskId: string; title: string };
  "task:status": { taskId: string; status: TaskStatus; detail?: string };
  "task:checkpoint": { taskId: string; checkpointId: string };
  "model:request": { alias: ModelAlias; modelId: string; keyId: string };
  "model:error": { alias: ModelAlias; kind: ProviderErrorKind; keyId: string };
  "tool:invoked": { toolName: string; agent: AgentRole; ok: boolean };
  "plugin:mounted": { id: string; swapPoint?: string };
  "plugin:unmounted": { id: string };
}

type Listener<T> = (payload: T) => void | Promise<void>;

/**
 * Cordis-inspired plugin kernel: zero privileged core subsystems.
 * Every service, swap point, and event listener is registered as a reversible effect.
 */
export class HarnessContext {
  private readonly services = new Map<string, unknown>();
  private readonly listeners = new Map<string, Set<Listener<unknown>>>();
  private readonly plugins = new Map<string, { plugin: HarnessPlugin; disposers: Disposer[] }>();
  private readonly swapPoints = new Map<string, string>();

  provide<T>(name: string, service: T): Disposer {
    this.services.set(name, service);
    return () => {
      if (this.services.get(name) === service) {
        this.services.delete(name);
      }
    };
  }

  inject<T>(name: string): T {
    if (!this.services.has(name)) {
      throw new Error(`Harness service not registered: ${name}`);
    }
    return this.services.get(name) as T;
  }

  tryInject<T>(name: string): T | undefined {
    return this.services.get(name) as T | undefined;
  }

  on<K extends keyof HarnessEventMap>(
    event: K,
    listener: Listener<HarnessEventMap[K]>,
  ): Disposer {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const fn = listener as Listener<unknown>;
    set.add(fn);
    return () => {
      set?.delete(fn);
    };
  }

  async emit<K extends keyof HarnessEventMap>(
    event: K,
    payload: HarnessEventMap[K],
  ): Promise<void> {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      await fn(payload);
    }
  }

  async mount(plugin: HarnessPlugin): Promise<Disposer> {
    if (this.plugins.has(plugin.id)) {
      await this.unmount(plugin.id);
    }
    if (plugin.dependencies) {
      for (const dep of plugin.dependencies) {
        if (!this.plugins.has(dep) && !this.services.has(dep)) {
          throw new Error(`Plugin "${plugin.id}" requires missing dependency "${dep}"`);
        }
      }
    }
    if (plugin.swapPoint) {
      const previousId = this.swapPoints.get(plugin.swapPoint);
      if (previousId) {
        await this.unmount(previousId);
      }
      this.swapPoints.set(plugin.swapPoint, plugin.id);
    }

    const disposers: Disposer[] = [];
    const result = await plugin.setup(this);
    if (typeof result === "function") {
      disposers.push(result);
    }
    this.plugins.set(plugin.id, { plugin, disposers });
    await this.emit("plugin:mounted", { id: plugin.id, swapPoint: plugin.swapPoint });
    return async () => {
      await this.unmount(plugin.id);
    };
  }

  async unmount(id: string): Promise<void> {
    const entry = this.plugins.get(id);
    if (!entry) return;
    for (const dispose of entry.disposers.reverse()) {
      await dispose();
    }
    this.plugins.delete(id);
    if (entry.plugin.swapPoint && this.swapPoints.get(entry.plugin.swapPoint) === id) {
      this.swapPoints.delete(entry.plugin.swapPoint);
    }
    await this.emit("plugin:unmounted", { id });
  }

  listPlugins(): Array<{ id: string; version: string; swapPoint?: string }> {
    return [...this.plugins.values()].map(({ plugin }) => ({
      id: plugin.id,
      version: plugin.version,
      swapPoint: plugin.swapPoint,
    }));
  }
}

const SECRET_PATTERNS: RegExp[] = [
  /AIza[0-9A-Za-z_-]{16,}/g,
  /ghp_[0-9A-Za-z]{20,}/g,
  /github_pat_[0-9A-Za-z_]{20,}/g,
  /bot\d{6,}:[0-9A-Za-z_-]{20,}/g,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
  /(x-goog-api-key["']?\s*[:=]\s*["']?)[^"',\s}]+/gi,
];

export function redactSecrets(input: string): string {
  let out = input;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match, prefix?: string) => {
      if (prefix && typeof prefix === "string" && match.startsWith(prefix)) {
        return `${prefix}[REDACTED]`;
      }
      return "[REDACTED]";
    });
  }
  return out;
}

export function maskApiKey(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= 8) return "****";
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

/**
 * Confinement helper that rejects path traversal, null bytes, and absolute paths
 * outside the allowed workspace prefix.
 */
export function resolveSafeWorkspacePath(baseDir: string, relativePath: string): string {
  if (!relativePath || relativePath.includes("\0")) {
    throw new Error("Invalid file path");
  }
  if (relativePath.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(relativePath)) {
    throw new Error("Absolute paths are not permitted");
  }
  const normalizedBase = baseDir.replace(/\\/g, "/").replace(/\/+$/, "") || "/workspace";
  const parts = `${normalizedBase}/${relativePath.replace(/\\/g, "/")}`.split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(part);
    }
  }
  const resolved = `/${stack.join("/")}`;
  if (!resolved.startsWith(`${normalizedBase}/`)) {
    throw new Error(`Path escapes workspace boundary: ${relativePath}`);
  }
  return resolved;
}

export function validateHttpsExternalUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:") {
    throw new Error("Only https:// URLs are allowed for external integrations");
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "169.254.169.254" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^169\.254\./.test(host)
  ) {
    throw new Error(`Blocked private or loopback host: ${host}`);
  }
  return parsed;
}

export function createId(prefix: string): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${prefix}_${Date.now().toString(36)}_${hex}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export interface LogEntry {
  level: "debug" | "info" | "warn" | "error";
  scope: string;
  message: string;
  meta?: Record<string, unknown>;
  timestamp: string;
}

export class StructuredLogger {
  private readonly buffer: LogEntry[] = [];
  private readonly maxEntries: number;

  constructor(maxEntries = 250) {
    this.maxEntries = maxEntries;
  }

  log(
    level: LogEntry["level"],
    scope: string,
    message: string,
    meta?: Record<string, unknown>,
  ): void {
    const safeMeta = meta
      ? (JSON.parse(redactSecrets(JSON.stringify(meta))) as Record<string, unknown>)
      : undefined;
    const entry: LogEntry = {
      level,
      scope,
      message: redactSecrets(message),
      meta: safeMeta,
      timestamp: nowIso(),
    };
    this.buffer.push(entry);
    if (this.buffer.length > this.maxEntries) {
      this.buffer.shift();
    }
  }

  info(scope: string, message: string, meta?: Record<string, unknown>): void {
    this.log("info", scope, message, meta);
  }

  warn(scope: string, message: string, meta?: Record<string, unknown>): void {
    this.log("warn", scope, message, meta);
  }

  error(scope: string, message: string, meta?: Record<string, unknown>): void {
    this.log("error", scope, message, meta);
  }

  recent(limit = 50): LogEntry[] {
    return this.buffer.slice(-limit).reverse();
  }
}

export function assertNonEmptyString(value: unknown, field: string, maxLen = 4096): string {
  if (typeof value !== "string") {
    throw new Error(`Expected string for "${field}"`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`"${field}" must not be empty`);
  }
  if (trimmed.length > maxLen) {
    throw new Error(`"${field}" exceeds maximum length of ${maxLen}`);
  }
  return trimmed;
}

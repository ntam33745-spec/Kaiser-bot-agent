/**
 * @kaiser/key-manager
 * Supports up to 100 configured Gemini API keys with:
 * - AES-256-GCM encrypted server-side storage envelope
 * - Masked key representation (never exposes plaintext outside execute path)
 * - Configurable Round Robin or Health-Aware rotation
 * - Project-level quota tracking (acknowledges shared quota per GCP project)
 * - Accurate error classification (rotates only on eligible quota/auth/transient faults)
 * - Exponential backoff, cooldown, concurrency slot tracking & request deduplication
 */

import {
  createId,
  maskApiKey,
  nowIso,
  type ProviderErrorKind,
} from "../../shared/src/index.ts";

export const MAX_API_KEYS = 100;

export type RotationStrategy = "round_robin" | "health_aware";

export type KeyHealthStatus = "healthy" | "degraded" | "cooldown" | "invalid" | "disabled";

export interface StoredApiKeyRecord {
  id: string;
  label: string;
  projectId: string;
  encryptedKey: string;
  iv: string;
  maskedKey: string;
  enabled: boolean;
  health: KeyHealthStatus;
  successCount: number;
  failureCount: number;
  consecutiveFailures: number;
  quotaExhaustedCount: number;
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
  lastErrorKind: ProviderErrorKind | null;
  lastErrorMessage: string | null;
  cooldownUntil: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PublicApiKeyView {
  id: string;
  label: string;
  projectId: string;
  maskedKey: string;
  enabled: boolean;
  health: KeyHealthStatus;
  successCount: number;
  failureCount: number;
  quotaExhaustedCount: number;
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
  lastErrorKind: ProviderErrorKind | null;
  lastErrorMessage: string | null;
  cooldownUntil: string | null;
  inCooldown: boolean;
  updatedAt: string;
}

export interface ClassifiedProviderError {
  kind: ProviderErrorKind;
  status: number | null;
  shouldRotateKey: boolean;
  shouldSwitchModel: boolean;
  cooldownMs: number;
  disableKey: boolean;
  message: string;
}

export class ProviderClassificationError extends Error {
  classified: ClassifiedProviderError;
  constructor(classified: ClassifiedProviderError) {
    super(classified.message);
    this.classified = classified;
  }
}

export function classifyGeminiError(
  status: number | null,
  bodyText: string,
  failureStreak = 1,
  baseCooldownMs = 60_000,
  maxCooldownMs = 900_000,
): ClassifiedProviderError {
  const lower = bodyText.toLowerCase();
  const backoff = Math.min(maxCooldownMs, baseCooldownMs * Math.pow(2, Math.max(0, failureStreak - 1)));

  if (status === 429 || lower.includes("resource_exhausted") || lower.includes("quota")) {
    return {
      kind: lower.includes("quota") || lower.includes("resource_exhausted") ? "quota_exhausted" : "rate_limit",
      status,
      shouldRotateKey: true,
      // Gemini quotas are per model, so try another model instead of idling the whole key for long
      shouldSwitchModel: true,
      cooldownMs: Math.min(backoff, 60_000),
      disableKey: false,
      message: "Đã hết hạn mức hoặc bị giới hạn tốc độ (HTTP 429 / RESOURCE_EXHAUSTED)",
    };
  }
  if (
    status === 503 ||
    lower.includes("unavailable") ||
    lower.includes("overloaded") ||
    lower.includes("high demand")
  ) {
    // 503 is a model/service outage, NOT an API key fault: switch Gemini model immediately.
    return {
      kind: "service_unavailable",
      status: status ?? 503,
      shouldRotateKey: false,
      shouldSwitchModel: true,
      cooldownMs: 0,
      disableKey: false,
      message: "Model Gemini tạm thời quá tải (HTTP 503) — đang chuyển sang model khác",
    };
  }
  if (status === 401) {
    return {
      kind: "auth_invalid",
      status,
      shouldRotateKey: true,
      shouldSwitchModel: false,
      cooldownMs: maxCooldownMs,
      disableKey: true,
      message: "API key bị từ chối (HTTP 401 — key không hợp lệ)",
    };
  }
  if (status === 403) {
    // 403 is often model-specific (e.g. paid-tier-only model), so only disable the key
    // when Google says the key itself is bad/suspended/leaked.
    const keyItselfBad =
      lower.includes("api key not valid") ||
      lower.includes("api_key_invalid") ||
      lower.includes("suspended") ||
      lower.includes("leaked");
    return {
      kind: "permission_denied",
      status,
      shouldRotateKey: true,
      shouldSwitchModel: true,
      cooldownMs: keyItselfBad ? maxCooldownMs : Math.min(backoff, 60_000),
      disableKey: keyItselfBad,
      message: "API key không đủ quyền hoặc model yêu cầu gói trả phí (HTTP 403)",
    };
  }
  if (status === 404 || lower.includes("model not found") || lower.includes("invalid model")) {
    // Do NOT rotate keys for an invalid model identifier — allow model fallback
    return {
      kind: "invalid_model",
      status,
      shouldRotateKey: false,
      shouldSwitchModel: true,
      cooldownMs: 0,
      disableKey: false,
      message: "Tên model không hợp lệ hoặc không được Gemini hỗ trợ (HTTP 404)",
    };
  }
  if (lower.includes("timeout") || lower.includes("abort")) {
    return {
      kind: "timeout",
      status,
      shouldRotateKey: true,
      shouldSwitchModel: true,
      cooldownMs: Math.min(backoff, 30_000),
      disableKey: false,
      message: "Gemini phản hồi quá lâu (hết thời gian chờ)",
    };
  }
  if (status === null || (status >= 500 && status <= 599)) {
    return {
      kind: "network",
      status,
      shouldRotateKey: true,
      shouldSwitchModel: true,
      cooldownMs: Math.min(backoff, 30_000),
      disableKey: false,
      message: status ? `Lỗi máy chủ Gemini (HTTP ${status})` : "Không kết nối được tới Gemini",
    };
  }
  if (lower.includes("malformed") || lower.includes("json")) {
    return {
      kind: "malformed_response",
      status,
      shouldRotateKey: false,
      shouldSwitchModel: false,
      cooldownMs: 0,
      disableKey: false,
      message: "Gemini trả về dữ liệu sai định dạng",
    };
  }
  return {
    kind: "unknown",
    status,
    shouldRotateKey: false,
    shouldSwitchModel: false,
    cooldownMs: 0,
    disableKey: false,
    message: `Lỗi Gemini chưa xác định (HTTP ${status ?? "không rõ"})`,
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function importAesKey(masterSecret: string): Promise<CryptoKey> {
  const encoder = new TextEncoder();
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(masterSecret));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function encryptSecret(
  plaintext: string,
  masterSecret: string,
): Promise<{ ciphertext: string; iv: string }> {
  if (!masterSecret || masterSecret.length < 16) {
    throw new Error("KAISER_MASTER_ENCRYPTION_KEY phải có ít nhất 16 ký tự");
  }
  const key = await importAesKey(masterSecret);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const encoded = new TextEncoder().encode(plaintext);
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoded);
  return {
    ciphertext: bytesToBase64(new Uint8Array(encrypted)),
    iv: bytesToBase64(iv),
  };
}

export async function decryptSecret(
  ciphertext: string,
  ivB64: string,
  masterSecret: string,
): Promise<string> {
  const key = await importAesKey(masterSecret);
  const iv = base64ToBytes(ivB64);
  const data = base64ToBytes(ciphertext);
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: iv as BufferSource },
    key,
    data as BufferSource,
  );
  return new TextDecoder().decode(decrypted);
}

export class ApiKeyRotationEngine {
  private readonly records: StoredApiKeyRecord[] = [];
  private readonly inFlightByKey = new Map<string, number>();
  private readonly dedupeMap = new Map<string, Promise<unknown>>();
  private readonly projectCooldownUntil = new Map<string, number>();
  private roundRobinCursor = 0;
  private strategy: RotationStrategy;
  private readonly baseCooldownMs: number;
  private readonly maxCooldownMs: number;

  constructor(options?: {
    strategy?: RotationStrategy;
    baseCooldownMs?: number;
    maxCooldownMs?: number;
    initialRecords?: StoredApiKeyRecord[];
  }) {
    this.strategy = options?.strategy ?? "health_aware";
    this.baseCooldownMs = options?.baseCooldownMs ?? 60_000;
    this.maxCooldownMs = options?.maxCooldownMs ?? 900_000;
    if (options?.initialRecords) {
      this.records.push(...options.initialRecords.slice(0, MAX_API_KEYS));
    }
  }

  getStrategy(): RotationStrategy {
    return this.strategy;
  }

  setStrategy(strategy: RotationStrategy): void {
    this.strategy = strategy;
  }

  count(): number {
    return this.records.length;
  }

  exportRecords(): StoredApiKeyRecord[] {
    return this.records.map((r) => ({ ...r }));
  }

  listPublicViews(nowMs = Date.now()): PublicApiKeyView[] {
    return this.records.map((r) => {
      const cdMs = r.cooldownUntil ? Date.parse(r.cooldownUntil) : 0;
      const projectCd = this.projectCooldownUntil.get(r.projectId) ?? 0;
      const effectiveCd = Math.max(cdMs, projectCd);
      return {
        id: r.id,
        label: r.label,
        projectId: r.projectId,
        maskedKey: r.maskedKey,
        enabled: r.enabled,
        health: effectiveCd > nowMs && r.enabled && r.health !== "invalid" ? "cooldown" : r.health,
        successCount: r.successCount,
        failureCount: r.failureCount,
        quotaExhaustedCount: r.quotaExhaustedCount,
        lastSuccessAt: r.lastSuccessAt,
        lastErrorAt: r.lastErrorAt,
        lastErrorKind: r.lastErrorKind,
        lastErrorMessage: r.lastErrorMessage,
        cooldownUntil: effectiveCd > nowMs ? new Date(effectiveCd).toISOString() : null,
        inCooldown: effectiveCd > nowMs,
        updatedAt: r.updatedAt,
      };
    });
  }

  async addKey(
    input: { rawKey: string; label: string; projectId: string },
    masterSecret: string,
  ): Promise<PublicApiKeyView> {
    if (this.records.length >= MAX_API_KEYS) {
      throw new Error(`Đã đạt giới hạn tối đa ${MAX_API_KEYS} API key`);
    }
    const cleanKey = input.rawKey.trim();
    if (cleanKey.length < 12) {
      throw new Error("API key quá ngắn, có vẻ không hợp lệ");
    }
    const { ciphertext, iv } = await encryptSecret(cleanKey, masterSecret);
    const ts = nowIso();
    const record: StoredApiKeyRecord = {
      id: createId("key"),
      label: input.label.trim() || `Key ${this.records.length + 1}`,
      projectId: input.projectId.trim() || "default-project",
      encryptedKey: ciphertext,
      iv,
      maskedKey: maskApiKey(cleanKey),
      enabled: true,
      health: "healthy",
      successCount: 0,
      failureCount: 0,
      consecutiveFailures: 0,
      quotaExhaustedCount: 0,
      lastSuccessAt: null,
      lastErrorAt: null,
      lastErrorKind: null,
      lastErrorMessage: null,
      cooldownUntil: null,
      createdAt: ts,
      updatedAt: ts,
    };
    this.records.push(record);
    return this.listPublicViews().find((v) => v.id === record.id)!;
  }

  removeKey(id: string): boolean {
    const idx = this.records.findIndex((r) => r.id === id);
    if (idx === -1) return false;
    this.records.splice(idx, 1);
    this.inFlightByKey.delete(id);
    return true;
  }

  updateKey(
    id: string,
    patch: { enabled?: boolean; label?: string; projectId?: string; resetHealth?: boolean },
  ): PublicApiKeyView {
    const rec = this.records.find((r) => r.id === id);
    if (!rec) throw new Error(`Không tìm thấy API key: ${id}`);
    if (typeof patch.enabled === "boolean") {
      rec.enabled = patch.enabled;
      rec.health = patch.enabled ? (rec.health === "disabled" ? "healthy" : rec.health) : "disabled";
    }
    if (typeof patch.label === "string" && patch.label.trim()) {
      rec.label = patch.label.trim();
    }
    if (typeof patch.projectId === "string" && patch.projectId.trim()) {
      rec.projectId = patch.projectId.trim();
    }
    if (patch.resetHealth) {
      rec.health = rec.enabled ? "healthy" : "disabled";
      rec.cooldownUntil = null;
      rec.consecutiveFailures = 0;
      this.projectCooldownUntil.delete(rec.projectId);
    }
    rec.updatedAt = nowIso();
    return this.listPublicViews().find((v) => v.id === rec.id)!;
  }

  selectNextEligible(excludedIds: Set<string>, nowMs = Date.now()): StoredApiKeyRecord | null {
    const eligible = this.records.filter((r) => {
      if (!r.enabled || r.health === "invalid" || excludedIds.has(r.id)) return false;
      const keyCd = r.cooldownUntil ? Date.parse(r.cooldownUntil) : 0;
      const projCd = this.projectCooldownUntil.get(r.projectId) ?? 0;
      return Math.max(keyCd, projCd) <= nowMs;
    });
    if (eligible.length === 0) return null;

    if (this.strategy === "round_robin") {
      const selected = eligible[this.roundRobinCursor % eligible.length]!;
      this.roundRobinCursor = (this.roundRobinCursor + 1) % eligible.length;
      return selected;
    }

    // Health-aware: prefer healthy over degraded, fewest in-flight requests, fewest consecutive failures
    const sorted = [...eligible].sort((a, b) => {
      const healthRank = (h: KeyHealthStatus) => (h === "healthy" ? 0 : 1);
      const hr = healthRank(a.health) - healthRank(b.health);
      if (hr !== 0) return hr;
      const infDiff = (this.inFlightByKey.get(a.id) ?? 0) - (this.inFlightByKey.get(b.id) ?? 0);
      if (infDiff !== 0) return infDiff;
      return a.consecutiveFailures - b.consecutiveFailures;
    });
    return sorted[0]!;
  }

  /** Last resort: the usable (not invalid/disabled) key whose cooldown ends soonest. */
  selectLeastCooling(excludedIds: Set<string>): StoredApiKeyRecord | null {
    const candidates = this.records.filter(
      (r) => r.enabled && r.health !== "invalid" && !excludedIds.has(r.id),
    );
    if (candidates.length === 0) return null;
    const endsAt = (r: StoredApiKeyRecord) =>
      Math.max(r.cooldownUntil ? Date.parse(r.cooldownUntil) : 0, this.projectCooldownUntil.get(r.projectId) ?? 0);
    return [...candidates].sort((a, b) => endsAt(a) - endsAt(b))[0]!;
  }

  /** Clears cooldowns and re-enables keys that were auto-disabled after provider errors. */
  resetHealth(): number {
    let changed = 0;
    this.projectCooldownUntil.clear();
    for (const r of this.records) {
      const wasAutoDisabled = !r.enabled && r.health === "invalid";
      if (wasAutoDisabled || r.cooldownUntil || r.health === "cooldown" || r.consecutiveFailures > 0) {
        if (wasAutoDisabled) r.enabled = true;
        r.cooldownUntil = null;
        r.consecutiveFailures = 0;
        r.health = "healthy";
        r.updatedAt = nowIso();
        changed += 1;
      }
    }
    return changed;
  }

  markSuccess(id: string): void {
    const rec = this.records.find((r) => r.id === id);
    if (!rec) return;
    rec.successCount += 1;
    rec.consecutiveFailures = 0;
    rec.health = rec.enabled ? "healthy" : "disabled";
    rec.cooldownUntil = null;
    rec.lastSuccessAt = nowIso();
    rec.updatedAt = rec.lastSuccessAt;
  }

  markFailure(id: string, classified: ClassifiedProviderError, nowMs = Date.now()): void {
    const rec = this.records.find((r) => r.id === id);
    if (!rec) return;
    rec.failureCount += 1;
    rec.consecutiveFailures += 1;
    rec.lastErrorAt = nowIso();
    rec.lastErrorKind = classified.kind;
    rec.lastErrorMessage = classified.message;
    rec.updatedAt = rec.lastErrorAt;

    if (classified.kind === "quota_exhausted" || classified.kind === "rate_limit") {
      rec.quotaExhaustedCount += 1;
      const until = nowMs + classified.cooldownMs;
      rec.cooldownUntil = new Date(until).toISOString();
      rec.health = "cooldown";
      // Keys in the same GCP project may share quota
      if (classified.kind === "quota_exhausted") {
        this.projectCooldownUntil.set(rec.projectId, until);
      }
      return;
    }

    if (classified.disableKey) {
      rec.enabled = false;
      rec.health = "invalid";
      return;
    }

    // Model-level 503/invalid_model faults must not degrade healthy API keys
    if (classified.kind === "service_unavailable" || classified.kind === "invalid_model") {
      return;
    }

    if (classified.cooldownMs > 0) {
      rec.cooldownUntil = new Date(nowMs + classified.cooldownMs).toISOString();
      rec.health = "degraded";
    }
  }

  /**
   * Executes a provider operation with request deduplication, concurrency tracking,
   * health-aware rotation, and bounded retry budget.
   */
  async executeWithRotation<T>(
    options: {
      masterSecret: string;
      maxRetries?: number;
      dedupeKey?: string;
    },
    fn: (apiKey: string, keyId: string) => Promise<T>,
  ): Promise<{ value: T; keyId: string; attempts: number }> {
    if (options.dedupeKey && this.dedupeMap.has(options.dedupeKey)) {
      return (await this.dedupeMap.get(options.dedupeKey)) as {
        value: T;
        keyId: string;
        attempts: number;
      };
    }

    const run = async (): Promise<{ value: T; keyId: string; attempts: number }> => {
      const budget = Math.max(1, options.maxRetries ?? 3);
      const tried = new Set<string>();
      let lastError: ClassifiedProviderError | null = null;

      for (let attempt = 1; attempt <= budget; attempt += 1) {
        // If every key is cooling down (often caused by a failure on a different model),
        // still try the key whose cooldown ends soonest instead of failing immediately.
        const record = this.selectNextEligible(tried) ?? this.selectLeastCooling(tried);
        if (!record) {
          throw new Error(
            lastError
              ? `Không còn API key khả dụng. Lỗi gần nhất: ${lastError.message}`
              : "Chưa có API key nào, hoặc tất cả key đang bị tạm khóa (cooldown). Hãy thêm key trong Dashboard hoặc gửi /keys reset.",
          );
        }
        tried.add(record.id);
        this.inFlightByKey.set(record.id, (this.inFlightByKey.get(record.id) ?? 0) + 1);
        try {
          const rawKey = await decryptSecret(record.encryptedKey, record.iv, options.masterSecret);
          const value = await fn(rawKey, record.id);
          this.markSuccess(record.id);
          return { value, keyId: record.id, attempts: attempt };
        } catch (err) {
          const status =
            err && typeof err === "object" && "status" in err && typeof err.status === "number"
              ? err.status
              : null;
          const text = err instanceof Error ? err.message : String(err);
          const classified = classifyGeminiError(
            status,
            text,
            record.consecutiveFailures + 1,
            this.baseCooldownMs,
            this.maxCooldownMs,
          );
          // Keep Google's real error text so the operator can see WHY it failed
          classified.message = `${classified.message} | ${text.replace(/\s+/g, " ").slice(0, 300)}`;
          lastError = classified;
          this.markFailure(record.id, classified);
          if (!classified.shouldRotateKey) {
            throw new ProviderClassificationError(classified);
          }
        } finally {
          const next = Math.max(0, (this.inFlightByKey.get(record.id) ?? 1) - 1);
          if (next === 0) this.inFlightByKey.delete(record.id);
          else this.inFlightByKey.set(record.id, next);
        }
      }

      throw new Error(
        `Đã thử hết ${budget} lần. Lỗi gần nhất: ${lastError?.message ?? "không rõ"}`,
      );
    };

    const promise = run();
    if (options.dedupeKey) {
      const dedupeKey = options.dedupeKey;
      const cleanup = () => {
        this.dedupeMap.delete(dedupeKey);
      };
      this.dedupeMap.set(dedupeKey, promise);
      promise.then(cleanup, cleanup);
    }
    return promise;
  }
}

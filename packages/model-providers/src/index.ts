/**
 * @kaiser/model-providers
 * Official Google Gemini REST API provider with three independently configurable aliases:
 * - Gemini Helium (primary)
 * - Gemini Neon / Carbon / Argon (Gemini 4 reasoning models)
 * - Gemini Carbon (lightweight / fallback)
 *
 * Includes availability checks, fallback chains, timeouts, token usage accounting,
 * context window trimming, and integration with ApiKeyRotationEngine.
 */

import {
  nowIso,
  type ModelAlias,
  type ModelConfig,
  type StructuredLogger,
} from "../../shared/src/index.ts";
import {
  ApiKeyRotationEngine,
  ProviderClassificationError,
} from "../../key-manager/src/index.ts";

export interface GenerationMessage {
  role: "user" | "model";
  text: string;
}

/** One part of a Gemini Content (text, native functionCall or functionResponse). */
export interface ContentPart {
  text?: string;
  thought?: boolean;
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
  [extra: string]: unknown;
}

export interface ContentMessage {
  role: "user" | "model";
  parts: ContentPart[];
}

export interface FunctionCallRequest {
  name: string;
  args: Record<string, unknown>;
}

export interface FunctionDeclarationInput {
  name: string;
  description: string;
  parameters?: unknown;
}

export interface ContentRequest {
  alias?: ModelAlias;
  systemPrompt: string;
  contents: ContentMessage[];
  tools?: FunctionDeclarationInput[];
  toolMode?: "AUTO" | "ANY" | "NONE";
  temperature?: number;
  maxOutputTokens?: number;
  maxContextChars?: number;
  dedupeKey?: string;
  /** Cancels the in-flight request (propagated from the user / task timeout). */
  signal?: AbortSignal;
}

export interface GenerationRequest {
  alias?: ModelAlias;
  systemPrompt: string;
  messages: GenerationMessage[];
  temperature?: number;
  maxOutputTokens?: number;
  maxContextChars?: number;
  dedupeKey?: string;
}

export interface TokenUsage {
  promptTokens: number;
  candidateTokens: number;
  totalTokens: number;
}

export interface ModelFailoverEvent {
  fromAlias: ModelAlias;
  fromModelId: string;
  toAlias: ModelAlias;
  toModelId: string;
  reason: string;
  at: string;
}

export interface ModelHealthView {
  alias: ModelAlias;
  modelId: string;
  enabled: boolean;
  inCooldown: boolean;
  cooldownUntil: string | null;
  lastError: string | null;
}

export interface GenerationResult {
  alias: ModelAlias;
  modelId: string;
  keyId: string;
  text: string;
  usage: TokenUsage;
  latencyMs: number;
  usedFallback: boolean;
  switchedFrom: ModelAlias | null;
  failoverReason: string | null;
  failoverEvents: ModelFailoverEvent[];
  systemPromptApplied: boolean;
  /** Native Gemini function calls requested by the model (empty for plain answers). */
  functionCalls: FunctionCallRequest[];
  /** Raw model parts, to be echoed back unchanged in the next request (keeps thought signatures). */
  modelParts: ContentPart[];
}

export class ProviderHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function createDefaultModels(env?: {
  GEMINI_HELIUM_MODEL_ID?: string;
  GEMINI_NEON_MODEL_ID?: string;
  GEMINI_CARBON_MODEL_ID?: string;
  GEMINI_ARGON_MODEL_ID?: string;
}): ModelConfig[] {
  const ts = nowIso();
  return [
    {
      alias: "helium",
      displayName: "Gemini Helium",
      modelId: env?.GEMINI_HELIUM_MODEL_ID?.trim() || "gemini-helium",
      enabled: true,
      isDefault: true,
      fallbackAlias: "argon",
      timeoutMs: 60_000,
      maxOutputTokens: 8192,
      temperature: 0.3,
      updatedAt: ts,
    },
    {
      alias: "neon",
      displayName: "Gemini Neon",
      modelId: env?.GEMINI_NEON_MODEL_ID?.trim() || "gemini-4-neon",
      enabled: true,
      isDefault: false,
      fallbackAlias: "helium",
      timeoutMs: 90_000,
      maxOutputTokens: 8192,
      temperature: 0.3,
      updatedAt: ts,
    },
    {
      alias: "carbon",
      displayName: "Gemini Carbon",
      modelId: env?.GEMINI_CARBON_MODEL_ID?.trim() || "gemini-4-carbon",
      enabled: true,
      isDefault: false,
      fallbackAlias: "neon",
      timeoutMs: 90_000,
      maxOutputTokens: 8192,
      temperature: 0.2,
      updatedAt: ts,
    },
    {
      alias: "argon",
      displayName: "Gemini Argon",
      modelId: env?.GEMINI_ARGON_MODEL_ID?.trim() || "gemini-4-argon",
      enabled: true,
      isDefault: false,
      fallbackAlias: "helium",
      timeoutMs: 90_000,
      maxOutputTokens: 8192,
      temperature: 0.3,
      updatedAt: ts,
    },
  ];
}

export function trimContextMessages(
  messages: GenerationMessage[],
  maxChars = 40_000,
): GenerationMessage[] {
  let total = 0;
  const kept: GenerationMessage[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (total + m.text.length > maxChars && kept.length > 0) break;
    kept.unshift(m);
    total += m.text.length;
  }
  return kept;
}

export function trimContents(contents: ContentMessage[], maxChars = 40_000): ContentMessage[] {
  let total = 0;
  let start = contents.length;
  for (let i = contents.length - 1; i >= 0; i -= 1) {
    const size = JSON.stringify(contents[i]).length;
    if (total + size > maxChars && start < contents.length) break;
    total += size;
    start = i;
  }
  let kept = contents.slice(start);
  // A request must open with a user text turn, never with an orphaned function response / model turn.
  while (kept.length > 1 && !(kept[0]!.role === "user" && kept[0]!.parts.some((p) => typeof p.text === "string"))) {
    kept = kept.slice(1);
  }
  return kept;
}

export class GeminiModelProvider {
  private readonly models = new Map<ModelAlias, ModelConfig>();
  private readonly keyManager: ApiKeyRotationEngine;
  private readonly masterSecret: string;
  private readonly logger?: StructuredLogger;
  private readonly fetchImpl: typeof fetch;
  private readonly modelCooldownUntil: Map<ModelAlias, number>;
  private readonly modelLastError: Map<ModelAlias, string>;
  private readonly modelCooldownMs: number;
  private readonly autoFailoverOn503: boolean;
  private lastFailoverEvent: ModelFailoverEvent | null = null;
  private readonly totalUsage: TokenUsage = {
    promptTokens: 0,
    candidateTokens: 0,
    totalTokens: 0,
  };

  constructor(options: {
    models: ModelConfig[];
    keyManager: ApiKeyRotationEngine;
    masterSecret: string;
    logger?: StructuredLogger;
    fetchImpl?: typeof fetch;
    modelCooldownMs?: number;
    autoFailoverOn503?: boolean;
    cooldownUntilMap?: Map<ModelAlias, number>;
    lastErrorMap?: Map<ModelAlias, string>;
  }) {
    for (const m of options.models) {
      this.models.set(m.alias, { ...m });
    }
    this.keyManager = options.keyManager;
    this.masterSecret = options.masterSecret;
    this.logger = options.logger;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.modelCooldownMs = options.modelCooldownMs ?? 60_000;
    this.autoFailoverOn503 = options.autoFailoverOn503 ?? true;
    this.modelCooldownUntil = options.cooldownUntilMap ?? new Map<ModelAlias, number>();
    this.modelLastError = options.lastErrorMap ?? new Map<ModelAlias, string>();
  }

  listModels(): ModelConfig[] {
    return [...this.models.values()].map((m) => ({ ...m }));
  }

  getModelHealth(nowMs = Date.now()): ModelHealthView[] {
    return [...this.models.values()].map((m) => {
      const cd = this.modelCooldownUntil.get(m.alias) ?? 0;
      const inCooldown = cd > nowMs;
      return {
        alias: m.alias,
        modelId: m.modelId,
        enabled: m.enabled,
        inCooldown,
        cooldownUntil: inCooldown ? new Date(cd).toISOString() : null,
        lastError: this.modelLastError.get(m.alias) ?? null,
      };
    });
  }

  getLastFailoverEvent(): ModelFailoverEvent | null {
    return this.lastFailoverEvent ? { ...this.lastFailoverEvent } : null;
  }

  getUsage(): TokenUsage {
    return { ...this.totalUsage };
  }

  getDefaultModel(): ModelConfig {
    const found = [...this.models.values()].find((m) => m.isDefault && m.enabled);
    if (found) return { ...found };
    const firstEnabled = [...this.models.values()].find((m) => m.enabled);
    if (firstEnabled) return { ...firstEnabled };
    throw new Error("No enabled Gemini model aliases configured");
  }

  updateModel(
    alias: ModelAlias,
    patch: Partial<
      Pick<
        ModelConfig,
        | "displayName"
        | "modelId"
        | "enabled"
        | "isDefault"
        | "fallbackAlias"
        | "timeoutMs"
        | "maxOutputTokens"
        | "temperature"
      >
    >,
  ): ModelConfig {
    const existing = this.models.get(alias);
    if (!existing) throw new Error(`Unknown model alias: ${alias}`);
    if (patch.isDefault) {
      for (const m of this.models.values()) {
        m.isDefault = false;
      }
    }
    const updated: ModelConfig = {
      ...existing,
      ...patch,
      alias,
      updatedAt: nowIso(),
    };
    this.models.set(alias, updated);
    return { ...updated };
  }

  private resolveFallbackChain(startAlias?: ModelAlias, nowMs = Date.now()): ModelConfig[] {
    const legacy = (startAlias as string | undefined) === "angon" ? "neon" : startAlias; // old tasks saved with alias "angon"
    const primary = legacy ? this.models.get(legacy) : this.getDefaultModel();
    if (!primary) throw new Error(`Unknown model alias: ${startAlias}`);
    const ordered: ModelConfig[] = [];
    const visited = new Set<ModelAlias>();
    let current: ModelConfig | undefined = primary;

    // 1. Explicit configured fallback chain first
    while (current && !visited.has(current.alias)) {
      visited.add(current.alias);
      if (current.enabled) ordered.push(current);
      current = current.fallbackAlias ? this.models.get(current.fallbackAlias) : undefined;
    }

    // 2. When autoFailoverOn503 is active, ensure every remaining enabled model is a failover candidate
    if (this.autoFailoverOn503) {
      for (const m of this.models.values()) {
        if (m.enabled && !visited.has(m.alias)) {
          visited.add(m.alias);
          ordered.push(m);
        }
      }
    }

    if (ordered.length === 0) {
      throw new Error(`Model alias "${primary.alias}" and its fallbacks are disabled`);
    }

    // Prefer aliases that are NOT currently in HTTP 503 cooldown
    const healthy = ordered.filter((m) => (this.modelCooldownUntil.get(m.alias) ?? 0) <= nowMs);
    const cooling = ordered.filter((m) => (this.modelCooldownUntil.get(m.alias) ?? 0) > nowMs);
    return [...healthy, ...cooling];
  }

  async checkModelAvailability(alias: ModelAlias): Promise<{
    alias: ModelAlias;
    modelId: string;
    available: boolean;
    detail: string;
  }> {
    const cfg = this.models.get(alias);
    if (!cfg) {
      return { alias, modelId: "", available: false, detail: "Unknown alias" };
    }
    if (!cfg.enabled) {
      return { alias, modelId: cfg.modelId, available: false, detail: "Disabled by config" };
    }
    if (this.keyManager.count() === 0) {
      return { alias, modelId: cfg.modelId, available: false, detail: "No API keys configured" };
    }
    try {
      await this.keyManager.executeWithRotation(
        { masterSecret: this.masterSecret, maxRetries: 1 },
        async (apiKey) => {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.modelId)}`;
          const res = await this.fetchImpl(url, {
            method: "GET",
            headers: { "x-goog-api-key": apiKey },
            signal: AbortSignal.timeout(Math.min(10_000, cfg.timeoutMs)),
          });
          if (!res.ok) {
            throw new ProviderHttpError(res.status, await res.text());
          }
          return true;
        },
      );
      return { alias, modelId: cfg.modelId, available: true, detail: "Verified reachable" };
    } catch (err) {
      return {
        alias,
        modelId: cfg.modelId,
        available: false,
        detail: err instanceof Error ? err.message : "Availability check failed",
      };
    }
  }

  async generate(req: GenerationRequest): Promise<GenerationResult> {
    const result = await this.generateContent({
      ...req,
      contents: req.messages.map((m) => ({ role: m.role, parts: [{ text: m.text }] })),
    });
    if (!result.text) throw new Error("Malformed response: empty candidate text");
    return result;
  }

  /** Full-featured generation: native Function Calling, cancellation, model failover and key rotation. */
  async generateContent(req: ContentRequest): Promise<GenerationResult> {
    const requestedAlias = req.alias ?? this.getDefaultModel().alias;
    const chain = this.resolveFallbackChain(requestedAlias);
    const trimmedContents = trimContents(req.contents, req.maxContextChars ?? 40_000);
    const trimmedSystemPrompt = req.systemPrompt.trim();
    const failoverEvents: ModelFailoverEvent[] = [];
    let lastErr: unknown;
    let lastFailoverReason: string | null = null;
    let previousFailed: ModelConfig | null = null;

    for (let i = 0; i < chain.length; i += 1) {
      const cfg = chain[i]!;
      if (req.signal?.aborted) throw new Error("Generation cancelled");
      const startMs = Date.now();
      const scopedDedupeKey = req.dedupeKey ? `${req.dedupeKey}:${cfg.alias}` : undefined;
      try {
        const result = await this.keyManager.executeWithRotation(
          {
            masterSecret: this.masterSecret,
            maxRetries: 3,
            dedupeKey: scopedDedupeKey,
          },
          async (apiKey) => {
            const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.modelId)}:generateContent`;
            const body: Record<string, unknown> = {
              contents: trimmedContents,
              generationConfig: {
                temperature: req.temperature ?? cfg.temperature,
                maxOutputTokens: req.maxOutputTokens ?? cfg.maxOutputTokens,
              },
            };
            if (req.tools && req.tools.length > 0) {
              body.tools = [{ functionDeclarations: req.tools }];
              body.toolConfig = { functionCallingConfig: { mode: req.toolMode ?? "AUTO" } };
            }
            if (trimmedSystemPrompt) {
              body.systemInstruction = { parts: [{ text: trimmedSystemPrompt }] };
            }
            const response = await this.fetchImpl(endpoint, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "x-goog-api-key": apiKey,
              },
              body: JSON.stringify(body),
              signal: req.signal
                ? AbortSignal.any([AbortSignal.timeout(cfg.timeoutMs), req.signal])
                : AbortSignal.timeout(cfg.timeoutMs),
            });
            if (!response.ok) {
              const errText = await response.text();
              throw new ProviderHttpError(response.status, errText);
            }
            const json = (await response.json()) as {
              candidates?: Array<{ content?: { parts?: ContentPart[] } }>;
              usageMetadata?: {
                promptTokenCount?: number;
                candidatesTokenCount?: number;
                totalTokenCount?: number;
              };
            };
            const parts = json.candidates?.[0]?.content?.parts ?? [];
            const text = parts.map((p) => (typeof p.text === "string" && !p.thought ? p.text : "")).join("");
            const functionCalls: FunctionCallRequest[] = parts
              .filter((p) => p.functionCall && typeof p.functionCall.name === "string")
              .map((p) => ({ name: p.functionCall!.name, args: p.functionCall!.args ?? {} }));
            if (!text && functionCalls.length === 0) {
              throw new Error("Malformed response: empty candidate text");
            }
            return {
              text,
              functionCalls,
              modelParts: parts,
              usage: {
                promptTokens: json.usageMetadata?.promptTokenCount ?? 0,
                candidateTokens: json.usageMetadata?.candidatesTokenCount ?? 0,
                totalTokens: json.usageMetadata?.totalTokenCount ?? 0,
              },
            };
          },
        );

        // Clear any previous 503 cooldown on success
        this.modelCooldownUntil.delete(cfg.alias);
        this.modelLastError.delete(cfg.alias);

        if (previousFailed) {
          const event: ModelFailoverEvent = {
            fromAlias: previousFailed.alias,
            fromModelId: previousFailed.modelId,
            toAlias: cfg.alias,
            toModelId: cfg.modelId,
            reason: lastFailoverReason ?? "Automatic model failover",
            at: nowIso(),
          };
          failoverEvents.push(event);
          this.lastFailoverEvent = event;
          this.logger?.warn("model-provider", "Switched Gemini model automatically", {
            from: `${event.fromAlias}:${event.fromModelId}`,
            to: `${event.toAlias}:${event.toModelId}`,
            reason: event.reason,
          });
        }

        this.totalUsage.promptTokens += result.value.usage.promptTokens;
        this.totalUsage.candidateTokens += result.value.usage.candidateTokens;
        this.totalUsage.totalTokens += result.value.usage.totalTokens;
        this.logger?.info("model-provider", "Gemini generation completed", {
          alias: cfg.alias,
          modelId: cfg.modelId,
          keyId: result.keyId,
          usedFallback: cfg.alias !== requestedAlias,
          tokens: result.value.usage.totalTokens,
        });

        return {
          alias: cfg.alias,
          modelId: cfg.modelId,
          keyId: result.keyId,
          text: result.value.text,
          functionCalls: result.value.functionCalls,
          modelParts: result.value.modelParts,
          usage: result.value.usage,
          latencyMs: Date.now() - startMs,
          usedFallback: cfg.alias !== requestedAlias,
          switchedFrom: previousFailed ? previousFailed.alias : null,
          failoverReason: lastFailoverReason,
          failoverEvents,
          systemPromptApplied: Boolean(trimmedSystemPrompt),
        };
      } catch (err) {
        if (req.signal?.aborted) throw new Error("Generation cancelled");
        lastErr = err;
        const classified = err instanceof ProviderClassificationError ? err.classified : null;
        const msg = err instanceof Error ? err.message : String(err);
        this.modelLastError.set(cfg.alias, msg);

        if (
          classified?.kind === "service_unavailable" ||
          classified?.status === 503 ||
          msg.includes("503") ||
          msg.toLowerCase().includes("unavailable")
        ) {
          this.modelCooldownUntil.set(cfg.alias, Date.now() + this.modelCooldownMs);
          lastFailoverReason = "HTTP 503 Service Unavailable";
          previousFailed = cfg;
        } else if (classified?.shouldSwitchModel || i < chain.length - 1) {
          lastFailoverReason = msg;
          previousFailed = cfg;
        }

        this.logger?.warn("model-provider", "Model alias failed; switching to next Gemini fallback", {
          alias: cfg.alias,
          modelId: cfg.modelId,
          reason: lastFailoverReason ?? msg,
        });
      }
    }

    throw lastErr instanceof Error ? lastErr : new Error("All Gemini model aliases failed");
  }
  /**
   * Token streaming over SSE (`streamGenerateContent?alt=sse`). Yields text deltas as they arrive.
   * Uses the same key rotation and model failover chain for establishing the connection.
   */
  async *streamText(req: GenerationRequest & { signal?: AbortSignal }): AsyncGenerator<{ delta: string }, { alias: ModelAlias; modelId: string; usage: TokenUsage }> {
    const chain = this.resolveFallbackChain(req.alias ?? this.getDefaultModel().alias);
    const contents = trimContents(req.messages.map((m) => ({ role: m.role, parts: [{ text: m.text }] })), req.maxContextChars ?? 40_000);
    let lastErr: unknown;
    let yielded = false;
    for (const cfg of chain) {
      if (req.signal?.aborted) throw new Error("Generation cancelled");
      try {
        const conn = await this.keyManager.executeWithRotation(
          { masterSecret: this.masterSecret, maxRetries: 3 },
          async (apiKey) => {
            const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.modelId)}:streamGenerateContent?alt=sse`;
            const body: Record<string, unknown> = {
              contents,
              generationConfig: { temperature: req.temperature ?? cfg.temperature, maxOutputTokens: req.maxOutputTokens ?? cfg.maxOutputTokens },
            };
            if (req.systemPrompt.trim()) body.systemInstruction = { parts: [{ text: req.systemPrompt.trim() }] };
            const response = await this.fetchImpl(endpoint, {
              method: "POST",
              headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
              body: JSON.stringify(body),
              signal: req.signal ? AbortSignal.any([AbortSignal.timeout(cfg.timeoutMs), req.signal]) : AbortSignal.timeout(cfg.timeoutMs),
            });
            if (!response.ok || !response.body) throw new ProviderHttpError(response.status, await response.text());
            return response.body;
          },
        );
        const usage: TokenUsage = { promptTokens: 0, candidateTokens: 0, totalTokens: 0 };
        const reader = conn.value.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let nl: number;
          while ((nl = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === "[DONE]") continue;
            const chunk = JSON.parse(payload) as {
              candidates?: Array<{ content?: { parts?: ContentPart[] } }>;
              usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
            };
            const delta = (chunk.candidates?.[0]?.content?.parts ?? []).map((p) => (typeof p.text === "string" && !p.thought ? p.text : "")).join("");
            if (chunk.usageMetadata) {
              usage.promptTokens = chunk.usageMetadata.promptTokenCount ?? usage.promptTokens;
              usage.candidateTokens = chunk.usageMetadata.candidatesTokenCount ?? usage.candidateTokens;
              usage.totalTokens = chunk.usageMetadata.totalTokenCount ?? usage.totalTokens;
            }
            if (delta) {
              yielded = true;
              yield { delta };
            }
          }
        }
        this.totalUsage.promptTokens += usage.promptTokens;
        this.totalUsage.candidateTokens += usage.candidateTokens;
        this.totalUsage.totalTokens += usage.totalTokens;
        return { alias: cfg.alias, modelId: cfg.modelId, usage };
      } catch (err) {
        if (req.signal?.aborted) throw new Error("Generation cancelled");
        if (yielded) throw err; // never restart on another model after partial output was delivered
        lastErr = err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error("All Gemini model aliases failed");
  }
}

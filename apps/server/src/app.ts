import { createGateway, PROVIDERS, ALL_MODELS, type ProviderId } from "./llm-gateway.ts";
/**
 * KAISER Unified Render Server (Node.js 22 HTTP Server + Static Web Studio)
 * - Serves the bot configuration website directly on the same origin
 * - Supports one-time first-run admin password setup (scrypt) when KAISER_ADMIN_TOKEN is unset
 * - Quick Setup API: paste Bot Token + list of Gemini API Keys + System Prompt and activate immediately
 * - Encrypts Bot Token, Webhook Secret, and up to 100 Gemini API keys with AES-256-GCM
 * - Automatic HTTP 503 failover across Gemini model aliases with persistent isolate cooldown
 * - PostgreSQL persistence via DATABASE_URL (falls back to in-memory for local tests)
 */

import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { KaiserAgentCore } from "../../../packages/agent-core/src/index.ts";
import { ExecutionRuntime } from "../../../packages/execution/src/index.ts";
import {
  ApiKeyRotationEngine,
  MAX_API_KEYS,
  decryptSecret,
  encryptSecret,
  type RotationStrategy,
} from "../../../packages/key-manager/src/index.ts";
import { McpRuntime } from "../../../packages/mcp-runtime/src/index.ts";
import { GeminiModelProvider, createDefaultModels } from "../../../packages/model-providers/src/index.ts";
import { SessionMemoryRuntime } from "../../../packages/session-memory/src/index.ts";
import {
  HarnessContext,
  StructuredLogger,
  assertNonEmptyString,
  createId,
  redactSecrets,
  type AgentRole,
  type MemoryScope,
  type ModelAlias,
} from "../../../packages/shared/src/index.ts";
import { SkillsRuntime } from "../../../packages/skills-runtime/src/index.ts";
import { SubAgentRuntime } from "../../../packages/subagents/src/index.ts";
import { ToolRuntime, registerCoreTools } from "../../../packages/tool-runtime/src/index.ts";
import { GitHubActionsRuntimeClient } from "../../../runtimes/github-actions/client.ts";
import { handleTelegramUpdate, type TelegramUpdate } from "../../telegram/src/index.ts";
import { InMemoryKaiserStore, PostgresKaiserStore, type KaiserStore } from "./pg-store.ts";
import {
  SessionStore,
  SlidingWindowRateLimiter,
  buildSecurityHeaders,
  generateOpaqueToken,
  hashPassword,
  isAllowedPublicHttpsUrl,
  timingSafeTokenEquals,
  verifyPassword,
} from "./security.ts";
import {
  getTelegramWebhookInfo,
  parseBulkApiKeys,
  registerTelegramWebhook,
  sendTelegramText,
  verifyTelegramBotToken,
} from "./telegram-api.ts";

const SETTING_ADMIN_HASH = "admin_password_hash";
const SETTING_BOT_TOKEN = "telegram_bot_token";
const SETTING_WEBHOOK_SECRET = "telegram_webhook_secret";
const SETTING_ALLOWED_USERS = "telegram_allowed_users";
const SETTING_BOT_USERNAME = "telegram_bot_username";
const SETTING_WEBHOOK_URL = "telegram_webhook_url";
const SETTING_AUTO_FAILOVER_503 = "model_auto_failover_503";

const MAX_JSON_BODY_BYTES = 1_048_576; // 1 MB

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

export interface KaiserServerOptions {
  env?: NodeJS.ProcessEnv;
  store?: KaiserStore;
  dashboardDir?: string;
  fetchImpl?: typeof fetch;
}

export interface KaiserServerInstance {
  server: Server;
  store: KaiserStore;
  start(port?: number): Promise<number>;
  close(): Promise<void>;
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new Error("Payload quá lớn (tối đa 1 MB)");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf-8").trim();
  if (!raw) return {} as T;
  return JSON.parse(raw) as T;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...headers,
  });
  res.end(payload);
}

export async function createKaiserServer(options: KaiserServerOptions = {}): Promise<KaiserServerInstance> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const dashboardDir = resolve(options.dashboardDir ?? resolve(process.cwd(), "apps", "dashboard"));

  const envMasterKey = (env.KAISER_MASTER_ENCRYPTION_KEY ?? "").trim();
  const ephemeralMasterKey = envMasterKey.length < 16;
  const masterSecret = ephemeralMasterKey ? generateOpaqueToken(32) : envMasterKey;
  const envAdminToken = (env.KAISER_ADMIN_TOKEN ?? "").trim();
  const allowedOrigin = (env.ALLOWED_ORIGIN ?? "").trim();

  const store: KaiserStore =
    options.store ??
    (env.DATABASE_URL ? new PostgresKaiserStore(env.DATABASE_URL) : new InMemoryKaiserStore());
  await store.init();

  const logger = new StructuredLogger(250);
  const sessions = new SessionStore(undefined, 100, masterSecret);
  const rateLimiter = new SlidingWindowRateLimiter(120, 60_000);
  const mcpRuntime = new McpRuntime();
  const skillsRuntime = new SkillsRuntime();
  const subAgentRuntime = new SubAgentRuntime(3);
  const executionRuntime = new ExecutionRuntime();
  const modelCooldownUntilMap = new Map<ModelAlias, number>();
  const modelLastErrorMap = new Map<ModelAlias, string>();

  const memory = new SessionMemoryRuntime(store);
  const storedKeys = await store.loadApiKeys();
  const keyManager = new ApiKeyRotationEngine({
    strategy: "health_aware",
    initialRecords: storedKeys,
  });

  if (keyManager.count() === 0 && env.GEMINI_BOOTSTRAP_API_KEY) {
    await keyManager.addKey(
      {
        rawKey: env.GEMINI_BOOTSTRAP_API_KEY.trim(),
        label: "Bootstrap Env Key",
        projectId: "bootstrap-env",
      },
      masterSecret,
    );
    await store.syncApiKeys(keyManager.exportRecords());
  }

  // Telegram re-sends an update when the webhook does not answer quickly. Remember recent
  // update_ids so a slow model call never creates the same task twice.
  const seenUpdateIds = new Map<number, number>();
  const markUpdateSeen = (id: number | undefined): boolean => {
    if (typeof id !== "number") return false;
    const now = Date.now();
    for (const [k, t] of seenUpdateIds) {
      if (now - t > 10 * 60_000 || seenUpdateIds.size > 500) seenUpdateIds.delete(k);
    }
    if (seenUpdateIds.has(id)) return true;
    seenUpdateIds.set(id, now);
    return false;
  };

  // Earlier provider errors (wrong model IDs, paid-tier-only models) may have left keys in cooldown
  // or auto-disabled. Give every key a clean slate on each start.
  if (typeof keyManager.resetHealth !== "function") {
    // Mixed file versions (e.g. a partial upload): keep the server up and say what is wrong.
    logger.error("server", "key-manager không có resetHealth(): hãy upload đồng bộ toàn bộ thư mục packages/");
  } else if (keyManager.resetHealth() > 0) {
    await store.syncApiKeys(keyManager.exportRecords());
  }

  const savedModels = await store.loadModels();
  // Models saved in the DB override defaults. Reconcile them with the current 4-model lineup:
  // drop the retired "angon" alias, add missing aliases, and replace gemini-2.5-* / 3.x IDs
  // (Google returns HTTP 404 for them on new accounts) with the current default of that alias.
  const defaultsByAlias = new Map(createDefaultModels(env).map((d) => [d.alias, d]));
  const reconciled: typeof savedModels = [];
  for (const m of savedModels) {
    const d = defaultsByAlias.get(m.alias);
    if (!d) continue; // e.g. legacy "angon"
    if (/^gemini-(2|3)\./.test(m.modelId)) {
      m.modelId = d.modelId;
      m.timeoutMs = d.timeoutMs;
      m.maxOutputTokens = d.maxOutputTokens;
      m.fallbackAlias = d.fallbackAlias;
      await store.saveModel(m);
    }
    reconciled.push(m);
  }
  if (savedModels.length > 0) {
    for (const d of defaultsByAlias.values()) {
      if (!reconciled.some((m) => m.alias === d.alias)) {
        d.isDefault = false;
        reconciled.push(d);
        await store.saveModel(d);
      }
    }
    if (!reconciled.some((m) => m.isDefault && m.enabled)) {
      const h = reconciled.find((m) => m.alias === "helium");
      if (h) {
        h.isDefault = true;
        await store.saveModel(h);
      }
    }
  }

  const gateway = createGateway({
    fetchImpl,
    preferred: async () => (await store.getSetting("llm_model"))?.value || ALL_MODELS[0]!,
    keys: async (p) => ((await getDecryptedSetting(`llm_key_${p}`)) || env[PROVIDERS[p].env] || "").split(/[\s,]+/).filter(Boolean),
  });
  // Bộ xoay key cũ cần ít nhất một bản ghi; key thật do gateway quản lý.
  async function ensureGatewayKey(): Promise<void> {
    if (keyManager.count() > 0) return;
    for (const p of Object.keys(PROVIDERS) as ProviderId[]) {
      if (env[PROVIDERS[p].env] || (await store.getSetting(`llm_key_${p}`))?.value) {
        await keyManager.addKey({ rawKey: "gateway-placeholder-key-000000000000", label: "LLM gateway", projectId: "gateway" }, masterSecret);
        return;
      }
    }
  }

  const models = new GeminiModelProvider({
    models: (reconciled.length > 0 ? reconciled : createDefaultModels(env)).map((m) => ({ ...m, timeoutMs: 180_000 })),
    fetchImpl: gateway.fetch,
    keyManager,
    masterSecret,
    logger,
    autoFailoverOn503: true,
    modelCooldownMs: 60_000,
    cooldownUntilMap: modelCooldownUntilMap,
    lastErrorMap: modelLastErrorMap,
  });

  const allowedRepos = (env.GITHUB_ALLOWED_REPOS ?? "")
    .split(",")
    .map((r) => r.trim())
    .filter(Boolean);
  const ghClient = new GitHubActionsRuntimeClient({
    token: env.GITHUB_TOKEN ?? "",
    allowedRepos,
  });

  const harness = new HarnessContext();
  harness.provide("models", models);
  harness.provide("memory", memory);
  harness.provide("skills", skillsRuntime);
  harness.provide("mcp", mcpRuntime);
  harness.provide("subagents", subAgentRuntime);

  const toolRuntime = new ToolRuntime();
  registerCoreTools(toolRuntime, {
    files: {
      read: async (safePath) => {
        throw new Error(`Use github_repo_reader to inspect ${safePath} on Render.`);
      },
      write: async (safePath) => {
        throw new Error(`Use github_repo_writer to update ${safePath} on Render.`);
      },
      search: async () => [],
    },
    dispatch: {
      dispatchPython: async (p) =>
        ghClient.dispatchWorkflow({
          repository: allowedRepos[0] ?? "",
          workflow: "runtime-python.yml",
          inputs: { script_path: p.scriptPath, args_json: JSON.stringify(p.args) },
        }),
      dispatchApkBuild: async (p) =>
        ghClient.dispatchWorkflow({
          repository: p.repository,
          workflow: "runtime-apk-build.yml",
          ref: p.ref,
          inputs: { variant: p.variant },
        }),
      dispatchWorkflow: async (p) => ghClient.dispatchWorkflow(p),
      readGitHubFile: async (p) => ghClient.readFile(p.repository, p.path, p.ref),
      writeGitHubFile: async () => {
        throw new Error("Configure repository write branch policy before enabling remote commits");
      },
    },
    loadSkill: (name) => skillsRuntime.getSkill(name),
    delegateSubAgent: async (role, instruction) => ({
      role,
      profile: subAgentRuntime.getProfile(role),
      instruction,
    }),
  });

  const agent = new KaiserAgentCore({
    harness,
    models,
    memory,
    skills: skillsRuntime,
    mcp: mcpRuntime,
    tools: toolRuntime,
    subagents: subAgentRuntime,
    executor: executionRuntime,
    logger,
    requestApproval: async () => env.KAISER_AUTO_APPROVE !== "false",
    chatPermissions: (env.KAISER_CHAT_PERMISSIONS ?? "read,write,network,dispatch")
      .split(",")
      .map((x) => x.trim().toLowerCase())
      .filter((x): x is "read" | "write" | "network" | "dispatch" | "admin" =>
        ["read", "write", "network", "dispatch", "admin"].includes(x)),
  });
  const activeRuns = new Map<string, AbortController>();

  // Encrypted secret settings helpers
  async function getDecryptedSetting(key: string): Promise<string> {
    const rec = await store.getSetting(key);
    if (!rec) return "";
    if (!rec.encrypted) return rec.value;
    if (!rec.iv) return "";
    try {
      return await decryptSecret(rec.value, rec.iv, masterSecret);
    } catch {
      return "";
    }
  }

  async function setEncryptedSetting(key: string, plaintext: string): Promise<void> {
    const enc = await encryptSecret(plaintext, masterSecret);
    await store.setSetting(key, enc.ciphertext, true, enc.iv);
  }

  async function getEffectiveBotToken(): Promise<string> {
    return (await getDecryptedSetting(SETTING_BOT_TOKEN)) || (env.TELEGRAM_BOT_TOKEN ?? "").trim();
  }

  async function getEffectiveWebhookSecret(): Promise<string> {
    return (await getDecryptedSetting(SETTING_WEBHOOK_SECRET)) || (env.TELEGRAM_WEBHOOK_SECRET ?? "").trim();
  }

  async function getEffectiveAllowedUsers(): Promise<string[]> {
    const dbVal = (await store.getSetting(SETTING_ALLOWED_USERS))?.value ?? "";
    const raw = dbVal || (env.TELEGRAM_ALLOWED_USER_IDS ?? "");
    return raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  await ensureGatewayKey();

  async function isAuthorized(req: IncomingMessage): Promise<boolean> {
    const authHeader = String(req.headers.authorization ?? "");
    if (!authHeader.startsWith("Bearer ")) return false;
    const provided = authHeader.slice("Bearer ".length).trim();
    if (!provided) return false;
    if (envAdminToken && (await timingSafeTokenEquals(provided, envAdminToken))) {
      return true;
    }
    const sess = await sessions.verify(provided);
    return sess !== null;
  }

  const googleClientId = (env.GOOGLE_CLIENT_ID ?? "").trim();
  const googleAllowedEmails = new Set(
    (env.KAISER_ALLOWED_GOOGLE_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean),
  );
  // Google sign-in is only offered when BOTH a client id and an explicit email allowlist exist.
  const googleEnabled = googleClientId.length > 0 && googleAllowedEmails.size > 0;

  async function getAuthStatus() {
    const hasHash = Boolean((await store.getSetting(SETTING_ADMIN_HASH))?.value);
    const mode = envAdminToken ? "env-token" : hasHash ? "password" : "needs-claim";
    return {
      mode,
      adminClaimed: hasHash || Boolean(envAdminToken),
      persistenceMode: store.mode,
      ephemeralMasterKey,
      renderExternalUrl: (env.RENDER_EXTERNAL_URL ?? "").trim(),
      googleEnabled,
      googleClientId: googleEnabled ? googleClientId : "",
    };
  }

  async function serveStatic(urlPath: string, res: ServerResponse, headers: Record<string, string>): Promise<void> {
    const cleanRel = urlPath === "/" ? "index.html" : urlPath === "/admin" ? "admin.html" : urlPath.replace(/^\/+/, "");
    const targetPath = resolve(dashboardDir, cleanRel);
    if (!targetPath.startsWith(dashboardDir + sep)) {
      sendJson(res, 403, { error: "Forbidden" }, headers);
      return;
    }
    try {
      const content = await readFile(targetPath);
      const mime = MIME_TYPES[extname(targetPath)] ?? "application/octet-stream";
      res.writeHead(200, { "Content-Type": mime, ...headers });
      res.end(content);
    } catch {
      // SPA fallback to index.html for browser routes
      const indexHtml = await readFile(resolve(dashboardDir, "index.html"));
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...headers });
      res.end(indexHtml);
    }
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    const secHeaders = buildSecurityHeaders(origin, allowedOrigin);
    const method = req.method ?? "GET";
    const parsedUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = parsedUrl.pathname;

    if (method === "OPTIONS") {
      res.writeHead(204, secHeaders);
      res.end();
      return;
    }

    const clientIp =
      String(req.headers["x-forwarded-for"] ?? "").split(",")[0]?.trim() ||
      req.socket.remoteAddress ||
      "unknown";
    if (!rateLimiter.allow(clientIp)) {
      sendJson(res, 429, { error: "Quá nhiều yêu cầu, vui lòng thử lại sau ít phút." }, secHeaders);
      return;
    }

    // Public liveness endpoint for Render health checks
    if (pathname === "/health" && method === "GET") {
      sendJson(
        res,
        200,
        { status: "ok", service: "kaiser-render", version: "3.0.0", persistence: store.mode },
        secHeaders,
      );
      return;
    }

    // Public auth bootstrap status (never leaks secrets)
    if (pathname === "/api/auth/status" && method === "GET") {
      sendJson(res, 200, await getAuthStatus(), secHeaders);
      return;
    }

    // One-time admin password claim (only works when KAISER_ADMIN_TOKEN is unset and no hash exists)
    if (pathname === "/api/auth/claim" && method === "POST") {
      if (envAdminToken) {
        sendJson(res, 409, { error: "Server đã cấu hình KAISER_ADMIN_TOKEN trong biến môi trường." }, secHeaders);
        return;
      }
      const existingHash = (await store.getSetting(SETTING_ADMIN_HASH))?.value;
      if (existingHash) {
        sendJson(res, 409, { error: "Mật khẩu quản trị đã được thiết lập trước đó. Vui lòng đăng nhập." }, secHeaders);
        return;
      }
      const body = await readJsonBody<{ password?: string }>(req);
      const pw = typeof body.password === "string" ? body.password : "";
      if (pw.length < 8) {
        sendJson(res, 400, { error: "Mật khẩu quản trị phải có ít nhất 8 ký tự." }, secHeaders);
        return;
      }
      const hash = await hashPassword(pw);
      await store.setSetting(SETTING_ADMIN_HASH, hash, false, null);
      const sess = sessions.create("admin");
      await store.writeAudit("admin", "auth.claim", "admin_password", "ok", "First-run claim");
      sendJson(res, 201, { token: sess.token, expiresAt: new Date(sess.expiresAtMs).toISOString() }, secHeaders);
      return;
    }

    // Admin login
    if (pathname === "/api/auth/login" && method === "POST") {
      const body = await readJsonBody<{ password?: string }>(req);
      const provided = typeof body.password === "string" ? body.password : "";
      if (!provided) {
        sendJson(res, 400, { error: "Vui lòng nhập mật khẩu hoặc Admin Token." }, secHeaders);
        return;
      }
      if (envAdminToken && (await timingSafeTokenEquals(provided, envAdminToken))) {
        const sess = sessions.create("admin");
        sendJson(res, 200, { token: sess.token, expiresAt: new Date(sess.expiresAtMs).toISOString() }, secHeaders);
        return;
      }
      const storedHash = (await store.getSetting(SETTING_ADMIN_HASH))?.value ?? "";
      if (storedHash && (await verifyPassword(provided, storedHash))) {
        const sess = sessions.create("admin");
        sendJson(res, 200, { token: sess.token, expiresAt: new Date(sess.expiresAtMs).toISOString() }, secHeaders);
        return;
      }
      sendJson(res, 401, { error: "Mật khẩu hoặc Admin Token không đúng." }, secHeaders);
      return;
    }

    // Google sign-in: verify the ID token with Google, then require the email to be allowlisted.
    if (pathname === "/api/auth/google" && method === "POST") {
      if (!googleEnabled) {
        sendJson(res, 404, { error: "Đăng nhập Google chưa được cấu hình." }, secHeaders);
        return;
      }
      const body = await readJsonBody<{ credential?: string }>(req);
      const credential = typeof body.credential === "string" ? body.credential : "";
      if (!credential || credential.length > 4096) {
        sendJson(res, 400, { error: "Thiếu thông tin đăng nhập Google." }, secHeaders);
        return;
      }
      let info: { aud?: string; iss?: string; email?: string; email_verified?: string | boolean; exp?: string } = {};
      try {
        const r = await fetchImpl(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`, {
          signal: AbortSignal.timeout(8000),
        });
        if (r.ok) info = (await r.json()) as typeof info;
      } catch {
        info = {};
      }
      const email = String(info.email ?? "").toLowerCase();
      const valid =
        info.aud === googleClientId &&
        (info.iss === "accounts.google.com" || info.iss === "https://accounts.google.com") &&
        String(info.email_verified) === "true" &&
        Number(info.exp ?? 0) * 1000 > Date.now();
      if (!valid || !googleAllowedEmails.has(email)) {
        await store.writeAudit("google", "auth.google", "login", "denied", valid ? "email không nằm trong danh sách cho phép" : "token không hợp lệ");
        sendJson(res, 401, { error: valid ? "Tài khoản Google này không được phép truy cập." : "Đăng nhập Google không hợp lệ." }, secHeaders);
        return;
      }
      const sess = sessions.create(`google:${email}`);
      await store.writeAudit(`google:${email}`, "auth.google", "login", "ok", "Google sign-in");
      sendJson(res, 200, { token: sess.token, expiresAt: new Date(sess.expiresAtMs).toISOString(), email }, secHeaders);
      return;
    }

    // Lets a device that cached its token check it is still valid without re-logging in.
    if (pathname === "/api/auth/me" && method === "GET") {
      const authHeader = String(req.headers.authorization ?? "");
      const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      const sess = token ? await sessions.verify(token) : null;
      if (!sess) {
        sendJson(res, 401, { error: "Phiên đăng nhập đã hết hạn." }, secHeaders);
        return;
      }
      sendJson(res, 200, { actor: sess.actor, expiresAt: new Date(sess.expiresAtMs).toISOString() }, secHeaders);
      return;
    }

    if (pathname === "/api/auth/logout" && method === "POST") {
      const authHeader = String(req.headers.authorization ?? "");
      if (authHeader.startsWith("Bearer ")) {
        sessions.revoke(authHeader.slice("Bearer ".length).trim());
      }
      sendJson(res, 200, { ok: true }, secHeaders);
      return;
    }

    // Secret-verified Telegram Bot Webhook
    if (pathname === "/webhooks/telegram" && method === "POST") {
      const secret = await getEffectiveWebhookSecret();
      const provided = String(req.headers["x-telegram-bot-api-secret-token"] ?? "");
      if (!secret || !(await timingSafeTokenEquals(provided, secret))) {
        sendJson(res, 401, { error: "Invalid webhook signature" }, secHeaders);
        return;
      }
      const botToken = await getEffectiveBotToken();
      const allowedUsers = new Set(await getEffectiveAllowedUsers());
      const update = await readJsonBody<TelegramUpdate>(req);
      if (markUpdateSeen(update.update_id)) {
        sendJson(res, 200, { ok: true, handled: false, duplicate: true }, secHeaders);
        return;
      }
      const msg = update.message;
      const willHandle =
        Boolean(msg?.chat?.id && msg?.from?.id && typeof msg?.text === "string") &&
        (allowedUsers.size === 0 || allowedUsers.has(String(msg?.from?.id)));
      // Answer Telegram right away; the (possibly slow) model call continues in the background.
      sendJson(res, 200, { ok: true, handled: willHandle }, secHeaders);
      try {
        await handleTelegramUpdate(update, {
          botToken,
          allowedUserIds: allowedUsers,
          agent,
          models,
          keys: keyManager,
          memory,
          skills: skillsRuntime,
          subagents: subAgentRuntime,
          fetchImpl,
        });
        await store.syncApiKeys(keyManager.exportRecords());
      } catch (err) {
        logger.error("server", "Telegram update processing failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    // All remaining /api/* routes require admin authentication
    if (pathname.startsWith("/api/")) {
      if (!(await isAuthorized(req))) {
        sendJson(res, 401, { error: "Unauthorized" }, secHeaders);
        return;
      }

      // Quick one-click setup: Bot Token + Gemini API Key list + System Prompt + Auto Webhook
      if (pathname === "/api/setup/quick" && method === "POST") {
        const body = await readJsonBody<{
          botToken?: string;
          allowedUserIds?: string;
          apiKeysRaw?: string;
          systemPrompt?: string;
          defaultModel?: ModelAlias;
          autoFailoverOn503?: boolean;
          publicUrl?: string;
          autoRegisterWebhook?: boolean;
        }>(req);

        let botUsername = (await store.getSetting(SETTING_BOT_USERNAME))?.value ?? "";
        let activeBotToken = await getEffectiveBotToken();
        if (typeof body.botToken === "string" && body.botToken.trim().length > 0) {
          const info = await verifyTelegramBotToken(body.botToken.trim(), fetchImpl);
          activeBotToken = body.botToken.trim();
          botUsername = info.username;
          await setEncryptedSetting(SETTING_BOT_TOKEN, activeBotToken);
          await store.setSetting(SETTING_BOT_USERNAME, botUsername);
        }

        if (typeof body.allowedUserIds === "string") {
          const cleaned = body.allowedUserIds
            .split(/[,\s]+/)
            .map((s) => s.trim())
            .filter((s) => /^\d+$/.test(s))
            .join(",");
          await store.setSetting(SETTING_ALLOWED_USERS, cleaned);
        }

        let keysAdded = 0;
        const skippedKeys: string[] = [];
        if (typeof body.apiKeysRaw === "string" && body.apiKeysRaw.trim().length > 0) {
          const parsed = parseBulkApiKeys(body.apiKeysRaw);
          for (const item of parsed) {
            if (keyManager.count() >= MAX_API_KEYS) {
              skippedKeys.push(`${item.label} (đã đạt tối đa ${MAX_API_KEYS} key)`);
              continue;
            }
            await keyManager.addKey(item, masterSecret);
            keysAdded += 1;
          }
          await store.syncApiKeys(keyManager.exportRecords());
        }

        let promptVersion = (await memory.getActiveSystemPrompt()).version;
        if (typeof body.systemPrompt === "string" && body.systemPrompt.trim().length > 0) {
          const saved = await memory.updateSystemPrompt(body.systemPrompt.trim(), "admin", "Quick Web Setup");
          promptVersion = saved.version;
        }

        if (body.defaultModel && ["helium", "neon", "carbon", "argon"].includes(body.defaultModel)) {
          const updated = models.updateModel(body.defaultModel, { isDefault: true, enabled: true });
          for (const m of models.listModels()) {
            await store.saveModel(m);
          }
          logger.info("server", `Default model set to ${updated.alias}`, { modelId: updated.modelId });
        }

        if (typeof body.autoFailoverOn503 === "boolean") {
          await store.setSetting(SETTING_AUTO_FAILOVER_503, String(body.autoFailoverOn503));
        }

        let webhookRegistered = false;
        let webhookUrl = (await store.getSetting(SETTING_WEBHOOK_URL))?.value ?? "";
        let webhookWarning: string | null = null;
        if (body.autoRegisterWebhook !== false && activeBotToken) {
          const candidateBase = (
            body.publicUrl?.trim() ||
            env.RENDER_EXTERNAL_URL?.trim() ||
            ""
          ).replace(/\/+$/, "");
          if (candidateBase) {
            const targetWebhook = `${candidateBase}/webhooks/telegram`;
            if (isAllowedPublicHttpsUrl(targetWebhook)) {
              let secret = await getEffectiveWebhookSecret();
              if (!secret) {
                secret = generateOpaqueToken(24);
                await setEncryptedSetting(SETTING_WEBHOOK_SECRET, secret);
              }
              await registerTelegramWebhook(activeBotToken, targetWebhook, secret, fetchImpl);
              await store.setSetting(SETTING_WEBHOOK_URL, targetWebhook);
              webhookUrl = targetWebhook;
              webhookRegistered = true;
            } else {
              webhookWarning = "Chưa đăng ký webhook vì địa chỉ không phải HTTPS công khai.";
            }
          } else {
            webhookWarning = "Chưa có URL HTTPS công khai (RENDER_EXTERNAL_URL) — bạn có thể đăng ký webhook sau.";
          }
        }

        await store.writeAudit(
          "admin",
          "setup.quick",
          "bot",
          "ok",
          `keysAdded=${keysAdded} webhook=${webhookRegistered}`,
        );

        sendJson(
          res,
          200,
          {
            ok: true,
            botConfigured: Boolean(activeBotToken),
            botUsername,
            keysAdded,
            keysTotal: keyManager.count(),
            skippedKeys,
            promptVersion,
            webhookRegistered,
            webhookUrl,
            webhookWarning,
          },
          secHeaders,
        );
        return;
      }

      if (pathname === "/api/overview" && method === "GET") {
        const tasks = await memory.listTasks();
        const keyViews = keyManager.listPublicViews();
        const prompt = await memory.getActiveSystemPrompt();
        const botToken = await getEffectiveBotToken();
        sendJson(
          res,
          200,
          {
            agentStatus: "ready",
            botConfigured: Boolean(botToken),
            botUsername: (await store.getSetting(SETTING_BOT_USERNAME))?.value ?? "",
            defaultModel: models.getDefaultModel(),
            tokenUsage: models.getUsage(),
            keys: {
              total: keyViews.length,
              max: MAX_API_KEYS,
              healthy: keyViews.filter((k) => k.health === "healthy").length,
              cooldown: keyViews.filter((k) => k.inCooldown).length,
              strategy: keyManager.getStrategy(),
            },
            tasks: {
              total: tasks.length,
              active: tasks.filter((t) => t.status === "running" || t.status === "planning").length,
              completed: tasks.filter((t) => t.status === "completed").length,
              partial: tasks.filter((t) => t.status === "partially_completed").length,
              failed: tasks.filter((t) => t.status === "failed").length,
            },
            activePromptVersion: prompt.version,
            autoFailoverOn503: true,
            modelHealth: models.getModelHealth(),
            lastFailover: models.getLastFailoverEvent(),
            recentLogs: logger.recent(20),
            plugins: harness.listPlugins(),
            persistenceMode: store.mode,
            ephemeralMasterKey,
          },
          secHeaders,
        );
        return;
      }

      // Telegram Bot status / webhook / test message
      if (pathname === "/api/telegram/status" && method === "GET") {
        const botToken = await getEffectiveBotToken();
        const webhookSecretSet = Boolean(await getEffectiveWebhookSecret());
        const allowedUserIds = await getEffectiveAllowedUsers();
        let bot: { id: number; username: string; firstName: string } | null = null;
        let webhook: { url: string; pendingUpdateCount: number; lastErrorMessage: string | null } | null = null;
        let error: string | null = null;
        if (botToken) {
          try {
            bot = await verifyTelegramBotToken(botToken, fetchImpl);
            webhook = await getTelegramWebhookInfo(botToken, fetchImpl);
          } catch (err) {
            error = err instanceof Error ? err.message : "Không thể kiểm tra Bot Telegram";
          }
        }
        sendJson(
          res,
          200,
          {
            tokenConfigured: Boolean(botToken),
            webhookSecretSet,
            allowedUserIds,
            bot,
            webhook,
            error,
          },
          secHeaders,
        );
        return;
      }

      if (pathname === "/api/telegram/set-webhook" && method === "POST") {
        const body = await readJsonBody<{ webhookUrl?: string }>(req);
        const botToken = await getEffectiveBotToken();
        if (!botToken) {
          sendJson(res, 400, { error: "Chưa cấu hình Bot Token." }, secHeaders);
          return;
        }
        const rawUrl = (body.webhookUrl ?? "").trim() || `${(env.RENDER_EXTERNAL_URL ?? "").replace(/\/+$/, "")}/webhooks/telegram`;
        if (!isAllowedPublicHttpsUrl(rawUrl)) {
          sendJson(res, 400, { error: "Webhook URL phải là địa chỉ HTTPS công khai hợp lệ." }, secHeaders);
          return;
        }
        let secret = await getEffectiveWebhookSecret();
        if (!secret) {
          secret = generateOpaqueToken(24);
          await setEncryptedSetting(SETTING_WEBHOOK_SECRET, secret);
        }
        await registerTelegramWebhook(botToken, rawUrl, secret, fetchImpl);
        await store.setSetting(SETTING_WEBHOOK_URL, rawUrl);
        sendJson(res, 200, { ok: true, webhookUrl: rawUrl }, secHeaders);
        return;
      }

      if (pathname === "/api/telegram/test-message" && method === "POST") {
        const body = await readJsonBody<{ chatId?: string; text?: string }>(req);
        const botToken = await getEffectiveBotToken();
        if (!botToken) {
          sendJson(res, 400, { error: "Chưa cấu hình Bot Token." }, secHeaders);
          return;
        }
        const allowedUsers = await getEffectiveAllowedUsers();
        const chatId = assertNonEmptyString(body.chatId || allowedUsers[0] || "", "chatId", 32);
        const text = assertNonEmptyString(
          body.text || "KAISER trên Render đã kết nối thành công!",
          "text",
          1000,
        );
        await sendTelegramText(botToken, chatId, text, fetchImpl);
        sendJson(res, 200, { ok: true }, secHeaders);
        return;
      }

      // Models
      if (pathname === "/api/models" && method === "GET") {
        sendJson(
          res,
          200,
          {
            models: models.listModels(),
            modelHealth: models.getModelHealth(),
            lastFailover: models.getLastFailoverEvent(),
            autoFailoverOn503: true,
          },
          secHeaders,
        );
        return;
      }
      const modelMatch = pathname.match(/^\/api\/models\/(helium|neon|carbon|argon)$/);
      if (modelMatch && method === "PATCH") {
        const alias = modelMatch[1] as ModelAlias;
        const body = await readJsonBody<Record<string, unknown>>(req);
        const updated = models.updateModel(alias, body);
        for (const m of models.listModels()) await store.saveModel(m);
        sendJson(res, 200, { model: updated }, secHeaders);
        return;
      }
      const modelCheckMatch = pathname.match(/^\/api\/models\/(helium|neon|carbon|argon)\/check$/);
      if (modelCheckMatch && method === "POST") {
        const result = await models.checkModelAvailability(modelCheckMatch[1] as ModelAlias);
        sendJson(res, 200, result, secHeaders);
        return;
      }

      // API Key Pool (max 100, AES-256-GCM encrypted)
      if (pathname === "/api/keys" && method === "GET") {
        sendJson(
          res,
          200,
          {
            keys: keyManager.listPublicViews(),
            max: MAX_API_KEYS,
            strategy: keyManager.getStrategy(),
          },
          secHeaders,
        );
        return;
      }
      if (pathname === "/api/keys" && method === "POST") {
        const body = await readJsonBody<{ rawKey?: string; label?: string; projectId?: string }>(req);
        const created = await keyManager.addKey(
          {
            rawKey: assertNonEmptyString(body.rawKey, "rawKey", 256),
            label: body.label || "Gemini Key",
            projectId: body.projectId || "default",
          },
          masterSecret,
        );
        await store.syncApiKeys(keyManager.exportRecords());
        sendJson(res, 201, { key: created }, secHeaders);
        return;
      }
      if (pathname === "/api/keys/bulk" && method === "POST") {
        const body = await readJsonBody<{ rawList?: string }>(req);
        const parsed = parseBulkApiKeys(assertNonEmptyString(body.rawList, "rawList", 50_000));
        let added = 0;
        const skipped: string[] = [];
        for (const item of parsed) {
          if (keyManager.count() >= MAX_API_KEYS) {
            skipped.push(item.label);
            continue;
          }
          await keyManager.addKey(item, masterSecret);
          added += 1;
        }
        await store.syncApiKeys(keyManager.exportRecords());
        sendJson(res, 201, { added, total: keyManager.count(), skipped }, secHeaders);
        return;
      }
      if (pathname === "/api/keys/reset" && method === "POST") {
        if (typeof keyManager.resetHealth !== "function") {
          sendJson(res, 501, { error: "Phiên bản key-manager không hỗ trợ reset. Hãy upload đồng bộ toàn bộ project." }, secHeaders);
          return;
        }
        const changed = keyManager.resetHealth();
        await store.syncApiKeys(keyManager.exportRecords());
        sendJson(res, 200, { reset: changed, total: keyManager.count() }, secHeaders);
        return;
      }
      if (pathname === "/api/keys/strategy" && method === "POST") {
        const body = await readJsonBody<{ strategy?: RotationStrategy }>(req);
        if (body.strategy !== "round_robin" && body.strategy !== "health_aware") {
          sendJson(res, 400, { error: "Chiến lược xoay vòng không hợp lệ." }, secHeaders);
          return;
        }
        keyManager.setStrategy(body.strategy);
        sendJson(res, 200, { strategy: keyManager.getStrategy() }, secHeaders);
        return;
      }
      const keyMatch = pathname.match(/^\/api\/keys\/([a-zA-Z0-9_-]+)$/);
      if (keyMatch && method === "PATCH") {
        const body = await readJsonBody<{ enabled?: boolean; label?: string; projectId?: string }>(req);
        const updated = keyManager.updateKey(keyMatch[1]!, body);
        await store.syncApiKeys(keyManager.exportRecords());
        sendJson(res, 200, { key: updated }, secHeaders);
        return;
      }
      if (keyMatch && method === "DELETE") {
        const removed = keyManager.removeKey(keyMatch[1]!);
        await store.syncApiKeys(keyManager.exportRecords());
        sendJson(res, 200, { removed }, secHeaders);
        return;
      }

      // Sub-Agents & Skills
      if (pathname === "/api/agents" && method === "GET") {
        sendJson(res, 200, { agents: subAgentRuntime.listAgents() }, secHeaders);
        return;
      }
      const agentMatch = pathname.match(/^\/api\/agents\/([a-z_]+)$/);
      if (agentMatch && method === "PATCH") {
        const body = await readJsonBody<{ enabled?: boolean }>(req);
        sendJson(res, 200, { agent: subAgentRuntime.setEnabled(agentMatch[1] as AgentRole, Boolean(body.enabled)) }, secHeaders);
        return;
      }
      if (pathname === "/api/skills" && method === "GET") {
        sendJson(res, 200, { skills: skillsRuntime.listSkills() }, secHeaders);
        return;
      }
      const skillMatch = pathname.match(/^\/api\/skills\/([a-z0-9-]+)$/);
      if (skillMatch && method === "PATCH") {
        const body = await readJsonBody<{ enabled?: boolean }>(req);
        sendJson(res, 200, { skill: skillsRuntime.setEnabled(skillMatch[1]!, Boolean(body.enabled)) }, secHeaders);
        return;
      }

      // Runtimes
      if (pathname === "/api/runtimes" && method === "GET") {
        sendJson(
          res,
          200,
          {
            tools: toolRuntime.listTools(),
            mcpServers: mcpRuntime.listServers(),
            githubAllowedRepos: allowedRepos,
          },
          secHeaders,
        );
        return;
      }
      if (pathname === "/api/runtimes/dispatch" && method === "POST") {
        const body = await readJsonBody<{
          repository?: string;
          workflow?: string;
          ref?: string;
          inputs?: Record<string, string>;
        }>(req);
        const out = await ghClient.dispatchWorkflow({
          repository: assertNonEmptyString(body.repository, "repository", 128),
          workflow: assertNonEmptyString(body.workflow, "workflow", 128),
          ref: body.ref,
          inputs: body.inputs,
        });
        await store.writeAudit("admin", "runtime.dispatch", out.workflow, "ok", out.repository);
        sendJson(res, 202, out, secHeaders);
        return;
      }

      // System Prompt
      if (pathname === "/api/prompt" && method === "GET") {
        sendJson(
          res,
          200,
          { active: await memory.getActiveSystemPrompt(), versions: await memory.listPromptVersions() },
          secHeaders,
        );
        return;
      }
      if (pathname === "/api/prompt" && method === "POST") {
        const body = await readJsonBody<{ content?: string; note?: string }>(req);
        const saved = await memory.updateSystemPrompt(
          assertNonEmptyString(body.content, "content", 12_000),
          "admin",
          typeof body.note === "string" ? body.note : "Dashboard update",
        );
        sendJson(res, 201, { active: saved, versions: await memory.listPromptVersions() }, secHeaders);
        return;
      }
      if (pathname === "/api/prompt/restore" && method === "POST") {
        const body = await readJsonBody<{ version?: number }>(req);
        const restored = await memory.restorePromptVersion(Number(body.version), "admin");
        sendJson(res, 200, { active: restored, versions: await memory.listPromptVersions() }, secHeaders);
        return;
      }

      // Memory & Tasks
      if (pathname === "/api/memory" && method === "GET") {
        const scope = parsedUrl.searchParams.get("scope") as MemoryScope | null;
        sendJson(
          res,
          200,
          {
            entries: await memory.listMemory(scope ?? undefined, 100),
            recoverableTasks: await memory.getRecoverableTasks(),
          },
          secHeaders,
        );
        return;
      }
      if (pathname === "/api/tasks" && method === "GET") {
        sendJson(res, 200, { tasks: await memory.listTasks() }, secHeaders);
        return;
      }
      if (pathname === "/api/tasks" && method === "POST") {
        const body = await readJsonBody<{ prompt?: string; modelAlias?: ModelAlias; autoRun?: boolean }>(req);
        const created = await agent.createTask({
          source: "dashboard",
          requesterId: "admin",
          prompt: assertNonEmptyString(body.prompt, "prompt", 8000),
          modelAlias: body.modelAlias,
        });
        const task = body.autoRun ? await agent.runTask(created.id) : created;
        await store.syncApiKeys(keyManager.exportRecords());
        sendJson(res, 201, { task }, secHeaders);
        return;
      }
      const taskActionMatch = pathname.match(/^\/api\/tasks\/([a-zA-Z0-9_-]+)\/(run|resume|pause|cancel)$/);
      if (taskActionMatch && method === "POST") {
        const [, id, action] = taskActionMatch;
        let task;
        if (action === "run") task = await agent.runTask(id!);
        else if (action === "resume") task = await agent.resumeTask(id!);
        else if (action === "pause") task = await agent.pauseTask(id!);
        else task = await agent.cancelTask(id!);
        await store.syncApiKeys(keyManager.exportRecords());
        sendJson(res, 200, { task }, secHeaders);
        return;
      }

      if (pathname === "/api/llm" && method === "GET") {
        const providers: Record<string, boolean> = {};
        for (const p of Object.keys(PROVIDERS) as ProviderId[]) providers[p] = Boolean((await getDecryptedSetting(`llm_key_${p}`)) || env[PROVIDERS[p].env]);
        sendJson(res, 200, { providers, models: ALL_MODELS, model: (await store.getSetting("llm_model"))?.value || ALL_MODELS[0], lastUsed: gateway.state.lastUsed }, secHeaders);
        return;
      }
      if (pathname === "/api/llm" && method === "POST") {
        const body = await readJsonBody<{ model?: string; keys?: Record<string, string> }>(req);
        if (body.model && ALL_MODELS.includes(body.model)) await store.setSetting("llm_model", body.model);
        for (const p of Object.keys(PROVIDERS)) {
          const key = body.keys?.[p]?.trim();
          if (key) await setEncryptedSetting(`llm_key_${p}`, key.slice(0, 2000));
        }
        await ensureGatewayKey();
        sendJson(res, 200, { ok: true }, secHeaders);
        return;
      }

      if (pathname === "/api/chat" && method === "POST") {
        keyManager.resetHealth();
        const body = await readJsonBody<{ text?: string; sessionId?: string; modelAlias?: ModelAlias; stream?: boolean }>(req);
        const text = assertNonEmptyString(body.text, "text", 8000);
        const sessionId = /^[a-zA-Z0-9_-]{1,64}$/.test(body.sessionId ?? "") ? body.sessionId! : "web-admin";
        const requestId = createId("req");
        const ac = new AbortController();
        activeRuns.set(requestId, ac);
        res.on("close", () => {
          if (!res.writableEnded) ac.abort(); // client disconnected => cancel propagates to model + tools
        });
        try {
          if (body.stream) {
            res.writeHead(200, {
              ...secHeaders,
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache, no-transform",
              "X-Accel-Buffering": "no",
            });
            const send = (event: string, data: unknown) => {
              if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
            };
            send("start", { requestId, sessionId });
            try {
              const r = await agent.converse({
                sessionId, text, modelAlias: body.modelAlias, signal: ac.signal,
                onEvent: (e) => send(e.type, e),
              });
              send("done", { requestId, ...r });
            } catch (err) {
              send("error", { requestId, error: err instanceof Error ? redactSecrets(err.message) : "Lỗi không xác định" });
            }
            res.end();
          } else {
            const r = await agent.converse({ sessionId, text, modelAlias: body.modelAlias, signal: ac.signal });
            sendJson(res, 200, { requestId, ...r }, secHeaders);
          }
        } finally {
          activeRuns.delete(requestId);
          await store.syncApiKeys(keyManager.exportRecords());
        }
        return;
      }
      if (pathname === "/api/chat/cancel" && method === "POST") {
        const body = await readJsonBody<{ requestId?: string }>(req);
        const run = activeRuns.get(String(body.requestId ?? ""));
        run?.abort();
        sendJson(res, 200, { cancelled: Boolean(run) }, secHeaders);
        return;
      }

      sendJson(res, 404, { error: "API route not found" }, secHeaders);
      return;
    }

    // Serve same-origin web setup & control panel
    if (method === "GET" || method === "HEAD") {
      await serveStatic(pathname, res, secHeaders);
      return;
    }

    sendJson(res, 404, { error: "Not found" }, secHeaders);
  }

  const server = createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      const message = err instanceof Error ? err.message : "Internal server error";
      if (!res.headersSent) {
        sendJson(res, 400, { error: message }, buildSecurityHeaders());
      } else {
        res.end();
      }
    });
  });

  return {
    server,
    store,
    start: (port = Number(env.PORT ?? 3000)) =>
      new Promise<number>((resolvePort, reject) => {
        server.once("error", reject);
        server.listen(port, "0.0.0.0", () => {
          const addr = server.address();
          resolvePort(typeof addr === "object" && addr ? addr.port : port);
        });
      }),
    close: async () => {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await store.close();
    },
  };
}

import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { createKaiserServer } from "../apps/server/src/app.ts";

import {
  HarnessContext,
  maskApiKey,
  redactSecrets,
  resolveSafeWorkspacePath,
  validateHttpsExternalUrl,
} from "../packages/shared/src/index.ts";
import {
  ApiKeyRotationEngine,
  MAX_API_KEYS,
  classifyGeminiError,
} from "../packages/key-manager/src/index.ts";
import {
  InMemoryStoreAdapter,
  SessionMemoryRuntime,
} from "../packages/session-memory/src/index.ts";
import { SkillsRuntime } from "../packages/skills-runtime/src/index.ts";
import { McpRuntime } from "../packages/mcp-runtime/src/index.ts";
import {
  analyzeTaskRequest,
  buildDefaultRecoveryPlan,
  computeExecutionBatches,
} from "../packages/planning/src/index.ts";
import {
  summarizeTaskVerification,
  verifySubtaskOutput,
} from "../packages/verification/src/index.ts";
import { ExecutionRuntime } from "../packages/execution/src/index.ts";
import {
  GeminiModelProvider,
  createDefaultModels,
} from "../packages/model-providers/src/index.ts";
import { handleTelegramUpdate } from "../apps/telegram/src/index.ts";
import { SubAgentRuntime } from "../packages/subagents/src/index.ts";
import { KaiserAgentCore } from "../packages/agent-core/src/index.ts";
import { ToolRuntime } from "../packages/tool-runtime/src/index.ts";
import { StructuredLogger } from "../packages/shared/src/index.ts";

const TEST_MASTER_SECRET = "kaiser-test-master-encryption-secret-32b";

test("HarnessContext mounts plugins with reversible disposers & swap points", async () => {
  const ctx = new HarnessContext();
  let disposed = 0;
  await ctx.mount({
    id: "store-a",
    version: "1.0.0",
    swapPoint: "persistence",
    setup(c) {
      const drop = c.provide("store", { name: "A" });
      return () => {
        disposed += 1;
        drop();
      };
    },
  });
  assert.equal(ctx.inject<{ name: string }>("store").name, "A");

  await ctx.mount({
    id: "store-b",
    version: "1.0.0",
    swapPoint: "persistence",
    setup(c) {
      return c.provide("store", { name: "B" });
    },
  });
  assert.equal(disposed, 1);
  assert.equal(ctx.inject<{ name: string }>("store").name, "B");
});

test("Security helpers redact secrets, confine paths, and block SSRF hosts", () => {
  const fakeKey = "AIzaSyExampleFakeKeyValueForRedactionTest123456";
  assert.equal(redactSecrets(`key=${fakeKey}`), "key=[REDACTED]");
  assert.equal(maskApiKey(fakeKey), "AIza••••3456");

  assert.equal(resolveSafeWorkspacePath("/workspace", "src/app.ts"), "/workspace/src/app.ts");
  assert.throws(() => resolveSafeWorkspacePath("/workspace", "../../etc/passwd"));
  assert.throws(() => resolveSafeWorkspacePath("/workspace", "/etc/passwd"));

  assert.throws(() => validateHttpsExternalUrl("http://example.com/mcp"));
  assert.throws(() => validateHttpsExternalUrl("https://127.0.0.1/mcp"));
  assert.throws(() => validateHttpsExternalUrl("https://169.254.169.254/latest/meta-data"));
  assert.equal(validateHttpsExternalUrl("https://mcp.example.com/v1").hostname, "mcp.example.com");
});

test("ApiKeyRotationEngine enforces 100-key cap, encryption, cooldown, and selective rotation", async () => {
  const engine = new ApiKeyRotationEngine({ strategy: "health_aware", baseCooldownMs: 1000 });
  const k1 = await engine.addKey({ rawKey: "test-gemini-key-one-0001", label: "K1", projectId: "proj-a" }, TEST_MASTER_SECRET);
  const k2 = await engine.addKey({ rawKey: "test-gemini-key-two-0002", label: "K2", projectId: "proj-b" }, TEST_MASTER_SECRET);
  assert.equal(engine.count(), 2);
  assert.notEqual(k1.maskedKey, "test-gemini-key-one-0001");

  // Error classification: invalid model must NOT rotate keys
  assert.equal(classifyGeminiError(404, "model not found").shouldRotateKey, false);
  assert.equal(classifyGeminiError(429, "RESOURCE_EXHAUSTED").shouldRotateKey, true);
  assert.equal(classifyGeminiError(401, "unauthorized").disableKey, true);

  let seenKeys: string[] = [];
  const res = await engine.executeWithRotation({ masterSecret: TEST_MASTER_SECRET, maxRetries: 2 }, async (rawKey) => {
    seenKeys.push(rawKey);
    if (seenKeys.length === 1) {
      const err = Object.assign(new Error("RESOURCE_EXHAUSTED"), { status: 429 });
      throw err;
    }
    return "ok-from-k2";
  });
  assert.equal(res.value, "ok-from-k2");
  assert.equal(res.keyId, k2.id);

  // Enforce 100-key limit
  for (let i = 2; i < MAX_API_KEYS; i += 1) {
    await engine.addKey({ rawKey: `test-gemini-key-idx-${String(i).padStart(4, "0")}`, label: `K${i}`, projectId: `p-${i}` }, TEST_MASTER_SECRET);
  }
  assert.equal(engine.count(), 100);
  await assert.rejects(() =>
    engine.addKey({ rawKey: "test-gemini-key-overflow-9999", label: "Overflow", projectId: "p-over" }, TEST_MASTER_SECRET),
  );
});

test("SkillsRuntime discovers only relevant skills lazily", () => {
  const skills = new SkillsRuntime();
  assert.equal(skills.listSkills().length, 10);
  const discovered = skills.discoverForTask("Build Android APK with Gradle from GitHub repo", 3);
  const names = discovered.map((s) => s.name);
  assert.ok(names.includes("apk-build") || names.includes("android-development"));
  assert.ok(discovered.length <= 3);
});

test("McpRuntime blocks unapproved tools before execution", async () => {
  const mcp = new McpRuntime(async () =>
    new Response(
      JSON.stringify({ result: { tools: [{ name: "ping", description: "Ping tool", inputSchema: { type: "object" } }] } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    ),
  );
  mcp.registerServer({ id: "docs", name: "Docs MCP", endpointUrl: "https://mcp.example.com/rpc" });
  const tools = await mcp.discoverTools("docs");
  assert.equal(tools[0]?.authorized, false);
  await assert.rejects(() => mcp.invokeTool("docs", "ping", {}));
  mcp.authorizeTool("docs", "ping", true);
  const out = await mcp.invokeTool("docs", "ping", {});
  assert.ok(out);
});

test("Planner DAG batches, Executor checkpoints, Verifier & Prompt versioning work together", async () => {
  const understanding = analyzeTaskRequest("Analyze this GitHub repo and complete unfinished Android APK build");
  const subtasks = buildDefaultRecoveryPlan("task_1", understanding);
  const batches = computeExecutionBatches(subtasks);
  assert.ok(batches.length >= 3);

  const memory = new SessionMemoryRuntime(new InMemoryStoreAdapter());
  const v1 = await memory.getActiveSystemPrompt();
  const v2 = await memory.updateSystemPrompt("Updated Kaiser prompt", "tester", "v2 edit");
  assert.equal(v2.version, v1.version + 1);
  const restored = await memory.restorePromptVersion(v1.version, "tester");
  assert.equal(restored.version, v1.version + 2);
  assert.equal(restored.content, v1.content);

  const task = {
    id: "task_1",
    source: "dashboard" as const,
    requesterId: "tester",
    title: "Test DAG",
    prompt: "Test prompt",
    status: "planning" as const,
    modelAlias: "helium" as const,
    subtasks,
    executionSummaries: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  const exec = new ExecutionRuntime();
  await exec.executeTask(task, {
    runSubtask: async (s) => {
      const v = verifySubtaskOutput(s, "Verified output", [{ check: "unit", passed: true, detail: "passed" }]);
      s.evidence = v.evidence;
      return { ok: v.status === "completed", summary: "Verified output" };
    },
    onCheckpoint: async (t, summary) => {
      await memory.createCheckpoint(t, summary);
    },
  });

  const report = summarizeTaskVerification(task);
  assert.equal(report.overallStatus, "completed");
  assert.ok((await memory.listCheckpoints("task_1")).length >= batches.length);
});

test("GeminiModelProvider auto-switches on HTTP 503 without degrading API keys and applies System Prompt", async () => {
  const keyManager = new ApiKeyRotationEngine({ strategy: "health_aware" });
  const k1 = await keyManager.addKey(
    { rawKey: "test-gemini-key-503-0001", label: "Primary", projectId: "proj-503" },
    TEST_MASTER_SECRET,
  );

  const calls: Array<{ url: string; systemInstruction?: string }> = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const parsed = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({
      url,
      systemInstruction: parsed?.systemInstruction?.parts?.[0]?.text,
    });
    if (url.includes("gemini-helium:")) {
      return new Response(
        JSON.stringify({ error: { code: 503, message: "The model is overloaded. Please try again later." } }),
        { status: 503, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: "Fallback response OK" }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const provider = new GeminiModelProvider({
    models: createDefaultModels(),
    keyManager,
    masterSecret: TEST_MASTER_SECRET,
    fetchImpl: mockFetch,
    modelCooldownMs: 60_000,
    autoFailoverOn503: true,
  });

  // Ensure classification treats 503 as model failover, NOT key rotation
  const classified503 = classifyGeminiError(503, "Service Unavailable");
  assert.equal(classified503.kind, "service_unavailable");
  assert.equal(classified503.shouldRotateKey, false);
  assert.equal(classified503.shouldSwitchModel, true);

  const first = await provider.generate({
    alias: "helium",
    systemPrompt: "You are Kaiser strict test persona.",
    messages: [{ role: "user", text: "Hello" }],
    dedupeKey: "req-1",
  });

  assert.equal(first.alias, "argon");
  assert.equal(first.switchedFrom, "helium");
  assert.equal(first.usedFallback, true);
  assert.equal(first.systemPromptApplied, true);
  assert.equal(calls[0]?.systemInstruction, "You are Kaiser strict test persona.");
  assert.equal(calls[1]?.systemInstruction, "You are Kaiser strict test persona.");

  // API key must remain healthy (not penalized by model 503)
  const keyView = keyManager.listPublicViews().find((k) => k.id === k1.id);
  assert.equal(keyView?.health, "healthy");

  // Second request should skip helium immediately because it is in 503 cooldown
  const callsBeforeSecond = calls.length;
  const second = await provider.generate({
    alias: "helium",
    systemPrompt: "You are Kaiser strict test persona.",
    messages: [{ role: "user", text: "Second call" }],
    dedupeKey: "req-2",
  });
  assert.equal(second.alias, "argon");
  assert.equal(calls.length - callsBeforeSecond, 1);
  assert.ok(provider.getModelHealth().find((m) => m.alias === "helium")?.inCooldown);
});

test("Telegram /prompt command reads and updates versioned System Prompt", async () => {
  const memory = new SessionMemoryRuntime(new InMemoryStoreAdapter());
  const keys = new ApiKeyRotationEngine();
  const models = new GeminiModelProvider({
    models: createDefaultModels(),
    keyManager: keys,
    masterSecret: TEST_MASTER_SECRET,
  });
  const skills = new SkillsRuntime();
  const subagents = new SubAgentRuntime();
  const agent = new KaiserAgentCore({
    harness: new HarnessContext(),
    models,
    memory,
    skills,
    mcp: new McpRuntime(),
    tools: new ToolRuntime(),
    subagents,
    executor: new ExecutionRuntime(),
    logger: new StructuredLogger(),
  });

  const deps = {
    botToken: "",
    allowedUserIds: new Set(["42"]),
    agent,
    models,
    keys,
    memory,
    skills,
    subagents,
  };

  const viewRes = await handleTelegramUpdate(
    { message: { from: { id: 42 }, chat: { id: 42 }, text: "/prompt" } },
    deps,
  );
  assert.equal(viewRes.handled, true);
  assert.ok(viewRes.reply.includes("SYSTEM PROMPT v1"));

  const updateRes = await handleTelegramUpdate(
    { message: { from: { id: 42 }, chat: { id: 42 }, text: "/prompt New Kaiser Prompt" } },
    deps,
  );
  assert.ok(updateRes.reply.includes("v2"));
  assert.equal((await memory.getActiveSystemPrompt()).content, "New Kaiser Prompt");
});

test("Render server supports first-run claim, quick Bot Token + API keys setup, and webhook verification", async () => {
  let capturedWebhookSecret = "";
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/getMe")) {
      return new Response(
        JSON.stringify({ ok: true, result: { id: 999, username: "kaiser_test_bot", first_name: "Kaiser" } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/setWebhook")) {
      const parsed = init?.body ? JSON.parse(String(init.body)) : {};
      capturedWebhookSecret = String(parsed.secret_token || "");
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.endsWith("/sendMessage")) {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ ok: false }), { status: 404 });
  };

  const instance = await createKaiserServer({
    env: {
      KAISER_MASTER_ENCRYPTION_KEY: TEST_MASTER_SECRET,
      RENDER_EXTERNAL_URL: "https://kaiser-test.onrender.com",
    },
    dashboardDir: resolve(process.cwd(), "apps/dashboard"),
    fetchImpl: mockFetch,
  });

  const port = await instance.start(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    // Static UI serves with security headers
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
    assert.ok(htmlRes.headers.get("content-security-policy"));

    // Protected route rejects unauthenticated access
    const unauth = await fetch(`${base}/api/overview`);
    assert.equal(unauth.status, 401);

    // First-run claim succeeds once and locks itself
    const statusBefore = await fetch(`${base}/api/auth/status`).then((r) => r.json());
    assert.equal(statusBefore.mode, "needs-claim");

    const claim1 = await fetch(`${base}/api/auth/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "StrongPassword123!" }),
    });
    assert.equal(claim1.status, 201);
    const { token } = (await claim1.json()) as { token: string };
    assert.ok(token.length >= 20);

    const claim2 = await fetch(`${base}/api/auth/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "AnotherPassword123!" }),
    });
    assert.equal(claim2.status, 409);

    // Quick setup saves Bot Token + bulk API keys + System Prompt + registers webhook
    const rawToken = "123456789:TEST_TELEGRAM_BOT_TOKEN_FOR_UNIT_TEST";
    const quick = await fetch(`${base}/api/setup/quick`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        botToken: rawToken,
        allowedUserIds: "42",
        apiKeysRaw: "Main|proj-a|AIzaTestKeyOne_1234567890\nBackup|proj-b|AIzaTestKeyTwo_0987654321",
        systemPrompt: "Render Kaiser Persona",
        defaultModel: "carbon",
        autoFailoverOn503: true,
        autoRegisterWebhook: true,
      }),
    });
    assert.equal(quick.status, 200);
    const quickJson = (await quick.json()) as Record<string, unknown>;
    assert.equal(quickJson.botUsername, "kaiser_test_bot");
    assert.equal(quickJson.keysAdded, 2);
    assert.equal(quickJson.keysTotal, 2);
    assert.equal(quickJson.webhookRegistered, true);
    assert.ok(!JSON.stringify(quickJson).includes(rawToken));
    assert.ok(capturedWebhookSecret.length >= 16);

    // Telegram webhook enforces secret header
    const badHook = await fetch(`${base}/webhooks/telegram`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "wrong" },
      body: JSON.stringify({ message: { from: { id: 42 }, chat: { id: 42 }, text: "/prompt" } }),
    });
    assert.equal(badHook.status, 401);

    const goodHook = await fetch(`${base}/webhooks/telegram`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": capturedWebhookSecret,
      },
      body: JSON.stringify({ message: { from: { id: 42 }, chat: { id: 42 }, text: "/prompt" } }),
    });
    assert.equal(goodHook.status, 200);
    const hookJson = (await goodHook.json()) as { ok: boolean; handled: boolean };
    assert.equal(hookJson.ok, true);
    assert.equal(hookJson.handled, true);
  } finally {
    await instance.close();
  }
});

test("Keys in cooldown are retried as last resort and can be reset", async () => {
  const keyManager = new ApiKeyRotationEngine();
  const k = await keyManager.addKey({ rawKey: "test-gemini-key-cd-0001", label: "CD", projectId: "proj-cd" }, TEST_MASTER_SECRET);
  keyManager.markFailure(k.id, classifyGeminiError(429, "quota exceeded", 3));
  assert.equal(keyManager.selectNextEligible(new Set()), null);

  const ok = await keyManager.executeWithRotation({ masterSecret: TEST_MASTER_SECRET }, async () => "fine");
  assert.equal(ok.value, "fine");

  // 403 about a paid-tier model must not permanently disable the key
  keyManager.markFailure(k.id, classifyGeminiError(403, "model requires paid tier", 1));
  assert.notEqual(keyManager.listPublicViews()[0]?.health, "invalid");

  // Auto-disabled key (bad key) is re-enabled by resetHealth
  keyManager.markFailure(k.id, classifyGeminiError(401, "API key not valid", 1));
  assert.equal(keyManager.listPublicViews()[0]?.health, "invalid");
  assert.ok(keyManager.resetHealth() >= 1);
  assert.ok(keyManager.selectNextEligible(new Set()));
});

test("Telegram plain messages are answered directly by Gemini; /task keeps the task pipeline", async () => {
  const memory = new SessionMemoryRuntime(new InMemoryStoreAdapter());
  const keys = new ApiKeyRotationEngine();
  await keys.addKey({ rawKey: "test-gemini-key-chat-0001", label: "Chat", projectId: "proj-chat" }, TEST_MASTER_SECRET);
  const sent: string[] = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes(":generateContent")) {
      const body = JSON.parse(String(init?.body));
      const last = body.contents[body.contents.length - 1].parts[0].text as string;
      sent.push(last);
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: `Xin chào! Bạn vừa nói: ${last}` }] } }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const models = new GeminiModelProvider({
    models: createDefaultModels(),
    keyManager: keys,
    masterSecret: TEST_MASTER_SECRET,
    fetchImpl: mockFetch,
  });
  const skills = new SkillsRuntime();
  const subagents = new SubAgentRuntime();
  const agent = new KaiserAgentCore({
    harness: new HarnessContext(),
    models,
    memory,
    skills,
    mcp: new McpRuntime(),
    tools: new ToolRuntime(),
    subagents,
    executor: new ExecutionRuntime(),
    logger: new StructuredLogger(),
  });
  const deps = { botToken: "", allowedUserIds: new Set(["42"]), agent, models, keys, memory, skills, subagents, fetchImpl: mockFetch };

  const hi = await handleTelegramUpdate({ message: { from: { id: 42 }, chat: { id: 42 }, text: "hi" } }, deps);
  assert.equal(hi.handled, true);
  assert.equal(hi.reply, "Xin chào! Bạn vừa nói: hi");
  assert.ok(!hi.reply.includes("KAISER REPORT"));

  const keysView = await handleTelegramUpdate({ message: { from: { id: 42 }, chat: { id: 42 }, text: "/keys" } }, deps);
  assert.ok(keysView.reply.includes("Nhóm API Key"));
  assert.ok(keysView.reply.includes("khỏe"));

  const unknown = await handleTelegramUpdate({ message: { from: { id: 42 }, chat: { id: 42 }, text: "/abc" } }, deps);
  assert.ok(unknown.reply.includes("/help"));
});

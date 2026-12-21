import test from "node:test";
import assert from "node:assert/strict";
import { HarnessContext, StructuredLogger } from "../packages/shared/src/index.ts";
import { ApiKeyRotationEngine } from "../packages/key-manager/src/index.ts";
import { InMemoryStoreAdapter, SessionMemoryRuntime } from "../packages/session-memory/src/index.ts";
import { SkillsRuntime } from "../packages/skills-runtime/src/index.ts";
import { McpRuntime } from "../packages/mcp-runtime/src/index.ts";
import { ExecutionRuntime } from "../packages/execution/src/index.ts";
import { SubAgentRuntime } from "../packages/subagents/src/index.ts";
import { GeminiModelProvider, createDefaultModels } from "../packages/model-providers/src/index.ts";
import { KaiserAgentCore } from "../packages/agent-core/src/index.ts";
import { ToolRuntime } from "../packages/tool-runtime/src/index.ts";

const SECRET = "kaiser-test-master-encryption-secret-32b";
type Body = { contents: Array<{ role: string; parts: Array<Record<string, any>> }>; tools?: Array<{ functionDeclarations: Array<{ name: string }> }> };

const call = (name: string, args: Record<string, unknown>) => ({ parts: [{ functionCall: { name, args } }] });
const say = (text: string) => ({ parts: [{ text }] });

async function setup(script: (body: Body, n: number) => { parts: unknown[] }, tools: ToolRuntime, chatPermissions?: any, requestApproval?: any) {
  const keys = new ApiKeyRotationEngine();
  await keys.addKey({ rawKey: "test-gemini-key-loop-0001", label: "Loop", projectId: "p" }, SECRET);
  const bodies: Body[] = [];
  const mockFetch: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as Body;
    bodies.push(body);
    return new Response(
      JSON.stringify({ candidates: [{ content: { role: "model", ...script(body, bodies.length) } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  const models = new GeminiModelProvider({ models: createDefaultModels(), keyManager: keys, masterSecret: SECRET, fetchImpl: mockFetch });
  const agent = new KaiserAgentCore({
    harness: new HarnessContext(), models, memory: new SessionMemoryRuntime(new InMemoryStoreAdapter()),
    skills: new SkillsRuntime(), mcp: new McpRuntime(), tools, subagents: new SubAgentRuntime(),
    executor: new ExecutionRuntime(), logger: new StructuredLogger(), chatPermissions, requestApproval,
  });
  return { agent, bodies };
}

function echoTools(counter = { n: 0 }) {
  const tools = new ToolRuntime();
  tools.register(
    { name: "echo_tool", description: "Echo a message", permissionLevel: "read", timeoutMs: 1000, maxRetries: 0, requiredArgs: ["message"], outputSummary: "{echo}",
      parameters: { type: "object", properties: { message: { type: "string", description: "text" } }, required: ["message"] } },
    async (args) => { counter.n += 1; return { echo: args.message }; },
  );
  return { tools, counter };
}

test("Direct chat without tool calls answers in one model round-trip", async () => {
  const { agent, bodies } = await setup(() => say("Xin chào"), new ToolRuntime());
  const r = await agent.converse({ sessionId: "s1", text: "hi" });
  assert.equal(r.text, "Xin chào");
  assert.equal(r.stopReason, "final");
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0]!.tools, undefined);
});

test("Native Gemini function calling: declare -> functionCall -> validated execution -> functionResponse -> final", async () => {
  const { tools, counter } = echoTools();
  const { agent, bodies } = await setup((body, n) => {
    if (n === 1) return call("echo_tool", { message: "hi" });
    const last = body.contents[body.contents.length - 1]!;
    const fr = last.parts[0]!.functionResponse;
    assert.equal(fr.name, "echo_tool");
    assert.equal(fr.response.ok, true);
    return say("Kết quả: hi");
  }, tools);
  const events: string[] = [];
  const r = await agent.converse({ sessionId: "s2", text: "echo hi", onEvent: (e) => events.push(e.type) });
  assert.equal(bodies[0]!.tools![0]!.functionDeclarations[0]!.name, "echo_tool");
  assert.equal(r.text, "Kết quả: hi");
  assert.equal(r.iterations, 2);
  assert.equal(r.toolCalls.length, 1);
  assert.equal(counter.n, 1);
  assert.ok(events.includes("tool_start") && events.includes("tool_result") && events.includes("final"));
});

test("Model-generated arguments that violate the tool schema are rejected, not executed", async () => {
  const { tools, counter } = echoTools();
  const { agent } = await setup((body, n) => {
    if (n === 1) return call("echo_tool", { message: 123 });
    const fr = body.contents[body.contents.length - 1]!.parts[0]!.functionResponse;
    assert.equal(fr.response.ok, false);
    assert.match(String(fr.response.error), /must be of type string/);
    return say("Không thực hiện được.");
  }, tools);
  const r = await agent.converse({ sessionId: "s3", text: "x" });
  assert.equal(counter.n, 0);
  assert.equal(r.toolCalls[0]!.ok, false);
});

test("Tools above the caller's permission are never declared and cannot be run even if requested", async () => {
  const tools = new ToolRuntime();
  let ran = false;
  tools.register({ name: "writer_tool", description: "w", permissionLevel: "write", timeoutMs: 1000, maxRetries: 0, requiredArgs: [], outputSummary: "" }, async () => { ran = true; return 1; });
  const { agent, bodies } = await setup((body, n) => (n === 1 ? call("writer_tool", {}) : say("Bị từ chối.")), tools);
  const r = await agent.converse({ sessionId: "s4", text: "write" });
  assert.equal(bodies[0]!.tools, undefined);
  assert.equal(ran, false);
  assert.equal(r.toolCalls[0]!.error, "Tool not available");
});

test("High-risk tools are refused without approval and run with approval", async () => {
  const mk = () => {
    const tools = new ToolRuntime();
    const state = { ran: 0 };
    tools.register({ name: "danger_tool", description: "d", permissionLevel: "read", timeoutMs: 1000, maxRetries: 0, requiredArgs: [], outputSummary: "", riskLevel: "high" }, async () => { state.ran += 1; return "done"; });
    return { tools, state };
  };
  const a = mk();
  const { agent: denied } = await setup((_b, n) => (n === 1 ? call("danger_tool", {}) : say("ok")), a.tools);
  const r1 = await denied.converse({ sessionId: "s5", text: "go" });
  assert.equal(a.state.ran, 0);
  assert.match(String(r1.toolCalls[0]!.error), /requires explicit approval/);
  const b = mk();
  const { agent: approved } = await setup((_b, n) => (n === 1 ? call("danger_tool", {}) : say("ok")), b.tools, undefined, async () => true);
  await approved.converse({ sessionId: "s5b", text: "go" });
  assert.equal(b.state.ran, 1);
});

test("Per-tool timeout is enforced", async () => {
  const tools = new ToolRuntime();
  tools.register({ name: "slow_tool", description: "s", permissionLevel: "read", timeoutMs: 50, maxRetries: 0, requiredArgs: [], outputSummary: "" }, () => new Promise(() => undefined));
  const { agent } = await setup((_b, n) => (n === 1 ? call("slow_tool", {}) : say("hết giờ")), tools);
  const r = await agent.converse({ sessionId: "s6", text: "slow" });
  assert.match(String(r.toolCalls[0]!.error), /timeout/i);
});

test("Cancellation propagates into a running tool and stops the loop", async () => {
  const tools = new ToolRuntime();
  tools.register({ name: "slow_tool", description: "s", permissionLevel: "read", timeoutMs: 5000, maxRetries: 0, requiredArgs: [], outputSummary: "" }, () => new Promise(() => undefined));
  const { agent } = await setup(() => call("slow_tool", {}), tools);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 40);
  const r = await agent.converse({ sessionId: "s7", text: "slow", signal: ac.signal });
  assert.equal(r.stopReason, "cancelled");
});

test("Infinite tool loops are stopped by max iterations and finish with an honest wrap-up", async () => {
  const { tools } = echoTools();
  let i = 0;
  const { agent, bodies } = await setup((body) => (body.tools ? call("echo_tool", { message: `m${i++}` }) : say("Tóm tắt trung thực.")), tools);
  const r = await agent.converse({ sessionId: "s8", text: "loop", limits: { maxIterations: 3 } });
  assert.equal(r.stopReason, "max_iterations");
  assert.equal(r.text, "Tóm tắt trung thực.");
  assert.equal(r.toolCalls.length, 3);
  assert.equal(bodies.at(-1)!.tools, undefined);
});

test("Duplicate identical tool calls are suppressed", async () => {
  const { tools, counter } = echoTools();
  const { agent } = await setup((body) => (body.tools ? call("echo_tool", { message: "same" }) : say("dừng")), tools);
  const r = await agent.converse({ sessionId: "s9", text: "dup", limits: { maxIterations: 10 } });
  assert.equal(counter.n, 1);
  assert.equal(r.stopReason, "duplicate_loop");
});

test("Conversation history persists across calls and clearChat removes it", async () => {
  const { agent, bodies } = await setup(() => say("ok"), new ToolRuntime());
  await agent.converse({ sessionId: "s10", text: "một" });
  await agent.converse({ sessionId: "s10", text: "hai" });
  assert.equal(bodies[1]!.contents.length, 3);
  agent.clearChat("s10");
  await new Promise((r) => setTimeout(r, 20));
  await agent.converse({ sessionId: "s10", text: "ba" });
  assert.equal(bodies[2]!.contents.length, 1);
});

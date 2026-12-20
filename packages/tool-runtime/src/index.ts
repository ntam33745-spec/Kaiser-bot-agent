/**
 * @kaiser/tool-runtime
 * Centralized, allowlisted tool registry with strict argument validation,
 * permission enforcement, timeouts, retries, and zero unrestricted shell execution.
 */

import {
  assertNonEmptyString,
  resolveSafeWorkspacePath,
  type AgentRole,
  type PermissionLevel,
} from "../../shared/src/index.ts";

export interface ToolSpec {
  name: string;
  description: string;
  permissionLevel: PermissionLevel;
  timeoutMs: number;
  maxRetries: number;
  requiredArgs: string[];
  outputSummary: string;
}

export interface ToolContext {
  callerRole: AgentRole;
  grantedPermissions: Set<PermissionLevel>;
  workspaceRoot: string;
  abortSignal?: AbortSignal;
}

export interface ToolResult {
  ok: boolean;
  toolName: string;
  data?: unknown;
  error?: string;
  durationMs: number;
}

export type ToolHandler = (
  args: Record<string, unknown>,
  ctx: ToolContext,
) => Promise<unknown>;

interface RegisteredTool {
  spec: ToolSpec;
  handler: ToolHandler;
}

const PERMISSION_RANK: Record<PermissionLevel, number> = {
  read: 1,
  write: 2,
  network: 3,
  dispatch: 4,
  admin: 5,
};

export interface WorkspaceFilePort {
  read(safePath: string): Promise<string>;
  write(safePath: string, content: string): Promise<void>;
  search(query: string): Promise<string[]>;
}

export interface RuntimeDispatchPort {
  dispatchPython(payload: { scriptPath: string; args: string[] }): Promise<unknown>;
  dispatchApkBuild(payload: { repository: string; ref: string; variant: string }): Promise<unknown>;
  dispatchWorkflow(payload: { repository: string; workflow: string; inputs: Record<string, string> }): Promise<unknown>;
  readGitHubFile(payload: { repository: string; path: string; ref?: string }): Promise<unknown>;
  writeGitHubFile(payload: { repository: string; path: string; content: string; message: string }): Promise<unknown>;
}

export class ToolRuntime {
  private readonly tools = new Map<string, RegisteredTool>();

  register(spec: ToolSpec, handler: ToolHandler): void {
    if (!/^[a-z][a-z0-9_]{2,48}$/.test(spec.name)) {
      throw new Error(`Invalid tool name: "${spec.name}"`);
    }
    this.tools.set(spec.name, { spec: structuredClone(spec), handler });
  }

  listTools(): ToolSpec[] {
    return [...this.tools.values()].map((t) => structuredClone(t.spec));
  }

  hasTool(name: string): boolean {
    return this.tools.has(name);
  }

  async invoke(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const start = Date.now();
    const entry = this.tools.get(name);
    if (!entry) {
      return {
        ok: false,
        toolName: name,
        error: `Tool not registered or not allowlisted: ${name}`,
        durationMs: Date.now() - start,
      };
    }

    const requiredRank = PERMISSION_RANK[entry.spec.permissionLevel];
    const hasPerm = [...ctx.grantedPermissions].some(
      (p) => PERMISSION_RANK[p] >= requiredRank || p === entry.spec.permissionLevel,
    );
    if (!hasPerm) {
      return {
        ok: false,
        toolName: name,
        error: `Role "${ctx.callerRole}" lacks permission "${entry.spec.permissionLevel}" for tool "${name}"`,
        durationMs: Date.now() - start,
      };
    }

    for (const reqArg of entry.spec.requiredArgs) {
      if (!(reqArg in args) || args[reqArg] === undefined || args[reqArg] === null) {
        return {
          ok: false,
          toolName: name,
          error: `Missing required argument "${reqArg}" for tool "${name}"`,
          durationMs: Date.now() - start,
        };
      }
    }

    const attempts = Math.max(1, entry.spec.maxRetries + 1);
    let lastError = "Unknown tool error";

    for (let i = 0; i < attempts; i += 1) {
      if (ctx.abortSignal?.aborted) {
        return {
          ok: false,
          toolName: name,
          error: "Tool invocation cancelled",
          durationMs: Date.now() - start,
        };
      }
      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(new Error(`Tool timeout (${entry.spec.timeoutMs}ms)`)), entry.spec.timeoutMs);
          ctx.abortSignal?.addEventListener("abort", () => clearTimeout(timer), { once: true });
        });
        const data = await Promise.race([entry.handler(args, ctx), timeoutPromise]);
        return {
          ok: true,
          toolName: name,
          data,
          durationMs: Date.now() - start,
        };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    return {
      ok: false,
      toolName: name,
      error: lastError,
      durationMs: Date.now() - start,
    };
  }
}

export function registerCoreTools(
  runtime: ToolRuntime,
  ports: {
    files: WorkspaceFilePort;
    dispatch: RuntimeDispatchPort;
    loadSkill: (name: string) => unknown;
    delegateSubAgent: (role: AgentRole, instruction: string) => Promise<unknown>;
  },
): void {
  runtime.register(
    {
      name: "file_reader",
      description: "Reads a UTF-8 file strictly inside the confined workspace directory.",
      permissionLevel: "read",
      timeoutMs: 10_000,
      maxRetries: 1,
      requiredArgs: ["path"],
      outputSummary: "{ path, content }",
    },
    async (args, ctx) => {
      const safePath = resolveSafeWorkspacePath(ctx.workspaceRoot, assertNonEmptyString(args.path, "path", 512));
      const content = await ports.files.read(safePath);
      return { path: safePath, content };
    },
  );

  runtime.register(
    {
      name: "file_writer",
      description: "Writes UTF-8 content strictly inside the confined workspace directory.",
      permissionLevel: "write",
      timeoutMs: 10_000,
      maxRetries: 1,
      requiredArgs: ["path", "content"],
      outputSummary: "{ path, bytes }",
    },
    async (args, ctx) => {
      const safePath = resolveSafeWorkspacePath(ctx.workspaceRoot, assertNonEmptyString(args.path, "path", 512));
      const content = typeof args.content === "string" ? args.content : "";
      if (content.length > 512_000) throw new Error("Content exceeds 512KB write limit");
      await ports.files.write(safePath, content);
      return { path: safePath, bytes: content.length };
    },
  );

  runtime.register(
    {
      name: "file_search",
      description: "Searches workspace paths matching an allowlisted text query.",
      permissionLevel: "read",
      timeoutMs: 10_000,
      maxRetries: 0,
      requiredArgs: ["query"],
      outputSummary: "{ matches[] }",
    },
    async (args) => {
      const query = assertNonEmptyString(args.query, "query", 128);
      return { matches: await ports.files.search(query) };
    },
  );

  runtime.register(
    {
      name: "python_executor",
      description: "Dispatches an approved Python script to the isolated GitHub Actions Python Runtime.",
      permissionLevel: "dispatch",
      timeoutMs: 30_000,
      maxRetries: 1,
      requiredArgs: ["scriptPath"],
      outputSummary: "{ jobStatus, runId }",
    },
    async (args, ctx) => {
      const scriptPath = resolveSafeWorkspacePath(
        ctx.workspaceRoot,
        assertNonEmptyString(args.scriptPath, "scriptPath", 256),
      );
      if (!scriptPath.endsWith(".py")) throw new Error("Only .py scripts are permitted");
      const rawArgs = Array.isArray(args.args)
        ? args.args.filter((a): a is string => typeof a === "string").slice(0, 16)
        : [];
      return ports.dispatch.dispatchPython({ scriptPath, args: rawArgs });
    },
  );

  runtime.register(
    {
      name: "github_repo_reader",
      description: "Reads a file or tree entry from an allowlisted GitHub repository.",
      permissionLevel: "network",
      timeoutMs: 15_000,
      maxRetries: 1,
      requiredArgs: ["repository", "path"],
      outputSummary: "{ repository, path, content }",
    },
    async (args) => {
      return ports.dispatch.readGitHubFile({
        repository: assertNonEmptyString(args.repository, "repository", 128),
        path: assertNonEmptyString(args.path, "path", 512),
        ref: typeof args.ref === "string" ? args.ref : undefined,
      });
    },
  );

  runtime.register(
    {
      name: "github_repo_writer",
      description: "Commits an authorized file change to an allowlisted GitHub repository.",
      permissionLevel: "dispatch",
      timeoutMs: 20_000,
      maxRetries: 1,
      requiredArgs: ["repository", "path", "content", "message"],
      outputSummary: "{ commitSha }",
    },
    async (args) => {
      return ports.dispatch.writeGitHubFile({
        repository: assertNonEmptyString(args.repository, "repository", 128),
        path: assertNonEmptyString(args.path, "path", 512),
        content: typeof args.content === "string" ? args.content : "",
        message: assertNonEmptyString(args.message, "message", 200),
      });
    },
  );

  runtime.register(
    {
      name: "github_actions_dispatcher",
      description: "Dispatches an allowlisted GitHub Actions workflow_dispatch job.",
      permissionLevel: "dispatch",
      timeoutMs: 20_000,
      maxRetries: 1,
      requiredArgs: ["repository", "workflow"],
      outputSummary: "{ dispatched, workflow }",
    },
    async (args) => {
      const inputs: Record<string, string> = {};
      if (args.inputs && typeof args.inputs === "object") {
        for (const [k, v] of Object.entries(args.inputs as Record<string, unknown>)) {
          if (typeof v === "string") inputs[k] = v.slice(0, 512);
        }
      }
      return ports.dispatch.dispatchWorkflow({
        repository: assertNonEmptyString(args.repository, "repository", 128),
        workflow: assertNonEmptyString(args.workflow, "workflow", 128),
        inputs,
      });
    },
  );

  runtime.register(
    {
      name: "apk_builder",
      description: "Triggers the Gradle Android APK build workflow on an allowlisted repository.",
      permissionLevel: "dispatch",
      timeoutMs: 20_000,
      maxRetries: 0,
      requiredArgs: ["repository"],
      outputSummary: "{ dispatched, variant }",
    },
    async (args) => {
      const variant = args.variant === "release" ? "release" : "debug";
      return ports.dispatch.dispatchApkBuild({
        repository: assertNonEmptyString(args.repository, "repository", 128),
        ref: typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : "main",
        variant,
      });
    },
  );

  runtime.register(
    {
      name: "skill_loader",
      description: "Loads an enabled skill manifest lazily on demand.",
      permissionLevel: "read",
      timeoutMs: 5_000,
      maxRetries: 0,
      requiredArgs: ["name"],
      outputSummary: "{ skill }",
    },
    async (args) => {
      const name = assertNonEmptyString(args.name, "name", 64);
      const skill = ports.loadSkill(name);
      if (!skill) throw new Error(`Skill not found or disabled: ${name}`);
      return { skill };
    },
  );

  runtime.register(
    {
      name: "sub_agent_dispatcher",
      description: "Delegates a bounded subtask to an approved specialized sub-agent.",
      permissionLevel: "dispatch",
      timeoutMs: 60_000,
      maxRetries: 1,
      requiredArgs: ["role", "instruction"],
      outputSummary: "{ role, summary }",
    },
    async (args) => {
      const role = assertNonEmptyString(args.role, "role", 32) as AgentRole;
      const allowedRoles: AgentRole[] = [
        "architect",
        "developer",
        "debugger",
        "research",
        "tester",
        "reviewer",
      ];
      if (!allowedRoles.includes(role)) {
        throw new Error(`Unsupported sub-agent role: ${role}`);
      }
      const instruction = assertNonEmptyString(args.instruction, "instruction", 4000);
      return ports.delegateSubAgent(role, instruction);
    },
  );
}

/**
 * @kaiser/mcp-runtime
 * Model Context Protocol client registry with:
 * - HTTPS-only + SSRF-guarded server registration
 * - Tool discovery & schema validation
 * - Explicit per-tool authorization gate (never trusts external descriptions)
 * - Connection lifecycle & request timeout handling
 */

import { validateHttpsExternalUrl, type PermissionLevel } from "../../shared/src/index.ts";

export interface McpToolDescriptor {
  serverId: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  authorized: boolean;
  permissionLevel: PermissionLevel;
}

export interface McpServerConfig {
  id: string;
  name: string;
  endpointUrl: string;
  enabled: boolean;
  timeoutMs: number;
  status: "registered" | "connected" | "error" | "disabled";
  lastError: string | null;
  discoveredTools: McpToolDescriptor[];
}

export class McpRuntime {
  private readonly servers = new Map<string, McpServerConfig>();
  private readonly fetchImpl: typeof fetch;

  constructor(fetchImpl: typeof fetch = fetch) {
    this.fetchImpl = fetchImpl;
  }

  registerServer(input: {
    id: string;
    name: string;
    endpointUrl: string;
    timeoutMs?: number;
  }): McpServerConfig {
    if (!/^[a-z0-9_-]{2,48}$/.test(input.id)) {
      throw new Error("MCP server id must be 2-48 lowercase alphanumeric/underscore/hyphen chars");
    }
    const safeUrl = validateHttpsExternalUrl(input.endpointUrl);
    const cfg: McpServerConfig = {
      id: input.id,
      name: input.name.trim() || input.id,
      endpointUrl: safeUrl.toString(),
      enabled: true,
      timeoutMs: Math.min(30_000, Math.max(2_000, input.timeoutMs ?? 15_000)),
      status: "registered",
      lastError: null,
      discoveredTools: [],
    };
    this.servers.set(cfg.id, cfg);
    return structuredClone(cfg);
  }

  listServers(): McpServerConfig[] {
    return [...this.servers.values()].map((s) => structuredClone(s));
  }

  removeServer(id: string): boolean {
    return this.servers.delete(id);
  }

  authorizeTool(serverId: string, toolName: string, authorized: boolean): McpToolDescriptor {
    const server = this.servers.get(serverId);
    if (!server) throw new Error(`MCP server not found: ${serverId}`);
    const tool = server.discoveredTools.find((t) => t.name === toolName);
    if (!tool) throw new Error(`MCP tool "${toolName}" not discovered on "${serverId}"`);
    tool.authorized = authorized;
    return structuredClone(tool);
  }

  async discoverTools(serverId: string, authHeader?: string): Promise<McpToolDescriptor[]> {
    const server = this.servers.get(serverId);
    if (!server || !server.enabled) throw new Error(`MCP server unavailable: ${serverId}`);
    validateHttpsExternalUrl(server.endpointUrl);
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (authHeader) headers["Authorization"] = authHeader;
      const res = await this.fetchImpl(server.endpointUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        signal: AbortSignal.timeout(server.timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = (await res.json()) as {
        result?: {
          tools?: Array<{
            name?: string;
            description?: string;
            inputSchema?: Record<string, unknown>;
          }>;
        };
      };
      const rawTools = payload.result?.tools ?? [];
      const previouslyAuthorized = new Set(
        server.discoveredTools.filter((t) => t.authorized).map((t) => t.name),
      );
      server.discoveredTools = rawTools
        .filter((t) => typeof t.name === "string" && /^[a-zA-Z0-9_.-]{1,64}$/.test(t.name))
        .map((t) => ({
          serverId: server.id,
          name: t.name!,
          // Treat external descriptions as untrusted display text only
          description: (t.description ?? "").slice(0, 280),
          inputSchema:
            t.inputSchema && typeof t.inputSchema === "object" ? t.inputSchema : { type: "object" },
          authorized: previouslyAuthorized.has(t.name!),
          permissionLevel: "network",
        }));
      server.status = "connected";
      server.lastError = null;
      return structuredClone(server.discoveredTools);
    } catch (err) {
      server.status = "error";
      server.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  async invokeTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
    authHeader?: string,
  ): Promise<unknown> {
    const server = this.servers.get(serverId);
    if (!server || !server.enabled) throw new Error(`MCP server unavailable: ${serverId}`);
    const tool = server.discoveredTools.find((t) => t.name === toolName);
    if (!tool) throw new Error(`MCP tool not found: ${toolName}`);
    if (!tool.authorized) {
      throw new Error(
        `MCP tool "${serverId}.${toolName}" requires explicit operator authorization before execution`,
      );
    }
    const res = await this.fetchImpl(server.endpointUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(authHeader ? { Authorization: authHeader } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: Date.now(),
        method: "tools/call",
        params: { name: toolName, arguments: args },
      }),
      signal: AbortSignal.timeout(server.timeoutMs),
    });
    if (!res.ok) throw new Error(`MCP invocation failed: HTTP ${res.status}`);
    return res.json();
  }
}

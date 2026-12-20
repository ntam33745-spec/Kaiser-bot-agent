/**
 * @kaiser/subagents
 * Multi-agent orchestration runtime with 6 specialized sub-agents:
 * Architect, Developer, Debugger, Research, Tester, Reviewer.
 * Enforces independent contexts, bounded permissions, parallel fan-out, and conflict detection.
 */

import type { AgentRole, PermissionLevel, SubTask } from "../../shared/src/index.ts";

export interface SubAgentProfile {
  role: AgentRole;
  displayName: string;
  mission: string;
  permissions: PermissionLevel[];
  preferredModelAlias: "helium" | "neon" | "carbon" | "argon";
  activeTaskIds: string[];
  enabled: boolean;
}

export interface SubAgentExecutionResult {
  role: AgentRole;
  subtaskId: string;
  ok: boolean;
  summary: string;
  touchedPaths: string[];
  error?: string;
}

export const INITIAL_SUBAGENTS: SubAgentProfile[] = [
  {
    role: "architect",
    displayName: "Architect Agent",
    mission: "Analyze repository architecture, identify incomplete components, and produce DAG plans.",
    permissions: ["read", "network"],
    preferredModelAlias: "carbon",
    activeTaskIds: [],
    enabled: true,
  },
  {
    role: "developer",
    displayName: "Developer Agent",
    mission: "Implement modular production code and update repository files within scope.",
    permissions: ["read", "write", "network", "dispatch"],
    preferredModelAlias: "helium",
    activeTaskIds: [],
    enabled: true,
  },
  {
    role: "debugger",
    displayName: "Debugger Agent",
    mission: "Diagnose failures, trace root causes, and produce minimal targeted fixes.",
    permissions: ["read", "write", "dispatch"],
    preferredModelAlias: "carbon",
    activeTaskIds: [],
    enabled: true,
  },
  {
    role: "research",
    displayName: "Research Agent",
    mission: "Examine documentation, dependencies, API specs, and compatibility constraints.",
    permissions: ["read", "network"],
    preferredModelAlias: "carbon",
    activeTaskIds: [],
    enabled: true,
  },
  {
    role: "tester",
    displayName: "Tester Agent",
    mission: "Execute automated tests, runtime workflows, and record verification evidence.",
    permissions: ["read", "dispatch"],
    preferredModelAlias: "helium",
    activeTaskIds: [],
    enabled: true,
  },
  {
    role: "reviewer",
    displayName: "Reviewer Agent",
    mission: "Review changes for correctness, security boundaries, secret hygiene, and completeness.",
    permissions: ["read"],
    preferredModelAlias: "carbon",
    activeTaskIds: [],
    enabled: true,
  },
];

export class SubAgentRuntime {
  private readonly profiles = new Map<AgentRole, SubAgentProfile>();
  private readonly maxConcurrent: number;

  constructor(maxConcurrent = 3, initial: SubAgentProfile[] = INITIAL_SUBAGENTS) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
    for (const p of initial) {
      this.profiles.set(p.role, structuredClone(p));
    }
  }

  listAgents(): SubAgentProfile[] {
    return [...this.profiles.values()].map((p) => structuredClone(p));
  }

  getProfile(role: AgentRole): SubAgentProfile {
    const profile = this.profiles.get(role);
    if (!profile) throw new Error(`Unknown sub-agent role: ${role}`);
    return structuredClone(profile);
  }

  setEnabled(role: AgentRole, enabled: boolean): SubAgentProfile {
    const profile = this.profiles.get(role);
    if (!profile) throw new Error(`Unknown sub-agent role: ${role}`);
    profile.enabled = enabled;
    return structuredClone(profile);
  }

  detectFileConflicts(results: SubAgentExecutionResult[]): string[] {
    const owners = new Map<string, AgentRole[]>();
    for (const r of results) {
      for (const path of r.touchedPaths) {
        const list = owners.get(path) ?? [];
        if (!list.includes(r.role)) list.push(r.role);
        owners.set(path, list);
      }
    }
    return [...owners.entries()]
      .filter(([, roles]) => roles.length > 1)
      .map(([path, roles]) => `Conflict on "${path}" edited by ${roles.join(", ")}`);
  }

  async runBatch(
    subtasks: SubTask[],
    executor: (subtask: SubTask, profile: SubAgentProfile) => Promise<SubAgentExecutionResult>,
  ): Promise<{ results: SubAgentExecutionResult[]; conflicts: string[] }> {
    const results: SubAgentExecutionResult[] = [];
    for (let i = 0; i < subtasks.length; i += this.maxConcurrent) {
      const slice = subtasks.slice(i, i + this.maxConcurrent);
      const batchOut = await Promise.all(
        slice.map(async (subtask) => {
          const fallbackRole: AgentRole = "developer";
          const chosen = this.profiles.get(subtask.assignedAgent);
          const profile =
            chosen && chosen.enabled ? chosen : this.profiles.get(fallbackRole)!;
          profile.activeTaskIds.push(subtask.id);
          try {
            return await executor(subtask, structuredClone(profile));
          } catch (err) {
            return {
              role: profile.role,
              subtaskId: subtask.id,
              ok: false,
              summary: "Sub-agent execution threw an unhandled error",
              touchedPaths: [],
              error: err instanceof Error ? err.message : String(err),
            };
          } finally {
            profile.activeTaskIds = profile.activeTaskIds.filter((id) => id !== subtask.id);
          }
        }),
      );
      results.push(...batchOut);
    }
    return { results, conflicts: this.detectFileConflicts(results) };
  }
}

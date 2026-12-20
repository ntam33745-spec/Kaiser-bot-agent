/**
 * @kaiser/planning
 * Task Understanding + Dependency-Aware DAG Planning Runtime.
 * Converts complex engineering goals into acyclic subtask batches.
 */

import {
  createId,
  type AgentRole,
  type PriorityLevel,
  type SubTask,
} from "../../shared/src/index.ts";

export interface TaskUnderstanding {
  objective: string;
  requirements: string[];
  constraints: string[];
  relevantAreas: string[];
  requiredTools: string[];
  expectedOutput: string;
  verificationCriteria: string[];
}

export function analyzeTaskRequest(prompt: string): TaskUnderstanding {
  const lower = prompt.toLowerCase();
  const requiredTools = new Set<string>(["file_reader"]);
  const relevantAreas: string[] = [];

  if (/repo|github|inspect|analyze|recover/.test(lower)) {
    requiredTools.add("github_repo_reader");
    requiredTools.add("file_search");
    relevantAreas.push("repository-analysis");
  }
  if (/apk|android|gradle|kotlin/.test(lower)) {
    requiredTools.add("apk_builder");
    requiredTools.add("github_actions_dispatcher");
    relevantAreas.push("android-build");
  }
  if (/python|pytest|script/.test(lower)) {
    requiredTools.add("python_executor");
    relevantAreas.push("python-runtime");
  }
  if (/fix|implement|build|complete|write|create|update/.test(lower)) {
    requiredTools.add("file_writer");
    relevantAreas.push("implementation");
  }
  if (/doc|readme|report/.test(lower)) {
    requiredTools.add("file_writer");
    relevantAreas.push("documentation");
  }

  return {
    objective: prompt.trim().slice(0, 240),
    requirements: [
      "Inspect existing files and architecture before modifying code",
      "Preserve functional modules and isolate changes",
      "Verify every completed item with recorded evidence",
    ],
    constraints: [
      "Never expose API keys, tokens, or secrets",
      "No unrestricted shell execution",
      "Operate only inside allowlisted repositories and paths",
    ],
    relevantAreas: relevantAreas.length > 0 ? relevantAreas : ["general-engineering"],
    requiredTools: [...requiredTools],
    expectedOutput: "Verified implementation summary with completed, partial, and unverified items",
    verificationCriteria: [
      "All planned subtasks executed or explicitly marked partial/unverified",
      "No secret leakage detected in outputs",
      "Outputs match stated objective",
    ],
  };
}

export interface PlanDraftItem {
  key: string;
  title: string;
  description: string;
  priority: PriorityLevel;
  dependsOnKeys: string[];
  assignedAgent: AgentRole;
  expectedResult: string;
  verificationCriteria: string[];
}

export function buildSubtasksFromDraft(parentTaskId: string, draft: PlanDraftItem[]): SubTask[] {
  const keyToId = new Map<string, string>();
  for (const item of draft) {
    keyToId.set(item.key, createId("sub"));
  }
  return draft.map((item) => ({
    id: keyToId.get(item.key)!,
    parentTaskId,
    title: item.title,
    description: item.description,
    priority: item.priority,
    dependencies: item.dependsOnKeys
      .map((k) => keyToId.get(k))
      .filter((id): id is string => Boolean(id)),
    assignedAgent: item.assignedAgent,
    status: "pending",
    expectedResult: item.expectedResult,
    verificationCriteria: item.verificationCriteria,
    attempts: 0,
    maxAttempts: 2,
  }));
}

export function buildDefaultRecoveryPlan(parentTaskId: string, understanding: TaskUnderstanding): SubTask[] {
  const simpleTask =
    understanding.objective.length < 80 &&
    understanding.relevantAreas.length === 1 &&
    understanding.relevantAreas[0] === "general-engineering";

  if (simpleTask) {
    return buildSubtasksFromDraft(parentTaskId, [
      {
        key: "execute",
        title: "Execute request",
        description: understanding.objective,
        priority: "high",
        dependsOnKeys: [],
        assignedAgent: "developer",
        expectedResult: "Concise verified result addressing the request",
        verificationCriteria: ["Output addresses user objective cleanly"],
      },
    ]);
  }

  return buildSubtasksFromDraft(parentTaskId, [
    {
      key: "inspect",
      title: "Inspect project & recover state",
      description: "Examine repository structure, manifests, unfinished TODOs, and existing tests.",
      priority: "critical",
      dependsOnKeys: [],
      assignedAgent: "architect",
      expectedResult: "Structured inventory of complete, partial, and missing components",
      verificationCriteria: ["Relevant files and risks identified"],
    },
    {
      key: "research",
      title: "Verify specs & constraints",
      description: "Check dependency compatibility, permissions, and security requirements.",
      priority: "high",
      dependsOnKeys: [],
      assignedAgent: "research",
      expectedResult: "Confirmed constraint and compatibility notes",
      verificationCriteria: ["Constraints documented clearly"],
    },
    {
      key: "implement",
      title: "Implement & repair modules",
      description: `Execute core engineering work for: ${understanding.objective}`,
      priority: "critical",
      dependsOnKeys: ["inspect", "research"],
      assignedAgent: "developer",
      expectedResult: "Working modular implementation respecting architecture",
      verificationCriteria: ["Implementation summary recorded"],
    },
    {
      key: "verify",
      title: "Test & verify outputs",
      description: "Run targeted tests, inspect outputs, and separate verified vs unverified items.",
      priority: "critical",
      dependsOnKeys: ["implement"],
      assignedAgent: "tester",
      expectedResult: "Verification evidence attached to every subtask",
      verificationCriteria: ["Checks executed and recorded"],
    },
    {
      key: "review",
      title: "Security & quality review",
      description: "Verify secret redaction, access boundaries, and code quality.",
      priority: "high",
      dependsOnKeys: ["verify"],
      assignedAgent: "reviewer",
      expectedResult: "Final sign-off report with remaining caveats",
      verificationCriteria: ["No unmitigated security issues reported"],
    },
  ]);
}

/**
 * Computes topological execution waves and rejects dependency cycles.
 */
export function computeExecutionBatches(subtasks: SubTask[]): SubTask[][] {
  const byId = new Map<string, SubTask>(subtasks.map((s) => [s.id, s]));
  const remaining = new Set<string>(subtasks.map((s) => s.id));
  const resolved = new Set<string>();
  const batches: SubTask[][] = [];

  while (remaining.size > 0) {
    const ready: SubTask[] = [];
    for (const id of remaining) {
      const task = byId.get(id)!;
      const depsMet = task.dependencies.every((dep) => !byId.has(dep) || resolved.has(dep));
      if (depsMet) ready.push(task);
    }
    if (ready.length === 0) {
      throw new Error("Dependency cycle detected in task execution plan");
    }
    batches.push(ready);
    for (const t of ready) {
      remaining.delete(t.id);
      resolved.add(t.id);
    }
  }
  return batches;
}

/**
 * @kaiser/skills-runtime
 * Dynamic, lazy-loading Skills system.
 * Discovers only task-relevant skills instead of stuffing every skill into every prompt.
 */

import type { PermissionLevel } from "../../shared/src/index.ts";

export interface SkillManifest {
  name: string;
  version: string;
  description: string;
  keywords: string[];
  instructions: string;
  requiredTools: string[];
  inputSchema: Record<string, string>;
  outputSchema: Record<string, string>;
  permissions: PermissionLevel[];
  dependencies: string[];
  enabled: boolean;
}

export const BUILTIN_SKILLS: SkillManifest[] = [
  {
    name: "python-development",
    version: "1.0.0",
    description: "Write, test, refactor, and validate modular Python scripts and services.",
    keywords: ["python", "py", "pytest", "script", "pip", "fastapi"],
    instructions: "Use strict typing, isolate side effects, and run allowlisted Python tests before marking complete.",
    requiredTools: ["python_executor", "file_reader", "file_writer"],
    inputSchema: { task: "string", targetPath: "string" },
    outputSchema: { summary: "string", testPassed: "boolean" },
    permissions: ["read", "write", "dispatch"],
    dependencies: [],
    enabled: true,
  },
  {
    name: "android-development",
    version: "1.0.0",
    description: "Develop Kotlin + Jetpack Compose Android applications using Material 3 and MVVM.",
    keywords: ["android", "kotlin", "compose", "gradle", "manifest", "xml"],
    instructions: "Respect existing namespace/applicationId, handle edge-to-edge insets, and keep secrets out of source code.",
    requiredTools: ["file_reader", "file_writer", "file_search", "github_repo_reader"],
    inputSchema: { task: "string", module: "string" },
    outputSchema: { changedFiles: "string[]", verificationPlan: "string" },
    permissions: ["read", "write"],
    dependencies: ["repository-analysis"],
    enabled: true,
  },
  {
    name: "apk-build",
    version: "1.0.0",
    description: "Dispatch and monitor Gradle Android APK builds via GitHub Actions.",
    keywords: ["apk", "build", "aab", "gradle", "assembledebug", "release"],
    instructions: "Dispatch only allowlisted repositories through runtime-apk-build.yml and collect verified build artifacts.",
    requiredTools: ["apk_builder", "github_actions_dispatcher"],
    inputSchema: { repository: "string", ref: "string", variant: "string" },
    outputSchema: { runId: "string", artifactUrl: "string" },
    permissions: ["dispatch", "network"],
    dependencies: ["android-development"],
    enabled: true,
  },
  {
    name: "java-development",
    version: "1.0.0",
    description: "Maintain and modernize Java backends, libraries, and Android legacy code.",
    keywords: ["java", "maven", "spring", "jvm", "junit"],
    instructions: "Preserve API compatibility, write targeted JUnit checks, and audit null-safety.",
    requiredTools: ["file_reader", "file_writer", "file_search"],
    inputSchema: { task: "string", packageName: "string" },
    outputSchema: { summary: "string", tests: "string[]" },
    permissions: ["read", "write"],
    dependencies: [],
    enabled: true,
  },
  {
    name: "web-development",
    version: "1.0.0",
    description: "Build responsive TypeScript/HTML/CSS frontends and Cloudflare Worker APIs.",
    keywords: ["web", "html", "css", "js", "typescript", "dashboard", "pages", "worker"],
    instructions: "Keep credentials off the client, bind untrusted strings with textContent, and validate all API inputs.",
    requiredTools: ["file_reader", "file_writer", "github_repo_writer"],
    inputSchema: { task: "string", appPath: "string" },
    outputSchema: { changedFiles: "string[]", securityChecked: "boolean" },
    permissions: ["read", "write"],
    dependencies: [],
    enabled: true,
  },
  {
    name: "repository-analysis",
    version: "1.0.0",
    description: "Inspect repository layout, manifests, TODO/FIXME markers, and incomplete work.",
    keywords: ["repo", "analyze", "inspect", "recover", "unfinished", "audit", "structure"],
    instructions: "Always inspect existing files, package manifests, and tests before proposing replacements.",
    requiredTools: ["github_repo_reader", "file_search", "file_reader"],
    inputSchema: { repository: "string", focus: "string" },
    outputSchema: { incompleteItems: "string[]", reportMarkdown: "string" },
    permissions: ["read", "network"],
    dependencies: [],
    enabled: true,
  },
  {
    name: "debugging",
    version: "1.0.0",
    description: "Diagnose compiler errors, runtime exceptions, test failures, and regressions.",
    keywords: ["bug", "debug", "error", "crash", "fix", "fail", "exception", "trace"],
    instructions: "Reproduce root cause from logs before patching; verify fix with a targeted test.",
    requiredTools: ["file_reader", "file_search", "python_executor"],
    inputSchema: { errorText: "string", contextPath: "string" },
    outputSchema: { rootCause: "string", patchSummary: "string" },
    permissions: ["read", "write"],
    dependencies: ["repository-analysis"],
    enabled: true,
  },
  {
    name: "file-processing",
    version: "1.0.0",
    description: "Parse, normalize, transform, and validate workspace text/JSON/CSV/YAML files.",
    keywords: ["file", "json", "csv", "yaml", "parse", "transform", "convert"],
    instructions: "Validate all paths inside workspace boundaries and enforce size limits.",
    requiredTools: ["file_reader", "file_writer", "github_actions_dispatcher"],
    inputSchema: { path: "string", operation: "string" },
    outputSchema: { outputPath: "string", bytesProcessed: "number" },
    permissions: ["read", "write"],
    dependencies: [],
    enabled: true,
  },
  {
    name: "github-operations",
    version: "1.0.0",
    description: "Read/write repository content and dispatch allowlisted GitHub Actions workflows.",
    keywords: ["github", "git", "pr", "branch", "workflow", "actions", "commit", "push"],
    instructions: "Operate only on repositories listed in GITHUB_ALLOWED_REPOS and never commit secrets.",
    requiredTools: ["github_repo_reader", "github_repo_writer", "github_actions_dispatcher"],
    inputSchema: { repository: "string", action: "string" },
    outputSchema: { status: "string", reference: "string" },
    permissions: ["read", "write", "network", "dispatch"],
    dependencies: [],
    enabled: true,
  },
  {
    name: "documentation",
    version: "1.0.0",
    description: "Author accurate README, architecture, API, deployment, and recovery reports.",
    keywords: ["doc", "readme", "architecture", "report", "spec", "markdown", "api"],
    instructions: "Mark unverified claims clearly and keep documentation synced with implemented code.",
    requiredTools: ["file_reader", "file_writer"],
    inputSchema: { topic: "string", targetPath: "string" },
    outputSchema: { path: "string", verifiedSections: "string[]" },
    permissions: ["read", "write"],
    dependencies: [],
    enabled: true,
  },
];

export class SkillsRuntime {
  private readonly skills = new Map<string, SkillManifest>();

  constructor(initial: SkillManifest[] = BUILTIN_SKILLS) {
    for (const skill of initial) {
      this.skills.set(skill.name, structuredClone(skill));
    }
  }

  listSkills(): SkillManifest[] {
    return [...this.skills.values()].map((s) => structuredClone(s));
  }

  getSkill(name: string): SkillManifest | undefined {
    const found = this.skills.get(name);
    return found ? structuredClone(found) : undefined;
  }

  installOrUpdate(manifest: SkillManifest): SkillManifest {
    if (!manifest.name || !/^[a-z0-9-]+$/.test(manifest.name)) {
      throw new Error(`Invalid skill name: "${manifest.name}"`);
    }
    if (!manifest.version || !manifest.description) {
      throw new Error("Skill manifest must include version and description");
    }
    this.skills.set(manifest.name, structuredClone(manifest));
    return structuredClone(manifest);
  }

  setEnabled(name: string, enabled: boolean): SkillManifest {
    const existing = this.skills.get(name);
    if (!existing) throw new Error(`Skill not found: ${name}`);
    existing.enabled = enabled;
    return structuredClone(existing);
  }

  /**
   * Discovers up to `maxSkills` relevant enabled skills for a task request so
   * prompts remain compact and focused.
   */
  discoverForTask(taskText: string, maxSkills = 3): SkillManifest[] {
    const lower = taskText.toLowerCase();
    const scored = [...this.skills.values()]
      .filter((s) => s.enabled)
      .map((skill) => {
        let score = 0;
        for (const kw of skill.keywords) {
          if (lower.includes(kw)) score += kw.length >= 4 ? 2 : 1;
        }
        return { skill, score };
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score);

    const picked: SkillManifest[] = [];
    const seen = new Set<string>();
    for (const item of scored) {
      if (picked.length >= maxSkills) break;
      if (!seen.has(item.skill.name)) {
        seen.add(item.skill.name);
        picked.push(structuredClone(item.skill));
      }
      // Include explicit enabled dependencies if space permits
      for (const depName of item.skill.dependencies) {
        if (picked.length >= maxSkills) break;
        const dep = this.skills.get(depName);
        if (dep?.enabled && !seen.has(dep.name)) {
          seen.add(dep.name);
          picked.push(structuredClone(dep));
        }
      }
    }
    return picked;
  }

  formatPromptContext(skills: SkillManifest[]): string {
    if (skills.length === 0) return "";
    return skills
      .map(
        (s) =>
          `[Skill: ${s.name}@${s.version}] ${s.instructions} (Tools: ${s.requiredTools.join(", ")})`,
      )
      .join("\n");
  }
}

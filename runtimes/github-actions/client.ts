/**
 * @kaiser/runtime-github-actions
 * Dispatches allowlisted GitHub Actions workflows via workflow_dispatch,
 * queries run status, cancels runs, reads/writes authorized repo files,
 * and lists downloadable artifacts.
 */

export interface GitHubRuntimeConfig {
  token: string;
  allowedRepos: string[];
  fetchImpl?: typeof fetch;
}

const ALLOWED_WORKFLOWS = new Set([
  "runtime-python.yml",
  "runtime-apk-build.yml",
  "runtime-file-ops.yml",
  "runtime-repo-ops.yml",
  "ci.yml",
]);

export class GitHubActionsRuntimeClient {
  private readonly token: string;
  private readonly allowlist: Set<string>;
  private readonly fetchImpl: typeof fetch;

  constructor(config: GitHubRuntimeConfig) {
    this.token = config.token;
    this.allowlist = new Set(
      config.allowedRepos.map((r) => r.trim().toLowerCase()).filter(Boolean),
    );
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  private assertAllowedRepo(repository: string): void {
    const clean = repository.trim().toLowerCase();
    if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(clean)) {
      throw new Error(`Invalid repository format: ${repository}`);
    }
    if (!this.allowlist.has(clean)) {
      throw new Error(`Repository "${repository}" is not in GITHUB_ALLOWED_REPOS allowlist`);
    }
  }

  private headers(): Record<string, string> {
    if (!this.token) {
      throw new Error("GITHUB_TOKEN is not configured on the gateway");
    }
    return {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${this.token}`,
      "User-Agent": "kaiser-agent-harness/1.0",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    };
  }

  async dispatchWorkflow(params: {
    repository: string;
    workflow: string;
    ref?: string;
    inputs?: Record<string, string>;
  }): Promise<{ dispatched: boolean; repository: string; workflow: string; ref: string }> {
    this.assertAllowedRepo(params.repository);
    if (!ALLOWED_WORKFLOWS.has(params.workflow)) {
      throw new Error(`Workflow "${params.workflow}" is not allowlisted`);
    }
    const ref = params.ref?.trim() || "main";
    const url = `https://api.github.com/repos/${params.repository}/actions/workflows/${encodeURIComponent(params.workflow)}/dispatches`;
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ ref, inputs: params.inputs ?? {} }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok && res.status !== 204) {
      throw new Error(`GitHub Actions dispatch failed (HTTP ${res.status}): ${await res.text()}`);
    }
    return { dispatched: true, repository: params.repository, workflow: params.workflow, ref };
  }

  async listRuns(repository: string, perPage = 10): Promise<unknown> {
    this.assertAllowedRepo(repository);
    const url = `https://api.github.com/repos/${repository}/actions/runs?per_page=${Math.min(50, Math.max(1, perPage))}`;
    const res = await this.fetchImpl(url, {
      method: "GET",
      headers: this.headers(),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`GitHub listRuns failed (HTTP ${res.status})`);
    return res.json();
  }

  async cancelRun(repository: string, runId: number): Promise<{ cancelled: boolean; runId: number }> {
    this.assertAllowedRepo(repository);
    const url = `https://api.github.com/repos/${repository}/actions/runs/${runId}/cancel`;
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: this.headers(),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok && res.status !== 202) {
      throw new Error(`GitHub cancelRun failed (HTTP ${res.status})`);
    }
    return { cancelled: true, runId };
  }

  async listArtifacts(repository: string, runId: number): Promise<unknown> {
    this.assertAllowedRepo(repository);
    const url = `https://api.github.com/repos/${repository}/actions/runs/${runId}/artifacts`;
    const res = await this.fetchImpl(url, {
      method: "GET",
      headers: this.headers(),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`GitHub listArtifacts failed (HTTP ${res.status})`);
    return res.json();
  }

  async readFile(repository: string, path: string, ref?: string): Promise<unknown> {
    this.assertAllowedRepo(repository);
    const cleanPath = path.replace(/^\/+/, "");
    if (cleanPath.includes("..")) throw new Error("Invalid repository file path");
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    const url = `https://api.github.com/repos/${repository}/contents/${cleanPath}${query}`;
    const res = await this.fetchImpl(url, {
      method: "GET",
      headers: this.headers(),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`GitHub readFile failed (HTTP ${res.status})`);
    return res.json();
  }
}

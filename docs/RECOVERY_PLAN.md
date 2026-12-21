# RECOVERY_PLAN — Autonomous Task Recovery Protocol

## When Inheriting an Unfinished Repository
1. Run `runtime-repo-ops.yml` (`mode: audit`) to collect manifests (`package.json`, `wrangler.toml`, `build.gradle.kts`, `pyproject.toml`) and verify recovery documentation presence.
2. Run `runtime-file-ops.yml` (`operation: scan_todos`) to locate `TODO`, `FIXME`, and stubbed modules.
3. Feed findings into `KaiserAgentCore.createTask()` so `buildDefaultRecoveryPlan()` creates the 5-node DAG:
   - `inspect` (Architect Agent) & `research` (Research Agent) in parallel
   - `implement` (Developer Agent) after both complete
   - `verify` (Tester Agent) with recorded `VerificationEvidence`
   - `review` (Reviewer Agent) for security & quality sign-off
4. Persist checkpoints after every execution wave via `SessionMemoryRuntime.createCheckpoint()`.

## Crash / Restart Recovery Flow
1. Query `SessionMemoryRuntime.getRecoverableTasks()` for tasks in `running`, `paused`, `verifying`, `failed`, or `partially_completed` state.
2. Trigger `/resume <task_id>` in Telegram or `POST /api/tasks/:id/resume` from Dashboard.
3. Already `completed` subtasks are skipped; only pending/paused/failed subtasks are re-run.
4. `summarizeTaskVerification()` re-evaluates overall status strictly from evidence.

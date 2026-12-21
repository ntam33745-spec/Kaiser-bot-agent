# ARCHITECTURE — KAISER Platform

## High-Level Topology
```text
GitHub Pages (apps/dashboard)
   │  HTTPS + Authorization: Bearer <KAISER_ADMIN_TOKEN> (memory only)
   ▼
Cloudflare Workers Gateway (apps/gateway)
   ├── /webhooks/telegram  ──► X-Telegram-Bot-Api-Secret-Token + User Allowlist
   ├── /api/*              ──► Timing-safe Bearer Auth + Rate Limiter + CORS Allowlist
   ├── D1 Storage Adapter  ──► Parameterized SQLite (tasks, checkpoints, keys, prompts, memory, audit)
   ▼
KaiserAgentCore (packages/agent-core)
   ├── HarnessContext      (plugin kernel, typed event bus, swap points, disposers)
   ├── GeminiModelProvider (Helium / Angon / Carbon aliases + fallback chains)
   ├── ApiKeyRotationEngine(max 100 AES-256-GCM keys, health-aware/round-robin, project cooldown)
   ├── Planning / Execution / Verification Runtimes
   ├── SessionMemoryRuntime(5 scopes + versioned prompts + checkpoints)
   ├── SkillsRuntime       (10 built-in lazy-loaded skills)
   ├── McpRuntime          (SSRF-guarded HTTPS + explicit tool authorization)
   ├── ToolRuntime         (10 validated allowlisted tools)
   └── SubAgentRuntime     (Architect, Developer, Debugger, Research, Tester, Reviewer)
   ▼
GitHub Actions Runtimes (.github/workflows/runtime-*.yml)
   ├── Python Runtime      (runtimes/python/runner.py, isolated -I, JSON artifact)
   ├── APK Build Runtime   (Gradle assembleDebug / assembleRelease)
   ├── File Processing     (validate_json / inventory_tree / scan_todos)
   └── Repo Recovery Audit (manifest & docs audit)
```

## Security Boundaries
1. **Zero secrets in client**: `apps/dashboard` holds the admin bearer token solely in JS memory and never receives plaintext Gemini keys.
2. **Encryption at rest**: API keys are encrypted with AES-256-GCM using `KAISER_MASTER_ENCRYPTION_KEY`.
3. **Allowlist-only execution**: Repositories (`GITHUB_ALLOWED_REPOS`), Telegram users (`TELEGRAM_ALLOWED_USER_IDS`), workflows (`ALLOWED_WORKFLOWS`), and workspace paths are strictly allowlisted.
4. **Evidence-based completion**: `verifySubtaskOutput()` and `summarizeTaskVerification()` forbid marking empty or unverified work as `completed`.

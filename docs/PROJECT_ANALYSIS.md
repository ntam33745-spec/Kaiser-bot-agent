# PROJECT_ANALYSIS — `deepseek-ai/deepseek-harness` & KAISER Synthesis

## Source Repository Analyzed
- **URL**: `https://github.com/deepseek-ai/deepseek-harness` (`dsh`)
- **Core Idea**: `Agent = Model + Harness` using an **"everything is a plugin"** kernel powered by **Cordis**.

## Key Architectural Findings
1. **No Privileged Core**: Adapters, tools, session persistence, subagents, sandboxes, and UI surfaces register services, typed events, and reversible effects on a shared context.
2. **Bundles & Profiles Layering**:
   - Base bundle (`dsh-base` / `packages/bundle/base/cordis.patch.yml`) establishes defaults.
   - Surface bundles and profile patches (`cordis.patch.yml`) override entries by plugin ID at boot time.
3. **Named Swap Points**: Persistence (JSONL / SQLite), executors (local / sandboxed), shells, and subagent bridges are swappable without altering orchestration logic.

## How KAISER Implements & Extends This
| Concept | `deepseek-harness` (`dsh`) | KAISER Implementation |
|---|---|---|
| Plugin Kernel | Cordis context & effects | `HarnessContext` in `packages/shared/src/index.ts` (services, typed events, swap points, reversible disposers) |
| Layered Config | `cordis.patch.yml` over `dsh-base` | `config/harness.base.yml` + `config/profiles/cloudflare.patch.yml` & `local.patch.yml` |
| Persistence | JSONL / SQLite swap point | `MemoryStoreAdapter` swap point (`D1KaiserStore` on Cloudflare D1, `schema.postgres.sql` for Postgres, `InMemoryStoreAdapter` for tests) |
| Model Provider | Multi-adapter | `GeminiModelProvider` with 3 configurable aliases (Helium, Angon, Carbon) + fallback chains |
| Key Pool | Single/env credentials | `ApiKeyRotationEngine` supporting up to 100 AES-256-GCM encrypted keys, project-level cooldown, health-aware/round-robin |
| Remote Runtimes | Local / E2B sandboxes | GitHub Actions `workflow_dispatch` (Python, APK Build, File Ops, Repo Audit) with strict repo allowlists |
| Surfaces | Web / Headless / SDK / ACP | GitHub Pages Glassmorphism Dashboard + Telegram Bot Webhook + Authenticated REST API |

## Limitations Noted Honestly
- GitHub API credentials and Cloudflare D1 database IDs are not provisioned in this build container; all external integrations are implemented with real HTTP/SDK calls and marked unverified until the owner supplies credentials.

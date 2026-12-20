# Android APK Build Runtime

This runtime executes Gradle Android builds on-demand via `.github/workflows/runtime-apk-build.yml`.

## Guardrails
- Only repositories listed in `GITHUB_ALLOWED_REPOS` may dispatch builds.
- Builds run inside ephemeral GitHub Actions runners with an explicit 25-minute timeout.
- Arbitrary shell commands from Telegram messages are never forwarded to Gradle.
- Debug builds use standard Gradle wrapper (`./gradlew :app:assembleDebug`).
- Release signing requires repository secrets (`KEYSTORE_BASE64`, `STORE_PASSWORD`, `KEY_ALIAS`, `KEY_PASSWORD`) configured in GitHub Actions Secrets — never committed to Git.

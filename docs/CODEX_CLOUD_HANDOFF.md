# Cloud Setup & Current Code Map

> Current engineering contract: [`AGENTS.md`](../AGENTS.md) · Issue workflow: [`docs/agents/issue-workflow.md`](agents/issue-workflow.md) · Student SPA: [`docs/CLIENT_APP.md`](CLIENT_APP.md)  
> Historical October–November 2026 handoff log archived at [`docs/archive/CODEX_CLOUD_HANDOFF.md`](archive/CODEX_CLOUD_HANDOFF.md).

## 1. Repository & Production Baseline

- **Repository**: `PCcoding666/Super_Error_Log` (**PUBLIC**). Never commit secrets, invitation codes, session tokens, `.env`, `.superpowers/` local scripts, or unredacted student photos/audio.
- **Authoritative branch**: `main`. Branch short-lived `codex/issue-<n>` work from latest `origin/main` and target `main` in PRs.
- **Production entry**: `https://study.pccoding666.com/s/` (mobile browser SPA + per-student invitation login). Check the latest [GitHub Actions summary](https://github.com/PCcoding666/Super_Error_Log/actions) or `GET https://study.pccoding666.com/s/version` for live version info (`commit`, `run`, `createdAt`).
- **Auto-deploy & migration guard**: Green pushes to `main` auto-deploy via `.github/workflows/deploy.yml` ([`deploy/ci/README.md`](../deploy/ci/README.md)). PRs, tags, and other branches never deploy. Any change affecting `dist/db` or `dist/studentHost/registry.js` is rejected by migration protection and requires explicit maintainer approval and manual release.

## 2. Cloud Environment Setup & Verification

Node **24** is required. Automated `.claude/hooks/session-start.sh` mirrors the CI setup below; no real AI keys are required for synthetic tests (never copy production `.env` files into development/cloud workspaces):

```sh
node --version
NPM_CONFIG_REPLACE_REGISTRY_HOST=always npm ci
npx playwright install --with-deps chromium
SEL_AI_MODE=mock npm run verify
```

Notes:
- Install Playwright Chromium before running Vitest (`npm test`), because test fixture generation uses headless Chromium.
- `NPM_CONFIG_REPLACE_REGISTRY_HOST=always` replaces mirror registry hosts from lockfiles with official npm while preserving integrity checks.
- Student-facing UI changes (`client/`, login/register/recover/account/install/stage views) must also run `npm run verify:sel` across affected features (`.claude/skills/verify-sel/SKILL.md`).
- Gateway & upload synthetic tests:
  ```sh
  npx vitest run tests/integration/studentHost.test.ts tests/integration/studentHostReview.test.ts --no-file-parallelism
  npx playwright test tests/e2e/studentHost.spec.ts tests/e2e/photoUpload.spec.ts
  ```
- Legacy mobile web preview (`npm run web:fake`, port `3198` / control `3199`) uses a legacy single-student fixture without invitation isolation — do not run simultaneously with Playwright E2E or treat as the `/s/` gateway.

## 3. Current Code Map (`origin/main`)

| Path | Responsibility |
| --- | --- |
| `src/main.ts` | Production entrypoint (`dist/main.js`); fails hard if real AI config is missing |
| `src/studentHost/` | Per-student invitation registry, 30-day sessions, gateway proxy, per-student isolated worker spawn, admin CLI (`src/studentHost/loginView.tsx` serves login/register/recover/account) |
| `client/` | Active Ionic React v9 student SPA (`/s/`, `/s/new`, `/s/q/:id`, `/s/me`), built into `dist/client/` |
| `src/web/` | Student web JSON API (`/s/api`, `api.ts`), static SPA shell (`clientApp.ts`), legacy GET 303 redirect table (`legacyRedirects.ts`), materials router, voice/upload handlers, shared gateway CSS (`assets.ts`). Unreachable legacy SSR modules under `src/web/views/` are deprecated (#242) |
| `src/materials/` | Multi-page material session, capture, chunked upload, locate/read/verify pipeline |
| `src/explainer/` & `src/v2/explainerService.ts` | Explainer script generation (`json_schema`), TTS line synthesis, stage timeline engine |
| `src/v2/` | Background AI insights (`insightService.ts`), practice tasks, classification/review logic |
| `src/ai/` & `src/mobile/` | Model gateway, Qwen ASR (`src/ai/asr.ts`), vision extraction, and legacy capture endpoints |
| `src/bridge/recognitionToItems.ts` | Idempotent bridge from verified extraction candidates to notebook items |
| `src/db/` & `src/domain/stateMachine.ts` | Per-student SQLite schema & delayed-rework state rules |
| `src/portal/helpPortal.ts` | Public help portal at `/help/` (with redacted `/help/img/` assets) |
| `src/admin/` & `src/observability/` | Usage metrics & AI call/parse observability (`/admin/`, `aiUsage.ts`) |
| `src/server.ts` / `src/app.ts` | Legacy local demo (`npm run dev` / `npm start`); not production |
| `iOS/` | Deprecated native Swift prototype (tracked for removal in #243; archived on `ios/main`) |

Per-student data isolation uses dedicated per-student SQLite files and worker processes (`SEL_STUDENT_HOST_ENABLED=1`, `SEL_MAX_STUDENTS` default 100); never collapse isolation into a shared process gated only by query filters. See `.env.example` and [`deploy/README.md`](../deploy/README.md) for runtime environment variables.

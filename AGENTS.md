# AGENTS.md

Engineering contract for AI agents working in `PCcoding666/Super_Error_Log` (**PUBLIC** repository).

## Product & Architecture

**Product**: Student error notebook + AI error analysis/explanation (solutions, interactive figures, audio-synced explainer player) + practice (planned core pillar).  
**Stack**: TypeScript (ESM, `"type": "module"`) · Express 5 · `node:sqlite` · `sharp` · Ionic React v9 (`client/`, `setupIonicReact({ mode: 'ios' })`).

- **Authoritative branch**: `main`. Create short-lived `codex/issue-<n>` branches from latest `origin/main` and open PRs against `main`.
- **Production entry**: `src/main.ts` (`dist/main.js`) with `/s` per-student invitation gateway (`src/studentHost/`). `src/server.ts` / `src/app.ts` are the legacy local demo.
- **Active student surface**: Mobile browser `/s/` (`/s/`, `/s/new`, `/s/q/:id`, `/s/me`), authenticated via per-student invitation login, backed by `/s/api` (`src/web/api.ts`). Read `docs/CLIENT_APP.md` for SPA structure and API contracts.
- **Deprecated legacy surfaces**: `iOS/` native client (#243) and unreachable legacy SSR views under `src/web/views/` (#242; GET routes 303-redirected via `src/web/legacyRedirects.ts`) are deprecated. Do not extend them. `.ai/tasks/current/` and early manuals are historical.

## Commands

Verified against `package.json` (requires Node >= 24; see `docs/CODEX_CLOUD_HANDOFF.md` for cloud setup and code map):

- `npm run verify` — Full gate (`typecheck` + `build` + `test` + `test:e2e`). Run with `SEL_AI_MODE=mock npm run verify` before considering work done.
- `npm run typecheck` — TypeScript check for server and `client/`.
- `npm run build` — Server `tsc`, static asset copy, and Vite `client:build` into `dist/client/`.
- `npm run client:watch` / `npm run client:build` — Rebuild Ionic SPA into `dist/client/` (server reads it per request).
- `npm test` — Vitest unit and integration tests (install Playwright Chromium before running; fixture generation needs it).
- `npm run test:e2e` — Playwright E2E (legacy journeys on 3199, mobile web on 3196/3197, gateway/upload on ephemeral ports; single worker).
- `npm run verify:sel` — Local student-app visual/journey proof (`.claude/skills/verify-sel/SKILL.md`). Mandatory for any change to student-facing UI (`client/`, login/account/install/stage pages) over every entry point of each affected feature in `.claude/skills/verify-sel/features/`, linking screenshots in the PR. Does not replace `npm run verify`.
- `npm run ai:replay` / `npm run ai:regression` — AI replay and real-model regression scripts.
- `npm run web:fake` — Legacy single-student synthetic mobile preview on port 3198 (not the invitation gateway).
- `npm run dev` / `npm run demo` — Legacy local demo server (`src/server.ts`, port 3100; **not** the `/s/` production gateway).

## Hard Rules & Gotchas

- **PUBLIC repository & privacy**: `PCcoding666/Super_Error_Log` is **PUBLIC**. Never commit `data/`, `data-e2e/`, `dist/`, `test-results/`, `.superpowers/`, real student photos/audio, invitation codes, session tokens, or `.env` secrets. Never put student names, phone numbers, invitation codes, secrets, or real student content in issues, PRs, commits, or screenshots.
  - *Narrow exception* (granted by repository owner, 2026-11-17 Asia/Singapore): public help illustrations may include photographs of historical student exam papers **only** after all identity information (student name, school, phone, recovery pin, invitation codes, and similar identifiers) is redacted. Those redacted images may be committed and served via `/help/img/`. The general ban on committing real student photos or audio otherwise remains in force.
- **AI modes**: `SEL_AI_MODE` = `mock` (default) / `bailian` / `openai`. Real mode with missing configuration **fails hard — never silently degrade to mock**. Mock writes to `data/`; real writes to `data/real/`.
- **E2E proxy env vars**: Playwright config deletes all `*_PROXY` env vars because local proxies break health checks with 502. Never re-add them.
- **Crop & extraction integrity**: An AI call returning `succeeded` does **not** mean content passed. Missing, uncertain, unchecked, or stale results must never flow into confirmation, diagnosis, or printing. Editing a crop rect invalidates its prior check. See `docs/CROP_COMPLETENESS.md`.
  - *Exception (#209)*: With `SEL_INTAKE_FAST_MODE=1`, a single-page extract is one model call accepted after a code structure check and recorded as `passed` (legacy rule still applies when off and to multi-page sets).
  - *Background verification (#215)*: With `SEL_INTAKE_BACKGROUND_VERIFY=1` (and fast mode on), persisted single-page fast results are re-checked by a background locate/read/verify lane; only verified question-stem text is silently corrected (never verdicts, marks, inclusion, boxes, or classification), and students see no checking or corrected state.
- **Domain rules (do not weaken)**:
  - AI only extracts and suggests — mistake reflections must be submitted by the student (and since #213 AI does not infer mistake causes).
  - Same-day correct answers do not count as mastery (only delayed 3–7 day rework counts).
  - Parents see aggregate stats only, never questions or reflections.
  - Student photos are sent only to domestic (China) AI providers.
- **Upload & WebView compatibility**: Browser converts decodable images (including HEIC on supported Safari) to real JPEG (longest edge 4096). Preserve timeout/retry/idempotency in `client/src/lib/uploader.ts` (ported from `src/web/photoUpload.ts`) and keep `<input type="file" class="file-hit">` covering its button with real dimensions > 40px (never `display: none` or 1px JS `.click()` triggers, which fail on Xiaomi/Android WebViews). Server limits still apply.
- **No compulsory verification gate**: Current v2 flow does not require students to verify every question; low-confidence evidence is retained with original crops and warnings.
- **CI, auto-deploy & migration protection**: GitHub CI uses synthetic data/mock providers. Green pushes to `main` auto-deploy (`deploy/ci/README.md`). PRs, tags, and other branches never deploy. Changes to `dist/db` or `dist/studentHost/registry.js` are rejected by migration protection and require explicit maintainer authorization + manual release (never bypass). Production data cleanup, credential changes, and incompatible DB migrations require separate authorization. Review deployment/workflow changes carefully.

## Style & Commits

- TypeScript ESM (`"type": "module"`), `tsx` for running TS directly.
- Conventional Commits: `type(scope): summary` (e.g. `feat(api): add classification endpoint`).

## Team Roles & Issue Workflow

Collaboration runs directly on native agent frameworks (**do not use Orca; do not use Claude Code**). See `docs/agents/issue-workflow.md` for webhook payloads, secrets, label rules, and worktree cleanup commands.

| Role | Responsibility |
|---|---|
| Maintainer (`PCcoding666`) | Approve start (`开工`), confirm squash merge, authorize production writes/migrations/credentials; may also author plans |
| Antigravity (Carbon) | Author plans in GitHub issue bodies (`plan-proposed`) |
| Grok Bot | Read-only plan review (`plan-review`) & post-merge deploy / 30-min public health follow-up (`deploy`); prompt in `docs/agents/grok-bot-prompt.md` |
| DSH (local, Bailian `qwen4-max`) | Implement on `codex/issue-<n>` from `origin/main` in an isolated worktree, run verification, open PR (`Closes #<n>`) |
| Qoder / Codex automated review | Independent regression tests & cross-model PR review (must use a different model family from the implementer) |
| Antigravity (Neon) | High-risk PR final review & complex debugging/troubleshooting |

**Per-item Issue splitting**: When given a multi-item UI or feature change list, audit against `origin/main` to drop already-resolved items and open **one GitHub Issue per valid item** — never bundle multiple unrelated items into a single branch.

**Worktree discipline**: Only create temporary worktrees under `~/.codex/worktrees/Super_Error_Log/<branch>` or `/tmp/Super_Error_Log-wt/<issue>` (never flat in `~/MyProject/` or `.claude/worktrees/`). Immediately run `git worktree remove <path>` and `git worktree prune` once the PR is pushed or a task is cancelled.

1. **Propose (`plan-proposed`)**: Author goal, context, plan, non-goals, and acceptance criteria in a GitHub Issue (`.github/ISSUE_TEMPLATE/`). Grok Bot automatically reviews via webhook (`<!-- grokbot:plan-review v1 verdict=… -->`).
2. **Implement (`in-progress`)**: After maintainer replies `开工`, implement on `codex/issue-<n>` from `origin/main`, run `SEL_AI_MODE=mock npm run verify` (plus `npm run verify:sel` for student UI changes), open a PR with `Closes #<n>` separating local tests / Actions CI / production / user acceptance, and have an independent agent add regression tests.
3. **Review (`in-review`)**: Codex automated review + cross-model independent review (and Antigravity Neon final review for high-risk PRs). Fix any findings back on the PR branch.
4. **Merge (`ready-to-merge`)**: With CI green and reviews passing, squash-merge only after explicit maintainer confirmation, then track `main` CI and Grok Bot's deploy verification until explicitly succeeded or failed.

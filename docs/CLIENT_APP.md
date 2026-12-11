# Student Web App (`client/`)

Ionic React v9 (`setupIonicReact({ mode: 'ios' })`) single-page application served at `/s/`, built into `dist/client/` and shipped alongside the server.

## Overview & Product Scope

- **Product scope**: Error notebook + AI error analysis/explanation (reference answers, step-by-step solutions, interactive figures, audio-synced explainer player) + practice (planned core pillar; practice UI currently remains "coming soon" without a bottom tab bar).
- **Primary experience**: Native-iOS-style single-screen navigation with inset grouped lists/cards, swipe/batch selection, system camera/library file inputs, and translucent controls.

## Structure

| Location | Responsibility |
| --- | --- |
| `client/src/main.tsx` | Entrypoint calling `setupIonicReact({ mode: 'ios' })` |
| `client/src/App.tsx` | Four core routes (under `/s`): `/` (`HomePage` notebook), `/new` (`IntakePage`), `/q/:id` (`ItemPage` item detail), `/me` (`SettingsPage`) |
| `client/src/pages/*` | Screen components (`HomePage.tsx`, `IntakePage.tsx`, `ItemPage.tsx`, `SettingsPage.tsx`) |
| `client/src/lib/api.ts` | `/s/api` fetch wrapper; redirects to `/s/` on non-JSON responses (e.g., expired session) |
| `client/src/lib/uploader.ts` | Client upload queue: browser JPEG conversion (longest edge 4096, quality step-down under 15 MB, HEIC where supported), per-photo idempotency key, single concurrency, retry; batch photo IDs stored in `sessionStorage` |
| `client/src/components/StemText.tsx` & `src/text/stemBlocks.ts` | Renders GFM pipe tables as horizontally scrollable tables while keeping other text literal (`10.`, `-x`, `x_1`, `|x-1|` are never parsed as Markdown). Extracts plain `text_excerpt` via `questionExcerpt` |
| `client/src/components/Markdown.tsx`, `SolutionModal.tsx`, `FigureFrame.tsx` | "Correct Answer" solution sheet: lazy-loaded (~130 KB gzip) `react-markdown` + GFM + `remark-math` + KaTeX MathML-only output (no HTML, links/images stripped to text/alt, rejects `\href`). Interactive figures render inside a `sandbox="allow-scripts"` iframe served by `/s/api/items/:id/figure` |
| `client/src/explainer/*` | Lazy-loaded (~7 KB gzip) explainer player (`ExplainerPlayer.tsx`, `engine.ts`, `timeline.ts`, `scenes.ts`, `audio.ts`, `text.ts`): **no server-rendered video file**; server generates script JSON and per-line TTS audio, and the browser syncs Web Animations to the Web Audio `AudioContext` clock (`rAF` + `seek(t)`). Focused strictly on solving the current question (original problem, derivation, option walkthrough, final answer bar; no branding/mascots). Untrusted script text goes through `textContent`/DOM `<b>` and sanitized KaTeX MathML (`trust: false`) |
| `client/src/components/TextEditModal.tsx`, `VoiceButton.tsx`, `lib/voice.ts` | Direct keyboard edits for OCR text and voice remark recording (browser audio → `POST /s/voice`, max 59s) |
| `client/src/components/CaptureInput.tsx`, `CaptureDock.tsx`, `lib/captureEntry.ts`, `lib/captureSession.ts`, `lib/captureCommit.ts` | Capture entrypoints (`#111`): real `<input type="file" class="file-hit">` covering buttons (dimensions > 40px, never `display: none` or scripted `.click()`). Uses remembered `sel-capture-mode` (`single` default), persisted **only when files arrive**; mode changes go through the explicit compact chip/link opening `CaptureChoiceSheet`. Uses distinct `#home-capture-input` (empty home) vs `#camera-input` (dock) because Ionic keeps `HomePage` mounted under `/s/new`. Multi-page tray locks mode switching until finished/discarded |
| `client/src/lib/chooserWatch.ts`, `ChooserBlockedToast.tsx` | Detects Android home-screen web shells (e.g., Xiaomi) that swallow `<input type="file">` pickers within 2s and prompts user to open in mobile browser (`display: browser` in manifest) |
| `client/src/lib/report.ts`, `ErrorBoundary.tsx`, `Problem.tsx` | Client error reporting to `/s/api/client-log` (rate-limited, max 40 events/session, redacted payload + `__SEL_CLIENT_BUILD__`) and request-ID (`x-sel-request-id`) surfaced in `Problem` |
| `src/web/apiTypes.ts` | Shared TypeScript API contracts |
| `src/web/api.ts` | `/s/api` JSON router sharing gateway auth, rate limits, and grade-stage gate |
| `src/web/clientApp.ts` | Serves `dist/client/index.html` and fingerprinted assets |

### Build, Compression & Skeletons

- **Build**: `npm run build` compiles TypeScript and runs `vite build --config client/vite.config.ts` (`base: /s/app/`, output `dist/client/`). Use `npm run client:watch` during local UI iteration (server reads `index.html` per request). `npm run typecheck` checks both server and `client/`.
- **Serving & compression**: Authenticated worker serves the SPA HTML shell on `/s/`, `/s/new`, `/s/q/:id`, `/s/me`; `/s/app/assets/<file>` serves long-cached fingerprinted bundles. `vite build` precompresses `.js`/`.css`/`.svg`/`.json` > 1 KB into `.br` and `.gz` sidecars (`sendClientAsset` negotiates `Accept-Encoding`; direct `.br`/`.gz` URLs 404).
- **Skeletons**: Initial loads show `home-skeleton` / `item-skeleton` (`.sk-*` in `theme.css`) and keep stale data during refreshes.

## JSON API (`/s/api`)

| Method & Path | Purpose |
| --- | --- |
| `GET /notebook?subject&grade&chapter&tag&q` | Notebook filters (subject, grade, chapter, knowledge tag) and items grouped by Today / This Week / Earlier |
| `GET /items/:id` | Item detail: stem, original photos, student handwriting segments, grading marks, extracted reference answers, AI insight status, remark, classification |
| `GET` / `POST /items/:id/insight` `{retry?}` | Background AI reference answer, Markdown steps, interactive figure (`src/v2/insightService.ts`). Scheduled behind active intake/explainer work; cached by content fingerprint; processes items within `SEL_INSIGHT_BACKFILL_DAYS` (default 30) automatically or on demand via POST. Note (`#213`): AI does **not** infer mistake causes |
| `GET` / `POST /items/:id/explainer` `{retry?}`, `GET …/audio/:lineId` | On-demand explainer (`src/v2/explainerService.ts`, prerequisite: insight ready). Script stage `explainer` defaults to `qwen4-max` in Bailian mode (`SEL_AI_MODEL_EXPLAINER`) using strict `json_schema` (`EXPLAINER_JSON_SCHEMA`). Prioritized ahead of background insight backfill. Daily ready quota (5/day) + attempt caps (3/item/hr, 10/student/Beijing day); client polls every 4s up to 10 min |
| `GET /items/:id/figure` | Interactive figure iframe HTML (3D wireframe renderer for solid geometry; strict self-contained CSP `default-src 'none'`, `form-action 'none'`, `frame-ancestors 'self'`, `sandbox allow-scripts`) |
| `POST /items/:id/text` `{revision,target,text}` | Direct keyboard edit (`directCorrection`, no AI call) for `question` stem or observation ID (student original handwriting edits bounded to <= half length and <= 20 chars) |
| `POST /items/:id/answer-photos`, `GET …/:photoId/image`, `POST …/:photoId` `{text}`, `…/:photoId/retry`, `…/:photoId/delete` | Upload up to 3 answer photos per item (resized to 2048px longest edge) with background `answer_read` transcription & manual edit/retry/delete |
| `POST /items/:id/remark` `{text}` | Student-authored mistake reflection (max 1000 chars; empty string deletes; logs record item ID only) |
| `POST /items/discard` `{ids}` / `POST /items/:id/restore` | Batch soft-discard ("not an error") and undo restore |
| `POST /items/:id/category` `{grade,subject,chapter}` | Reclassify grade/subject/chapter |
| `GET /settings` / `POST /settings/grade` | Grade stage, invitation metadata, app build version; resolves `409 stage_required` gate |
| `GET /intake`, `POST /intake/photos/:id/select`, `…/dismiss-candidates`, `…/retry`, `…/dismiss` | Unified intake state for legacy single-photo (`/s/capture`) and multi-page materials (`/s/materials/session`, `/captures`, `/uploads`) flows |
| `POST /client-log` | Batched allow-listed browser error telemetry (max 20 items/post; bypasses stage gate) |

All endpoints return `409 stage_required` when a new student account has not selected a grade stage (`StageGate` prompts and retries).

## Migration & Routing Status

- **SPA routes**: `/` (notebook), `/new` (intake), `/q/:id` (detail), `/me` (settings), plus `StageGate` on `409 stage_required`.
- **Active server-rendered pages** (linked from SPA): `/s/` login/register/recover (`src/studentHost/loginView.tsx`), `/s/account`, `/s/install`, `/s/materials/questions/:id`.
- **Deprecated legacy SSR pages**: `src/web/legacyRedirects.ts` (`#217`) 303-redirects all legacy student GET routes (`/items`, `/items/:id*`, `/settings`, `/photos*`, `/capture`, `/materials`, `/practices`, `/practice/*`, `/choose`, `/why/*`, `/print/*`, `/record/*`, `/results/*`) to `/s/`, `/s/new`, `/s/q/:id`, or `/s/me` (preserving `HEAD /s/settings` connectivity probe and image/API routes). Physical removal of unreachable `src/web/views/` modules is tracked in `#242`.
- **Remaining gap**: Material multi-page uploads do not yet persist pending blobs in IndexedDB across tab closes (`src/web/uploadQueue.ts`); the intake UI informs users before closing.
- **E2E coverage**: `tests/e2e/app.spec.ts` (synthetic worker), `tests/e2e/appMaterials.spec.ts` (gateway + materials), `tests/e2e/explainer.spec.ts`, `tests/e2e/studentHost.spec.ts`, `tests/e2e/legacyRedirects.spec.ts`.

## UI & Styling Notes

- **Navigation & layout**: No bottom tab bar; top-right floating capsule holds view/filter controls (grid, list, select, chapter, knowledge tag — no practice status filters) and settings; bottom-left holds search; bottom-right holds capture controls; empty states also show direct capture triggers.
- **Detail screen sections**: Photo preview (zoomable) + editable stem, followed by student handwriting, grading marks, classification card (chapter + tags), "Correct Answer" (uploaded/extracted answers + AI insight card marked "AI 解答，仅供参考" + interactive figure + explainer player), and student-authored remark with voice input (auto-saves after 1s idle). AI never infers mistake causes (`#213`).
- **Dark mode CSS rule**: Ionic's iOS dark palette sets variables on `:root.ios` that override plain `:root` selectors. Dark-mode surface overrides in `client/src/theme.css` **must target `:root, :root.ios`** inside `@media (prefers-color-scheme: dark)` so cards (`#1c1c1e`) stay distinct from `#000000` page backgrounds.

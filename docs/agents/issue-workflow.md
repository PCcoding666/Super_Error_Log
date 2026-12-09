# Issue Workflow & Multi-Agent Operations

Detailed operational specification referenced by `AGENTS.md` for `PCcoding666/Super_Error_Log` (**PUBLIC** repository).

## 1. Issue Creation & Per-Item Splitting

- Templates live in `.github/ISSUE_TEMPLATE/` (bug report, feature/enhancement; blank issues allowed).
- **Privacy rule**: Never include student names, phone numbers, invitation codes, session tokens, `.env` secrets, or unredacted student photos/audio in titles, bodies, screenshots, commits, or PRs.
- **Multi-item splitting rule**: When receiving a list containing multiple independent bugs or UI/feature changes:
  1. Audit every item against current `origin/main` first and drop items already resolved or superseded.
  2. File **one separate GitHub Issue per valid item** (`plan-proposed`).
  3. Advance each Issue through steps 1 → 4 independently on its own `codex/issue-<n>` branch rather than bundling unrelated items into one PR.

## 2. Repository Labels & Automation Webhooks

Notification workflows are **read-only** with respect to labels and repository contents (they never mutate labels or execute issue bodies).

Active stage labels on GitHub:
- `plan-proposed` — Plan written in issue body; waiting for Grok Bot review and maintainer `开工`.
- `in-progress` — Maintainer approved `开工`; branch `codex/issue-<n>` is being implemented and tested.
- `in-review` — PR opened against `main`; undergoing automated and independent cross-model review.
- `ready-to-merge` — CI green and reviews passed; waiting for explicit maintainer confirmation to squash-merge.

*(Historical Chinese labels `待审查` / `待合并` remain unused in the repo; always use the four English labels above.)*

### New Issue Webhook (`.github/workflows/issue-notify.yml`)
- **Trigger**: `issues: [opened]` (skips pull requests and bot authors where `type == "Bot"` or login ends with `[bot]`).
- **Security**: `permissions: {}`, no `actions/checkout`, no third-party actions, never executes issue body.
- **Secrets**: Uses only `secrets.GROKBOT_ISSUE_WEBHOOK_URL` and `secrets.GROKBOT_ISSUE_WEBHOOK_AUTH` (full `Authorization` header value; never committed or printed). Emits `::warning::` and exits `0` if either secret is unset.
- **Payload**:
  ```json
  { "event": "issue_opened", "repo": "<owner/repo>", "number": 123, "title": "...", "url": "...", "author": "..." }
  ```
- **Grok Bot action**: Reviews the plan in the issue body (`<!-- grokbot:plan-review v1 verdict=ready|revise|discuss -->`) without writing code or inventing competing plans; if no plan is present, performs read-only fact collection (file paths, line numbers, related issues/PRs). Prompt specification: `docs/agents/grok-bot-prompt.md`.

### Post-Merge Deploy Webhook (`.github/workflows/deploy-notify.yml`)
- **Trigger**: `workflow_run` on `CI` `completed` for `push` events on this repository's `main` branch only (PRs and forks are ignored).
- **Security**: `permissions: contents:read, pull-requests:read`, no checkout, no third-party actions, uses the same two secrets.
- **Payload**:
  ```json
  { "event": "deploy", "repo": "<owner/repo>", "sha": "<40-hex>", "run_id": 1, "run_attempt": 1, "conclusion": "success", "pr_number": 123, "run_url": "..." }
  ```
- **Grok Bot action**: Read-only deploy verification and 30-minute public health check (`<!-- grokbot:deploy v1 status=healthy|degraded|failed sha=<sha> -->`) on the PR and linked issue. Never retries, rolls back, or restarts.

## 3. Worktree Path & Cleanup Discipline

- **Allowed paths**: Create isolated worktrees only under:
  - `~/.codex/worktrees/Super_Error_Log/<branch-or-issue>`
  - `/tmp/Super_Error_Log-wt/<issue>`
- **Forbidden paths**: Never create flat `~/MyProject/Super_Error_Log-*` directories in the home workspace root or leave persistent worktrees inside `.claude/worktrees/`.
- **Mandatory cleanup**: Immediately after pushing the PR branch and finishing local verification (or when a task is cancelled with no unsaved edits), remove the worktree and prune stale metadata:
  ```sh
  git worktree remove <path>
  git worktree prune
  ```

## 4. Verification, Cross-Model Review & Release Rules

- **Local verification before PR**: Run `SEL_AI_MODE=mock npm run verify`. For any student-facing UI change (`client/`, login/register/recover/account/install/stage views), also run `npm run verify:sel` across every affected feature in `.claude/skills/verify-sel/features/` and link verification screenshots in the PR.
- **PR status separation**: Every PR description must explicitly separate four distinct verification layers without conflating them:
  1. Local tests & checks (`verify`, `verify:sel`)
  2. GitHub Actions CI
  3. Production deploy status
  4. User / maintainer acceptance
- **Cross-model independence**: Independent regression tests and PR review must use a different model family from the implementation agent (e.g., DSH on Qwen implemented → Qoder/Codex cross-model review & tests; high-risk PR final review & complex troubleshooting → Antigravity Neon).
- **Migration protection**: Any diff affecting compiled `dist/db` or `dist/studentHost/registry.js` causes automated deployment to refuse (`deploy/ci/README.md`). Never bypass migration protection; require separate explicit maintainer approval and manual release procedures. PRs, git tags, and non-`main` branches never deploy.

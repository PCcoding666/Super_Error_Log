import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { aiModeDegraded } from '../../src/config.js';
import { MIN_DELAY_DAYS, statusAfterAttempt } from '../../src/domain/stateMachine.js';
import type { Completion, ItemStatus } from '../../src/domain/types.js';
import {
  auditRepoPolicy,
  checkAiAndPlaywrightRules,
  checkCiAndWorkflowGuards,
  checkClientWebViewAndCssRules,
  checkLegacyViewsFreeze,
  checkTrackedFilesAndSecrets,
} from '../../scripts/lint-policy.js';

const repoRoot = path.resolve(import.meta.dirname, '../..');

function withTempRepo(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sel-policy-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('executable repository, architecture, privacy, and domain policy', () => {
  it('passes all policy checks against the live repository', () => {
    const report = auditRepoPolicy(repoRoot);
    expect(report.findings).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it('rejects tracked runtime artifacts, .env secrets, databases, audio, unallowlisted photos, API keys, and raw phone numbers', () => {
    withTempRepo(dir => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src/leak.ts'), 'export const k = "sk-abcdefghijklmnopqrstuvwxyz123456";\nexport const tel = "13912345678";\n');
      fs.writeFileSync(path.join(dir, 'student-paper.jpg'), 'fake');
      const findings = checkTrackedFilesAndSecrets(dir, [
        'data/app.db',
        '.claude/worktrees/wt1/file.ts',
        '.env.production',
        'voice.m4a',
        'student-paper.jpg',
        'src/leak.ts',
      ]);
      const rules = findings.map(f => `${f.rule}:${f.file}`);
      expect(rules).toContain('privacy/tracked-artifacts:data/app.db');
      expect(rules).toContain('privacy/tracked-artifacts:.claude/worktrees/wt1/file.ts');
      expect(rules).toContain('privacy/tracked-artifacts:.env.production');
      expect(rules).toContain('privacy/tracked-artifacts:voice.m4a');
      expect(rules).toContain('privacy/media-allowlist:student-paper.jpg');
      expect(findings.filter(f => f.rule === 'privacy/secrets-and-pii' && f.file === 'src/leak.ts')).toHaveLength(2);
    });
  });

  it('rejects extending deprecated src/web/views or importing them from client/ or src/web/api.ts', () => {
    withTempRepo(dir => {
      fs.mkdirSync(path.join(dir, 'src/web/views'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'client/src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src/web/views/newFeature.tsx'), 'export const x = 1;');
      fs.writeFileSync(path.join(dir, 'client/src/bad.ts'), "import { x } from '../../src/web/views/items.js';\nexport { x };\n");
      fs.writeFileSync(path.join(dir, 'client/src/badDynamic.ts'), "export const load = () => import('../../src/web/views/items.js');\n");
      fs.writeFileSync(path.join(dir, 'src/web/legacyRedirects.ts'), 'export const broken = 200;');
      const findings = checkLegacyViewsFreeze(dir);
      expect(findings.map(f => f.file)).toEqual([
        'src/web/views/newFeature.tsx',
        'client/src/bad.ts',
        'client/src/badDynamic.ts',
        'src/web/legacyRedirects.ts',
      ]);
    });
  });

  it('rejects silent AI mock fallback, non-domestic endpoints, and missing Playwright proxy deletion', () => {
    withTempRepo(dir => {
      fs.mkdirSync(path.join(dir, 'src/ai'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src/config.ts'), 'export const aiModeDegraded = true;\n');
      fs.writeFileSync(path.join(dir, 'src/ai/bad.ts'), 'export const url = "https://api.openai.com/v1/chat/completions";\n');
      fs.writeFileSync(path.join(dir, 'playwright.config.ts'), 'export default {};\n');
      const findings = checkAiAndPlaywrightRules(dir);
      expect(findings.map(f => f.rule)).toContain('ai/fail-hard-no-degrade');
      expect(findings.map(f => f.rule)).toContain('ai/domestic-provider-only');
      expect(findings.map(f => f.rule)).toContain('e2e/proxy-env-sanitized');
    });
  });

  it('rejects hidden/1px/click()-driven capture file inputs and dark-mode :root overrides missing :root.ios', () => {
    withTempRepo(dir => {
      fs.mkdirSync(path.join(dir, 'client/src/components'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'client/src/lib'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'client/src/components/CaptureInput.tsx'),
        'export const C = () => { ref.current.click(); return <input type="file" hidden />; };\n',
      );
      fs.writeFileSync(path.join(dir, 'client/src/lib/uploader.ts'), 'export const MAX_UPLOAD_EDGE = 1024;\n');
      fs.writeFileSync(
        path.join(dir, 'client/src/theme.css'),
        '.file-hit { display: none; width: 1px; height: 1px; }\n@media (prefers-color-scheme: dark) {\n  :root { --ion-background-color: #000000; --ion-item-background: #1c1c1e; }\n}\n',
      );
      const findings = checkClientWebViewAndCssRules(dir);
      const rules = findings.map(f => f.rule);
      expect(rules).toContain('webview/file-hit-input');
      expect(rules).toContain('webview/uploader-limits');
      expect(rules).toContain('webview/file-hit-css');
      expect(rules).toContain('ui/dark-mode-ios-root');
    });
  });

  it('rejects weakened CI deploy gates, webhook checkouts, or removed DB/registry migration guards', () => {
    withTempRepo(dir => {
      fs.mkdirSync(path.join(dir, '.github/workflows'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'deploy/ci'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.github/workflows/ci.yml'), "if: github.event_name == 'pull_request'\n");
      fs.writeFileSync(path.join(dir, '.github/workflows/issue-notify.yml'), 'permissions: write-all\nsteps:\n  - uses: actions/checkout@v7\n');
      fs.writeFileSync(path.join(dir, 'deploy/ci/sel-ci-deploy.py'), 'print("no guard")\n');
      const findings = checkCiAndWorkflowGuards(dir);
      expect(findings.map(f => f.rule)).toEqual([
        'ci/deploy-main-only',
        'ci/webhook-isolation',
        'ci/migration-protection',
      ]);
    });
  });

  it('enforces domain invariant: aiModeDegraded is strictly false and same-day (<3d) attempts never advance mastery', () => {
    expect(aiModeDegraded).toBe(false);
    expect(MIN_DELAY_DAYS).toBeGreaterThanOrEqual(3);

    const statuses: ItemStatus[] = [
      'captured', 'needs_review', 'ready_for_reflection', 'eligible_for_review',
      'scheduled', 'packet_generated', 'attempted', 'needs_recheck',
      'temporarily_mastered', 'stably_mastered', 'archived_not_worth_review',
    ];
    const completions: Completion[] = ['independent', 'unsure', 'hint_used', 'failed', 'unfinished'];

    for (const status of statuses) {
      for (const completion of completions) {
        for (const correct of [true, false]) {
          for (const isConfirmation of [true, false]) {
            for (const delayDays of [0, 1, 2]) {
              const next = statusAfterAttempt(status, { completion, correct, delayDays, isConfirmation });
              if (status !== 'temporarily_mastered' && status !== 'stably_mastered') {
                expect(next.to).not.toBe('temporarily_mastered');
                expect(next.to).not.toBe('stably_mastered');
              }
              if (status === 'temporarily_mastered') {
                expect(next.to).not.toBe('stably_mastered');
              }
            }
          }
        }
      }
    }
  });
});

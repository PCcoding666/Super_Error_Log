import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface PolicyFinding {
  rule: string;
  file: string;
  detail: string;
}

export interface PolicyReport {
  ok: boolean;
  findings: PolicyFinding[];
}

export const FROZEN_LEGACY_WEB_VIEWS = [
  'answerText.tsx',
  'itemDetail.tsx',
  'items.tsx',
  'layout.tsx',
  'materials.tsx',
  'onlinePractice.tsx',
  'photos.tsx',
  'practice.tsx',
  'practiceDashboard.tsx',
  'practiceSubmission.tsx',
  'redoDate.tsx',
  'stage.tsx',
  'today.tsx',
] as const;

const FORBIDDEN_TRACKED_PREFIXES = [
  'data/',
  'data-e2e/',
  'dist/',
  'test-results/',
  '.superpowers/',
  '.workbuddy-ai/',
  '.claude/worktrees/',
  'artifacts/',
];

const ALLOWED_IMAGE_PREFIXES = [
  'src/portal/help-img/',
  'src/web/examples/',
  'tests/fixtures/',
  'iOS/StudentApp/Assets.xcassets/',
  'docs/quality/',
  'public/',
  'client/public/',
];

const IMAGE_EXT = /\.(?:jpg|jpeg|png|webp|heic|heif)$/i;
const FORBIDDEN_EXT = /\.(?:db|sqlite|sqlite3|wav|mp3|m4a|ogg|aac)$/i;
const ENV_SECRET_FILE = /(?:^|\/)\.env(?:\.(?!example$).+)?$/;
const SECRET_KEY_RE = /\bsk-[A-Za-z0-9_-]{20,}\b|\bAIza[0-9A-Za-z_-]{35}\b/;
const PRIVATE_KEY_RE = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/;
const CN_PHONE_RE = /(?<!\d)(1[3-9]\d{9})(?!\d)/g;
const SYNTHETIC_PHONE_RE = /^1380000\d{4}$|^1\d0{7,}$/;
const FOREIGN_AI_HOST_RE = /https?:\/\/(?:api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com)\b/i;

function listTrackedFiles(repoRoot: string, overrideFiles?: string[]): string[] {
  if (overrideFiles) return overrideFiles;
  const out = execFileSync('git', ['ls-files'], { cwd: repoRoot, encoding: 'utf8' });
  return out.split('\n').map(line => line.trim()).filter(Boolean);
}

export function checkTrackedFilesAndSecrets(repoRoot: string, trackedFiles?: string[]): PolicyFinding[] {
  const findings: PolicyFinding[] = [];
  const files = listTrackedFiles(repoRoot, trackedFiles);

  for (const rel of files) {
    if (FORBIDDEN_TRACKED_PREFIXES.some(prefix => rel.startsWith(prefix))) {
      findings.push({ rule: 'privacy/tracked-artifacts', file: rel, detail: 'forbidden runtime/build/worktree directory tracked in git' });
      continue;
    }
    if (ENV_SECRET_FILE.test(rel)) {
      findings.push({ rule: 'privacy/tracked-artifacts', file: rel, detail: 'tracked .env file is forbidden (only .env.example is allowed)' });
      continue;
    }
    if (FORBIDDEN_EXT.test(rel)) {
      findings.push({ rule: 'privacy/tracked-artifacts', file: rel, detail: 'tracked SQLite database or student audio file is forbidden' });
      continue;
    }
    if (IMAGE_EXT.test(rel) && !ALLOWED_IMAGE_PREFIXES.some(prefix => rel.startsWith(prefix))) {
      findings.push({
        rule: 'privacy/media-allowlist',
        file: rel,
        detail: `tracked image outside allowlisted redacted/synthetic directories (${ALLOWED_IMAGE_PREFIXES.join(', ')})`,
      });
      continue;
    }
    if (
      rel.startsWith('tests/') ||
      rel.startsWith('fixtures/') ||
      rel.startsWith('iOS/Tests/') ||
      rel.startsWith('iOS/UITests/') ||
      rel === 'package-lock.json' ||
      rel === 'scripts/lint-policy.ts'
    ) {
      continue;
    }
    const full = path.join(repoRoot, rel);
    if (!fs.existsSync(full) || IMAGE_EXT.test(rel) || /\.(?:pdf|woff2?|ttf|ico)$/i.test(rel)) continue;
    let text: string;
    try {
      const stat = fs.statSync(full);
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
      text = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    if (SECRET_KEY_RE.test(text) || PRIVATE_KEY_RE.test(text)) {
      findings.push({ rule: 'privacy/secrets-and-pii', file: rel, detail: 'potential API secret key or private key detected' });
    }
    for (const match of text.matchAll(CN_PHONE_RE)) {
      const phone = match[1]!;
      if (!SYNTHETIC_PHONE_RE.test(phone)) {
        findings.push({ rule: 'privacy/secrets-and-pii', file: rel, detail: `unredacted 11-digit mobile number detected (${phone.slice(0, 3)}****${phone.slice(-4)})` });
      }
    }
  }
  return findings;
}

function walkTsFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walkTsFiles(full));
    else if (/\.(?:ts|tsx)$/.test(entry.name)) results.push(full);
  }
  return results;
}

export function checkLegacyViewsFreeze(repoRoot: string): PolicyFinding[] {
  const findings: PolicyFinding[] = [];
  const viewsDir = path.join(repoRoot, 'src/web/views');
  if (fs.existsSync(viewsDir)) {
    const allowed = new Set<string>(FROZEN_LEGACY_WEB_VIEWS);
    for (const name of fs.readdirSync(viewsDir)) {
      if (!allowed.has(name)) {
        findings.push({
          rule: 'architecture/legacy-views-frozen',
          file: `src/web/views/${name}`,
          detail: 'src/web/views/ is deprecated (#242); do not add new SSR view files — build student UI in client/',
        });
      }
    }
  }

  const activeSurfaces = [
    ...walkTsFiles(path.join(repoRoot, 'client/src')),
    path.join(repoRoot, 'src/web/api.ts'),
    path.join(repoRoot, 'src/web/apiTypes.ts'),
  ].filter(file => fs.existsSync(file));

  for (const full of activeSurfaces) {
    const rel = path.relative(repoRoot, full);
    const text = fs.readFileSync(full, 'utf8');
    // 审查 #333：动态 import('…views…') 同样算引用 deprecated SSR views，堵住 lazy 绕过。
    const viewSpec = /from\s+['"]([^'"]*\/web\/views\/[^'"]+|\.\/views\/[^'"]+|\.\.\/views\/[^'"]+)['"]/g;
    const dynamicViewSpec = /import\s*\(\s*['"]([^'"]*\/web\/views\/[^'"]+|\.\/views\/[^'"]+|\.\.\/views\/[^'"]+)['"]/g;
    const viewImports = [...text.matchAll(viewSpec), ...text.matchAll(dynamicViewSpec)].map(m => m[1]!);
    const forbidden = rel === 'src/web/api.ts'
      ? viewImports.filter(spec => spec !== './views/materials.js')
      : viewImports;
    if (forbidden.length > 0) {
      findings.push({
        rule: 'architecture/legacy-views-frozen',
        file: rel,
        detail: `active SPA/JSON API module must not import deprecated SSR views (${forbidden.join(', ')})`,
      });
    }
  }

  const redirectsFile = path.join(repoRoot, 'src/web/legacyRedirects.ts');
  if (!fs.existsSync(redirectsFile)) {
    findings.push({ rule: 'architecture/legacy-views-frozen', file: 'src/web/legacyRedirects.ts', detail: 'legacyRedirects.ts is missing' });
  } else {
    const text = fs.readFileSync(redirectsFile, 'utf8');
    if (!/\b303\b/.test(text) || !text.includes('/items') || !text.includes('/photos')) {
      findings.push({ rule: 'architecture/legacy-views-frozen', file: 'src/web/legacyRedirects.ts', detail: '303 redirect table for legacy student GET routes was weakened' });
    }
  }
  return findings;
}

export function checkAiAndPlaywrightRules(repoRoot: string): PolicyFinding[] {
  const findings: PolicyFinding[] = [];

  const configPath = path.join(repoRoot, 'src/config.ts');
  if (fs.existsSync(configPath)) {
    const cfg = fs.readFileSync(configPath, 'utf8');
    if (!/export\s+const\s+aiModeDegraded(?:\s*:\s*false)?\s*=\s*false\b/.test(cfg)) {
      findings.push({ rule: 'ai/fail-hard-no-degrade', file: 'src/config.ts', detail: 'aiModeDegraded must remain strictly false (never silently degrade real AI mode to mock)' });
    }
    if (!cfg.includes("'data/real'")) {
      findings.push({ rule: 'ai/fail-hard-no-degrade', file: 'src/config.ts', detail: 'real AI mode must keep isolated data/real default directory' });
    }
  }

  for (const full of walkTsFiles(path.join(repoRoot, 'src'))) {
    const rel = path.relative(repoRoot, full);
    const text = fs.readFileSync(full, 'utf8');
    if (FOREIGN_AI_HOST_RE.test(text)) {
      findings.push({
        rule: 'ai/domestic-provider-only',
        file: rel,
        detail: 'hardcoded non-domestic AI endpoint in src/; student photos/content must route only to configured domestic providers',
      });
    }
  }

  const pwPath = path.join(repoRoot, 'playwright.config.ts');
  if (fs.existsSync(pwPath)) {
    const pw = fs.readFileSync(pwPath, 'utf8');
    for (const envKey of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NODE_USE_ENV_PROXY']) {
      if (!pw.includes(envKey) || !/delete\s+process\.env\[/.test(pw)) {
        findings.push({
          rule: 'e2e/proxy-env-sanitized',
          file: 'playwright.config.ts',
          detail: `playwright.config.ts must delete ${envKey} so local proxies do not break localhost health checks with 502`,
        });
        break;
      }
    }
  }
  return findings;
}

export function checkClientWebViewAndCssRules(repoRoot: string): PolicyFinding[] {
  const findings: PolicyFinding[] = [];

  for (const rel of ['client/src/components/CaptureInput.tsx', 'client/src/components/CaptureDock.tsx']) {
    const full = path.join(repoRoot, rel);
    if (!fs.existsSync(full)) continue;
    const text = fs.readFileSync(full, 'utf8');
    const fileInputs = [...text.matchAll(/<input\b[\s\S]*?\/>/g)].map(match => match[0]).filter(tag => /type=["']file["']/.test(tag));
    for (const tag of fileInputs) {
      if (!/className=["'][^"']*\bfile-hit\b[^"']*["']/.test(tag)) {
        findings.push({ rule: 'webview/file-hit-input', file: rel, detail: 'capture <input type="file"> must keep className="file-hit" covering its button' });
      }
      if (/\bhidden\b|display\s*:\s*['"]none['"]/.test(tag)) {
        findings.push({ rule: 'webview/file-hit-input', file: rel, detail: 'capture <input type="file"> must never be hidden or display:none (fails on Android/Xiaomi WebViews)' });
      }
    }
    if (/\.click\(\)/.test(text)) {
      findings.push({ rule: 'webview/file-hit-input', file: rel, detail: 'programmatic .click() on capture file inputs is forbidden on mobile WebViews' });
    }
  }

  const uploaderPath = path.join(repoRoot, 'client/src/lib/uploader.ts');
  if (fs.existsSync(uploaderPath)) {
    const up = fs.readFileSync(uploaderPath, 'utf8');
    if (!/MAX_UPLOAD_EDGE\s*=\s*4096\b/.test(up) || !/MAX_UPLOAD_BYTES\s*=\s*15\s*\*\s*1024\s*\*\s*1024\b/.test(up)) {
      findings.push({ rule: 'webview/uploader-limits', file: 'client/src/lib/uploader.ts', detail: 'uploader must preserve 4096px longest-edge normalization and 15 MiB limit' });
    }
    if (!up.includes('UploadFlightGuard') || !up.includes('decideUploadRetry')) {
      findings.push({ rule: 'webview/uploader-limits', file: 'client/src/lib/uploader.ts', detail: 'uploader must preserve single-flight idempotency and retry backoff' });
    }
  }

  const cssPath = path.join(repoRoot, 'client/src/theme.css');
  if (fs.existsSync(cssPath)) {
    const css = fs.readFileSync(cssPath, 'utf8');
    const fileHitMatch = css.match(/\.file-hit\s*\{([^}]*)\}/);
    if (!fileHitMatch) {
      findings.push({ rule: 'webview/file-hit-css', file: 'client/src/theme.css', detail: '.file-hit CSS rule is missing' });
    } else {
      const body = fileHitMatch[1]!;
      if (/display\s*:\s*none|visibility\s*:\s*hidden|pointer-events\s*:\s*none|\bclip-path\b|\bclip\s*:|:\s*1px\b/i.test(body)) {
        findings.push({ rule: 'webview/file-hit-css', file: 'client/src/theme.css', detail: '.file-hit must not use display:none, visibility:hidden, pointer-events:none, clip, or 1px sizing' });
      }
      if (!/width\s*:\s*100%/.test(body) || !/height\s*:\s*100%/.test(body)) {
        findings.push({ rule: 'webview/file-hit-css', file: 'client/src/theme.css', detail: '.file-hit must cover 100% width and height of its >40px trigger' });
      }
    }

    for (const darkBlock of css.matchAll(/@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)\s*\{([\s\S]*?\n\})/g)) {
      const block = darkBlock[1]!;
      for (const ruleMatch of block.matchAll(/([^{};]+)\{([^}]*)\}/g)) {
        const selector = ruleMatch[1]!.trim();
        const decls = ruleMatch[2]!;
        if ((decls.includes('--ion-background-color:') || decls.includes('--ion-item-background:')) && selector.includes(':root')) {
          const targetsRootWithoutElement = selector
            .split(',')
            .map(part => part.trim())
            .some(part => part === ':root');
          const targetsIosRoot = selector
            .split(',')
            .map(part => part.trim())
            .some(part => part === ':root.ios');
          if (targetsRootWithoutElement && !targetsIosRoot) {
            findings.push({
              rule: 'ui/dark-mode-ios-root',
              file: 'client/src/theme.css',
              detail: 'dark-mode :root surface overrides must target `:root, :root.ios` so Ionic iOS palette does not override card backgrounds',
            });
          }
          const bg = decls.match(/--ion-background-color\s*:\s*([^;]+);/)?.[1]?.trim();
          const itemBg = decls.match(/--ion-item-background\s*:\s*([^;]+);/)?.[1]?.trim();
          if (targetsIosRoot && bg && itemBg && bg.toLowerCase() === itemBg.toLowerCase()) {
            findings.push({
              rule: 'ui/dark-mode-ios-root',
              file: 'client/src/theme.css',
              detail: 'dark-mode :root.ios --ion-item-background must remain distinct from --ion-background-color',
            });
          }
        }
      }
    }
  }

  return findings;
}

export function checkCiAndWorkflowGuards(repoRoot: string): PolicyFinding[] {
  const findings: PolicyFinding[] = [];

  const ciPath = path.join(repoRoot, '.github/workflows/ci.yml');
  if (fs.existsSync(ciPath)) {
    const ci = fs.readFileSync(ciPath, 'utf8');
    if (!ci.includes("github.event_name == 'push'") || !ci.includes("github.ref == 'refs/heads/main'")) {
      findings.push({ rule: 'ci/deploy-main-only', file: '.github/workflows/ci.yml', detail: 'production deploy job must stay gated on push to refs/heads/main' });
    }
  }

  const issueNotifyPath = path.join(repoRoot, '.github/workflows/issue-notify.yml');
  if (fs.existsSync(issueNotifyPath)) {
    const wf = fs.readFileSync(issueNotifyPath, 'utf8');
    if (/uses:\s*actions\/checkout/i.test(wf) || !/permissions:\s*\{\s*\}/.test(wf)) {
      findings.push({ rule: 'ci/webhook-isolation', file: '.github/workflows/issue-notify.yml', detail: 'issue-notify.yml must keep empty permissions: {} and never checkout repo code' });
    }
  }

  const deployPyPath = path.join(repoRoot, 'deploy/ci/sel-ci-deploy.py');
  if (fs.existsSync(deployPyPath)) {
    const py = fs.readFileSync(deployPyPath, 'utf8');
    if (!py.includes('dist/db') || !py.includes('dist/studentHost/registry.js')) {
      findings.push({
        rule: 'ci/migration-protection',
        file: 'deploy/ci/sel-ci-deploy.py',
        detail: 'migration protection on dist/db and dist/studentHost/registry.js must never be removed or bypassed',
      });
    }
  }

  return findings;
}

export function auditRepoPolicy(repoRoot: string, options?: { trackedFiles?: string[] }): PolicyReport {
  const findings: PolicyFinding[] = [
    ...checkTrackedFilesAndSecrets(repoRoot, options?.trackedFiles),
    ...checkLegacyViewsFreeze(repoRoot),
    ...checkAiAndPlaywrightRules(repoRoot),
    ...checkClientWebViewAndCssRules(repoRoot),
    ...checkCiAndWorkflowGuards(repoRoot),
  ];
  return { ok: findings.length === 0, findings };
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const report = auditRepoPolicy(root);
  if (!report.ok) {
    process.stderr.write(`Repository policy check failed (${report.findings.length} violation(s)):\n`);
    for (const f of report.findings) {
      process.stderr.write(`  - [${f.rule}] ${f.file}: ${f.detail}\n`);
    }
    process.exit(1);
  }
  process.stdout.write('Repository policy checks passed.\n');
}

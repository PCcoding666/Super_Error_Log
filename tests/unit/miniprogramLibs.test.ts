import { describe, expect, it } from 'vitest';
import {
  buildTimeline,
  estimateLineDurations,
  evaluateExplainerFrame,
} from '../../miniprogram/src/lib/explainerTimeline.js';
import {
  finishButtonLabel,
  finishPlanCount,
  intakeFinishPlan,
  orderCandidates,
  shouldPreselect,
  showsVerdictGroups,
  verdictGroups,
} from '../../miniprogram/src/lib/intakeLogic.js';
import { extractInvitationCode, formatInvitationCode, normalizeInvitationCodeInput } from '../../miniprogram/src/lib/inviteCode.js';
import { formatInlinePlain, latexToReadable, parseMarkdownBlocks, parseStemBlocks } from '../../miniprogram/src/lib/markdownMath.js';
import { computeSolidProjection, formatVertexName } from '../../miniprogram/src/lib/solidProjection.js';
import type { ExplainerScript } from '../../miniprogram/src/lib/types.js';

describe('miniprogram 纯逻辑库', () => {
  it('inviteCode：支持裸码、大小写/空格/短横线归一化与二维码链接提取', () => {
    expect(normalizeInvitationCodeInput(' abcd-efgh-jk12 ')).toBe('ABCDEFGHJK12');
    expect(normalizeInvitationCodeInput('INVALID_I_O')).toBeNull();
    expect(formatInvitationCode('ABCDEFGHJK12')).toBe('ABCD-EFGH-JK12');
    expect(extractInvitationCode('https://study.pccoding666.com/s/?code=abcd-efgh-jk12')).toBe('ABCD-EFGH-JK12');
    expect(extractInvitationCode('https://study.pccoding666.com/s/login?foo=1&code=abcd%20efgh%20jk12')).toBe('ABCD-EFGH-JK12');
    expect(extractInvitationCode('https://example.com/no-code')).toBeNull();
  });

  it('markdownMath：题干表格解析、LaTeX 转可读 Unicode 数学与安全 Markdown', () => {
    const stem = parseStemBlocks('看表答题：\n| x | y |\n| --- | --- |\n| 1 | 2 |\n求 $x+y$');
    expect(stem).toHaveLength(3);
    expect(stem[0]).toEqual({ kind: 'text', text: '看表答题：' });
    expect(stem[1]).toMatchObject({ kind: 'table', head: ['x', 'y'], rows: [['1', '2']] });
    expect(stem[2]).toEqual({ kind: 'text', text: '求 $x+y$' });

    expect(latexToReadable('\\frac{a+b}{2} + \\sqrt{x^2+1} \\leq \\pi')).toBe('(a+b)/2 + √(x²+1) ≤ π');
    expect(latexToReadable('\\frac{1}{2\\times3}')).toBe('1/(2×3)');
    expect(latexToReadable('\\frac{1}{2\\times 3}')).toBe('1/(2× 3)');
    expect(latexToReadable('\\frac{1}{2x}')).toBe('1/(2x)');
    expect(latexToReadable('\\frac{1}{(a+b)(c+d)}')).toBe('1/((a+b)(c+d))');
    expect(latexToReadable('\\frac{x}{a_1}')).toBe('x/a₁');
    expect(latexToReadable('\\frac{1}{\\sqrt{2}}')).toBe('1/√2');
    expect(latexToReadable('\\frac{3}{2}^2')).toBe('(3/2)²');
    expect(latexToReadable('\\left(\\frac{3}{2}\\right)^2')).toBe('(3/2)²');
    expect(latexToReadable('2\\frac{1}{3}')).toBe('2 1/3');
    expect(latexToReadable('-2\\frac{1}{3}')).toBe('-2 1/3');
    expect(latexToReadable('2\\frac{1}{3}x')).toBe('(2 1/3)x');
    expect(latexToReadable('\\frac{1}{2}\\frac{3}{4}')).toBe('(1/2)(3/4)');
    expect(latexToReadable('\\frac{1}{2}x')).toBe('(1/2)x');
    expect(latexToReadable('2\\frac{\\sqrt{3}}{3}')).toBe('2(√3/3)');
    expect(formatInlinePlain('$2\\frac{1}{3}$ 与 $\\frac{1}{2}\\frac{3}{4}$')).toBe('2 1/3 与 (1/2)(3/4)');
    expect(latexToReadable('0.\\overline{3}')).toBe('0.3\u0305');
    expect(latexToReadable('\\vec{a} + \\overrightarrow{AB}')).toBe('a\u20d7 + \\overrightarrow{AB}');
    expect(latexToReadable('30^\\circ')).toBe('30°');
    expect(formatInlinePlain('答案是 **$x_1 = \\frac{1}{2}$**')).toBe('答案是 x₁ = 1/2');

    const blocks = parseMarkdownBlocks('## 解析\n- 第一步：设 $x^2=4$\n$$\nx = \\pm 2\n$$');
    expect(blocks.map(b => b.kind)).toEqual(['heading', 'list_item', 'math_block']);
    expect(parseMarkdownBlocks('- \n1. \n# \n> \n正常段落').map(b => b.kind)).toEqual(['paragraph']);
    expect(parseMarkdownBlocks('#hashtag\n-5')).toHaveLength(1);
  });

  it('solidProjection：3D 坐标归一化、远近虚实线判定与下标格式化', () => {
    expect(formatVertexName('A1')).toBe('A₁');
    expect(formatVertexName('P')).toBe('P');
    const proj = computeSolidProjection({
      kind: 'solid',
      points: { A1: [0, 0, 0], B1: [2, 0, 0], C1: [0, 2, 0], P: [0, 0, 2] },
      edges: [['A1', 'B1'], ['B1', 'C1'], ['P', 'A1']],
      highlights: [{ from: 'P', to: 'A1', label: 'h' }],
      faces: [['A1', 'B1', 'C1']],
      caption: '四面体',
    });
    expect(proj.vertices).toHaveLength(4);
    expect(proj.vertices.find(v => v.name === 'A1')?.label).toBe('A₁');
    expect(proj.edges).toHaveLength(3);
    expect(proj.highlights[0]?.label).toBe('h');
    expect(proj.faces).toHaveLength(1);
  });

  it('explainerTimeline：估算句长、建时间轴并逐帧求值', () => {
    const script: ExplainerScript = {
      version: 1,
      title: '测试题',
      answer: '$x=2$',
      lines: [
        { id: 'a1', say: '先看原题条件。', sub: '先看**原题**条件。' },
        { id: 'b1', say: '移项得 x 等于 2。', sub: '移项得 $x=2$。' },
      ],
      scenes: [
        { type: 'question', from: 'a1', stem: '解方程 $x-2=0$' },
        { type: 'steps', from: 'b1', rows: [{ tex: 'x = 2', at: { line: 'b1' } }], result: { text: 'x=2', at: { line: 'b1', word: '等于' } } },
      ],
    };
    const durations = estimateLineDurations(script);
    expect(durations).toHaveLength(2);
    const tl = buildTimeline(script, durations);
    expect(tl.total).toBeGreaterThan(3);

    const frameStart = evaluateExplainerFrame(script, tl, 0.5);
    expect(frameStart.scene?.type).toBe('question');
    expect(frameStart.showAnswerBar).toBe(false);

    const frameEnd = evaluateExplainerFrame(script, tl, tl.lines[1]!.start + 0.1);
    expect(frameEnd.scene?.type).toBe('steps');
    expect(frameEnd.showAnswerBar).toBe(true);
    expect(frameEnd.answerText).toBe('x=2');
  });

  it('intakeLogic：候选排序、错题分组与提交计划', () => {
    const candidates = [
      { id: 'q1:1', verdict: 'right' as const, preselected: true },
      { id: 'q2:1', verdict: 'wrong' as const, preselected: true },
      { id: 'q3:1', verdict: 'confirm' as const, preselected: false },
    ];
    const ordered = orderCandidates(candidates);
    expect(ordered.map(r => r.candidate.id)).toEqual(['q2:1', 'q1:1', 'q3:1']);
    expect(shouldPreselect(candidates[0]!, false)).toBe(false);
    expect(shouldPreselect(candidates[1]!, false)).toBe(true);
    expect(shouldPreselect(candidates[1]!, true)).toBe(false);

    const vg = verdictGroups(candidates);
    expect(showsVerdictGroups(vg)).toBe(true);
    expect(vg.wrong).toHaveLength(1);
    expect(vg.other).toHaveLength(2);

    const plan = intakeFinishPlan({ p1: ['q2:1'] }, [{ id: 'p1', candidates }]);
    expect(finishPlanCount(plan)).toBe(1);
    expect(finishButtonLabel(1)).toBe('加入 1 道并完成');
    expect(finishButtonLabel(0)).toBe('完成');
  });

  it('auth + uploader + mediaCache：退出或切换账号立即清空托盘/中止上传/防跨号串传，且记录主动退出标志', async () => {
    const storage = new Map<string, string>();
    const uploadedAuthHeaders: string[] = [];
    const compressedWidths: Array<number | undefined> = [];
    const relaunchedUrls: string[] = [];
    let abortedCount = 0;
    let pendingUploadComplete: ((tokenUsed: string) => void) | null = null;
    let pendingStale401: (() => void) | null = null;

    (globalThis as Record<string, unknown>).wx = {
      getStorageSync: (k: string) => storage.get(k) ?? '',
      setStorageSync: (k: string, v: string) => { storage.set(k, String(v)); },
      removeStorageSync: (k: string) => { storage.delete(k); },
      reLaunch: (opts: { url: string; complete?: () => void }) => {
        relaunchedUrls.push(opts.url);
        opts.complete?.();
      },
      getFileSystemManager: () => ({
        getFileInfo: ({ success }: { success: (r: { size: number }) => void }) => success({ size: 1024 }),
      }),
      getImageInfo: ({ src, success }: { src: string; success: (r: { width: number; height: number }) => void }) =>
        success(src.includes('tall_portrait') ? { width: 3000, height: 6000 } : { width: 800, height: 600 }),
      compressImage: ({ compressedWidth, success }: { compressedWidth?: number; success: (r: { tempFilePath: string }) => void }) => {
        compressedWidths.push(compressedWidth);
        success({ tempFilePath: 'wxfile://compressed.jpg' });
      },
      request: (opts: { url: string; header?: Record<string, string>; success?: (r: { statusCode: number; data: unknown }) => void }) => {
        if (opts.url.endsWith('/api/settings')) {
          pendingStale401 = () => opts.success?.({ statusCode: 401, data: { error: { code: 'unauthorized' } } });
          return;
        }
        if (opts.url.endsWith('/api/upload')) {
          opts.success?.({ statusCode: 200, data: { mode: 'legacy' } });
          return;
        }
        opts.success?.({ statusCode: 200, data: { ok: true } });
      },
      uploadFile: (opts: {
        header?: Record<string, string>;
        success?: (r: { statusCode: number; data: string }) => void;
      }) => {
        const authHeader = opts.header?.authorization ?? '';
        pendingUploadComplete = () => {
          uploadedAuthHeaders.push(authHeader);
          opts.success?.({ statusCode: 200, data: JSON.stringify({ ok: true, jobId: 'job_a' }) });
        };
        return {
          abort: () => { abortedCount += 1; },
          onProgressUpdate: () => undefined,
        };
      },
      downloadFile: (opts: { success?: (r: { statusCode: number; tempFilePath: string }) => void }) => {
        opts.success?.({ statusCode: 200, tempFilePath: 'wxfile://tmp/img1.jpg' });
      },
    };

    try {
      const loadMpLib = (name: string) =>
        import(/* @vite-ignore */ new URL(`../../miniprogram/src/lib/${name}.ts`, import.meta.url).href);
      const auth = await loadMpLib('auth') as {
        getToken: () => string;
        saveSession: (s: { token: string; serviceId: string; expiresAt: string; wechatBound?: boolean }) => void;
        logout: () => Promise<void>;
        isExplicitLogout: () => boolean;
      };
      const apiMod = await loadMpLib('api') as {
        api: { settings: () => Promise<unknown> };
      };
      const up = await loadMpLib('uploader') as {
        prepareUploadImage: (filePath: string) => Promise<string>;
        captureSession: { pages: unknown[]; add: (f: Array<{ filePath: string }>) => number };
        uploader: { entries: Array<{ sessionToken: string }>; batchIds: string[]; add: (p: string[]) => void };
      };
      const media = await loadMpLib('mediaCache') as {
        fetchProtectedMedia: (p: string) => Promise<string>;
        getCachedMedia: (p: string) => string | null;
      };

      const future = new Date(Date.now() + 86400_000).toISOString();
      auth.saveSession({ token: 'tok_student_a', serviceId: 'svc_a', expiresAt: future, wechatBound: true });
      expect(auth.isExplicitLogout()).toBe(false);

      // 竖版大图（3000x6000）按最长边 4096 等比计算目标宽度（2048），而非放大到宽 4096
      expect(await up.prepareUploadImage('wxfile://tall_portrait.png')).toBe('wxfile://compressed.jpg');
      expect(compressedWidths).toEqual([2048]);

      // 缓存媒体 + 托盘暂存 + 入队两张照片（第一张进入上传中，第二张排队中）
      await media.fetchProtectedMedia('/s/img/item/1');
      expect(media.getCachedMedia('/s/img/item/1')).toBe('wxfile://tmp/img1.jpg');
      up.captureSession.add([{ filePath: 'wxfile://staged_a.jpg' }]);
      expect(up.captureSession.pages).toHaveLength(1);

      up.uploader.add(['wxfile://photo_a1.jpg', 'wxfile://photo_a2.jpg']);
      expect(up.uploader.entries).toHaveLength(2);
      expect(up.uploader.entries[0]?.sessionToken).toBe('tok_student_a');

      // 等待第一张进入 uploadFile
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(pendingUploadComplete).toBeTypeOf('function');

      // 学生 A 发起一个未决 API 请求，随后退出并切到学生 B
      const staleReq = apiMod.api.settings().catch(() => 'rejected_401');
      expect(pendingStale401).toBeTypeOf('function');

      // 学生 A 主动退出登录
      await auth.logout();
      expect(auth.isExplicitLogout()).toBe(true);
      expect(abortedCount).toBe(1);
      expect(up.captureSession.pages).toHaveLength(0);
      expect(up.uploader.entries).toHaveLength(0);
      expect(media.getCachedMedia('/s/img/item/1')).toBeNull();

      // 紧接着学生 B 登录；即使旧上传底层回调与旧 401 响应滞后到达，也不得污染或登出学生 B
      auth.saveSession({ token: 'tok_student_b', serviceId: 'svc_b', expiresAt: future });
      expect(auth.isExplicitLogout()).toBe(false);
      pendingUploadComplete!('late');
      pendingStale401!();
      expect(await staleReq).toBe('rejected_401');
      expect(auth.getToken()).toBe('tok_student_b');
      expect(relaunchedUrls).toEqual([]);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(up.uploader.batchIds).toHaveLength(0);
      expect(up.uploader.entries).toHaveLength(0);
      // 唯一发出的那次请求头也是旧的 tok_student_a，绝不会用 tok_student_b 发学生 A 的第二张照片
      expect(uploadedAuthHeaders).toEqual(['Bearer tok_student_a']);
    } finally {
      delete (globalThis as Record<string, unknown>).wx;
    }
  });
});

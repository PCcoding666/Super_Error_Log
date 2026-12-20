/**
 * 讲解视频（issue #206 part 2）端到端：合成服务器（mock AI / mock 配音）+ 真实云端装配。
 * - 生成 → 播放 → 字幕先出现第一句再出现另一句 → 暂停冻结 → 关闭；成功后当天额度减一。
 * - 脚本里的不可信文本只能按字面渲染：不产生 <img>/<a>，不弹 alert，KaTeX \href 不出链接。
 * - 详情页各状态（none/queued/generating/ready/failed/unavailable/limit）的 UI。
 * 不连真实模型、不读 .env 与 data/。
 */
import crypto from 'node:crypto';
import path from 'node:path';
import net from 'node:net';
import sharp from 'sharp';
import { fork } from 'node:child_process';
import { expect, test as baseTest, type APIRequestContext, type Page } from '@playwright/test';

type ExplainerServer = { WEB: string; CONTROL: string };
async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}
const test = baseTest.extend<{ explainerServer: ExplainerServer }>({
  explainerServer: async ({}, use) => {
    const port = await freePort(); let control = await freePort();
    while (control === port) control = await freePort();
    const WEB = `http://127.0.0.1:${port}`, CONTROL = `http://127.0.0.1:${control}`;
    const child = fork(path.resolve('tests/e2e/webClientServer.ts'), [], {
      execArgv: ['--import', 'tsx'],
      env: { ...process.env, SEL_WEB_E2E_PORT: String(port), SEL_WEB_E2E_CONTROL_PORT: String(control), SEL_AI_MODE: 'mock' },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let errors = ''; child.stderr?.on('data', chunk => { errors += String(chunk); });
    try {
      await expect.poll(async () => {
        if (child.exitCode !== null) throw new Error(`Explainer fixture exited: ${errors}`);
        try { return (await fetch(`${WEB}/s/manifest.webmanifest`)).ok; } catch { return false; }
      }, { timeout: 20000 }).toBe(true);
      await use({ WEB, CONTROL });
    } finally {
      if (child.exitCode === null) await new Promise<void>(resolve => {
        const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
        child.once('exit', () => { clearTimeout(timer); resolve(); }); child.kill('SIGTERM');
      });
    }
  },
});

async function notebookIds(page: Page, web: string): Promise<string[]> {
  const res = await page.request.get(`${web}/s/api/notebook`, { headers: { accept: 'application/json' } });
  expect(res.status()).toBe(200);
  const data = await res.json() as { groups: Array<{ items: Array<{ id: string }> }> };
  return data.groups.flatMap(group => group.items.map(item => item.id));
}
/** 配对 → 上传偏红合成照片（3 道自动精读题）→ 返回这 3 道题的 id。 */
async function pairAndUpload(page: Page, request: APIRequestContext, { WEB, CONTROL }: ExplainerServer): Promise<string[]> {
  const { link } = await (await request.get(`${CONTROL}/pairing-link`)).json() as { link: string };
  await page.goto(link.replace('https://study.pccoding666.com', WEB));
  await page.getByTestId('next-step-primary').click();
  const before = new Set(await notebookIds(page, WEB));
  const rows = [0, 1, 2].map(i => `<g transform="translate(100 ${100 + i * 420})"><text y="35" font-size="38">${i + 1}) ${i + 1}x + 3 = ${(i + 1) * 2 + 3}</text><text x="120" y="130" font-size="38" fill="#374151">x = ${i + 3}</text><path d="M420 95 l35 45 m0 -45 l-35 45" stroke="#ae2932" stroke-width="6"/><text x="150" y="220" font-size="34" fill="#ae2932">Correction: x = 2</text></g>`).join('');
  const photo = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1350"><rect width="100%" height="100%" fill="white"/><g font-family="sans-serif"><text x="20" y="30" font-size="18">Synthetic ${crypto.randomBytes(4).toString('hex')}</text>${rows}</g></svg>`)).jpeg().toBuffer();
  const upload = await page.request.post(`${WEB}/s/capture`, { headers: { origin: WEB, accept: 'application/json' }, multipart: { key: crypto.randomUUID(), photo: { name: 'synthetic-explainer.jpg', mimeType: 'image/jpeg', buffer: photo } } });
  expect(upload.status()).toBe(200);
  let ids: string[] = [];
  await expect(async () => {
    ids = (await notebookIds(page, WEB)).filter(value => !before.has(value));
    expect(ids).toHaveLength(3);
  }).toPass({ timeout: 30000 });
  return ids;
}
const seenCaps = (page: Page) => page.evaluate(() => (window as unknown as { __seenCaps?: string[] }).__seenCaps ?? []);

test('生成 → 播放 → 字幕 → 暂停冻结 → 关闭；成功后当天额度减一', async ({ page, request, explainerServer: { WEB, CONTROL } }) => {
  const ids = await pairAndUpload(page, request, { WEB, CONTROL });
  await page.goto(`${WEB}/s/q/${ids[0]}`);
  await expect(page.getByTestId('item-answer')).toContainText('AI 解答，仅供参考', { timeout: 30000 });
  await expect(page.getByTestId('explainer-generate')).toBeVisible();
  await expect(page.getByTestId('explainer-status')).toHaveText('今天还能生成 5 条');

  await page.getByTestId('explainer-generate').click();
  await expect(page.getByTestId('explainer-status')).toContainText(/正在写讲解稿…|正在配音…/);
  await expect(page.getByTestId('explainer-play')).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId('explainer-status')).toHaveText('AI 讲解，仅供参考');

  // 打开播放器，等配音解码完（toggle 可用）。
  await page.getByTestId('explainer-play').click();
  await expect(page.getByTestId('explainer-player')).toBeVisible();
  await expect(page.getByTestId('explainer-toggle')).toBeEnabled({ timeout: 15000 });

  // #331 按小问的 diagram 覆盖：parts 里声明要图的小问，都有 part 指向它的 diagram 场景；
  // diagram 场景的 part 都是声明过的 label；播放器里 diagram 标题标明小问。
  const scriptJson = await (await page.request.get(`${WEB}/s/api/items/${ids[0]}/explainer`, { headers: { accept: 'application/json' } })).json() as
    { state: string; script: { parts?: Array<{ label: string; diagram: boolean }>; scenes: Array<{ type: string; part?: string }> } };
  expect(scriptJson.state).toBe('ready');
  const parts = scriptJson.script.parts ?? [];
  expect(parts.length, '脚本必须声明小问划分 parts').toBeGreaterThan(0);
  const diagramScenes = scriptJson.script.scenes.filter(scene => scene.type === 'diagram');
  for (const part of parts.filter(entry => entry.diagram)) {
    expect(diagramScenes.some(scene => scene.part === part.label), `小问「${part.label}」声明需要图示，却没有 part 指向它的 diagram 场景`).toBe(true);
  }
  for (const scene of diagramScenes) {
    expect(parts.some(entry => entry.label === scene.part), `diagram 场景的 part「${scene.part}」未在 parts 里声明`).toBe(true);
  }
  await expect(page.locator('.xp-stage .diagram-scene .g-title').first()).toContainText('(1)');

  // 1080×1920 的舞台要整体缩进视口（弹层内容晚于挂载进 DOM，曾经没缩放、只露出左上角）。
  const stageBox = (await page.locator('.xp-stage').boundingBox())!;
  const viewBox = (await page.getByTestId('explainer-stage-tap').boundingBox())!;
  expect(stageBox.width).toBeLessThanOrEqual(viewBox.width + 1);
  expect(stageBox.height).toBeLessThanOrEqual(viewBox.height + 1);
  expect(Math.max(stageBox.width / viewBox.width, stageBox.height / viewBox.height)).toBeGreaterThan(0.95);
  expect(Math.abs(stageBox.width / stageBox.height - 1080 / 1920)).toBeLessThan(0.01);

  // 字幕窗口很短（mock 配音去静音后每句约 0.03s）：在页面里用 rAF 收集出现过的字幕，而不是轮询文本。
  await page.evaluate(() => {
    const w = window as unknown as { __seenCaps: string[] };
    w.__seenCaps = [];
    const tick = (): void => {
      document.querySelectorAll('.xp-stage .cap').forEach(el => {
        if (parseFloat(getComputedStyle(el).opacity) > 0.5) {
          const text = el.textContent ?? '';
          if (!w.__seenCaps.includes(text)) w.__seenCaps.push(text);
        }
      });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  // 只讲解题：没有「想三秒」倒计时、没有小挑战、没有「3 天后」结尾；最后亮出的是答案条。
  expect(await page.locator('.xp-stage .countdown, .xp-stage .challenge, .xp-stage .cal-row, .xp-stage .write').count()).toBe(0);
  await expect(page.locator('.xp-stage .sticky em')).toHaveText('答案');
  // 没开始播时舞台中间有播放提示，播起来就消失；iOS 静音模式下点播放会切到 playback 会话。
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'audioSession', {
      configurable: true,
      value: { type: 'ambient' },
    });
  });
  await expect(page.getByTestId('explainer-start-cue')).toBeVisible();
  await page.getByTestId('explainer-toggle').click(); // 播放
  expect(await page.evaluate(() => (navigator as unknown as { audioSession?: { type?: string } }).audioSession?.type)).toBe('playback');
  await expect(page.getByTestId('explainer-start-cue')).toBeHidden();
  await expect.poll(() => seenCaps(page), { timeout: 15000 }).toContain('求未知数，条件在题干里');
  await expect.poll(() => seenCaps(page), { timeout: 15000 }).toContain('一个数加 2 等于 6');

  // 暂停：时间标签冻结。
  await page.getByTestId('explainer-toggle').click(); // 暂停
  const frozen = await page.getByTestId('explainer-time').textContent();
  await page.waitForTimeout(1200);
  expect(await page.getByTestId('explainer-time').textContent()).toBe(frozen);

  // 切到后台（切 App、锁屏，iOS 会挂起音频）：马上暂停、停在中途，舞台重新出现播放提示；回来后点播放接着播。
  await page.getByTestId('explainer-replay').click(); // 从头播（mock 讲解全长约 5 秒）
  await expect(page.getByTestId('explainer-start-cue')).toBeHidden();
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(page.getByTestId('explainer-start-cue')).toBeVisible({ timeout: 1000 });
  await expect(page.getByTestId('explainer-toggle')).toHaveAttribute('aria-label', '播放');
  const [at, total] = (await page.getByTestId('explainer-time').textContent())!.split(' / ');
  expect(at).not.toBe(total); // 是暂停在中途，不是已经播完
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.getByTestId('explainer-toggle').click(); // 接着播
  await expect(page.getByTestId('explainer-start-cue')).toBeHidden();
  await page.getByTestId('explainer-toggle').click(); // 暂停

  // 关闭：回到详情页，播放按钮还在，且恢复原来的音频会话（不影响同页「按一下说」录音）。
  await page.getByTestId('explainer-close').click();
  await expect(page.getByTestId('explainer-player')).toBeHidden();
  expect(await page.evaluate(() => (navigator as unknown as { audioSession?: { type?: string } }).audioSession?.type)).toBe('ambient');
  await expect(page.getByTestId('explainer-play')).toBeVisible();

  // 另一道题：当天额度已减一。
  await page.goto(`${WEB}/s/q/${ids[1]}`);
  await expect(page.getByTestId('item-answer')).toContainText('AI 解答，仅供参考', { timeout: 30000 });
  await expect(page.getByTestId('explainer-status')).toHaveText('今天还能生成 4 条');
});

test('先接续学生的步骤再按需揭示理由，交互等待、重播与连续切换共用一份讲解', async ({ page, request, explainerServer: { WEB, CONTROL } }) => {
  const [id] = await pairAndUpload(page, request, { WEB, CONTROL });
  const endpoint = `/s/api/items/${id}`;
  await expect.poll(async () => (await (await page.request.get(WEB + endpoint + '/insight')).json()).state, { timeout: 30000 }).toBe('ready');
  const step = { part: '第（2）问', start: '已得出顶点坐标。', question: '能把这个点代入哪个式子？', why: '顶点也在抛物线上，坐标满足解析式。' };
  await page.route(url => url.pathname === endpoint, async route => {
    const response = await route.fetch();
    const item = await response.json();
    item.insight.nextSteps = [step];
    await route.fulfill({ response, json: item });
  });
  let generations = 0;
  await page.route(url => url.pathname === endpoint + '/explainer', async route => {
    if (route.request().method() === 'POST') generations++;
    const response = await route.fetch();
    const data = await response.json();
    if (data.state === 'ready') {
      Object.assign(data.script.lines[0], { sub: step.question, say: step.question, hint: '看顶点和图像的关系。' });
      Object.assign(data.script.lines[2], { sub: '哪个量还不知道？', say: '哪个量还不知道？', hint: '看区间端点。' });
    }
    await route.fulfill({ response, json: data });
  });
  await page.goto(WEB + '/s/q/' + id);
  await page.getByTestId('item-guide').click();
  const modal = page.getByTestId('solution-sheet');
  await expect(modal.getByText(step.start)).toBeVisible();
  await expect(modal.getByText(step.question)).toBeVisible();
  await expect(modal.getByText(step.why)).toBeHidden();
  await expect(page.getByTestId('solution-answer')).toHaveCount(0);
  await modal.getByText('为什么这样想？').click();
  await expect(modal.getByText(step.why)).toBeVisible();
  await modal.getByText('查看完整推导和答案').click();
  await expect(page.getByTestId('solution-steps')).toBeVisible();
  await expect(page.getByTestId('solution-answer')).toBeVisible();
  await page.getByTestId('solution-close').click();
  await page.getByTestId('explainer-generate').click();
  await page.getByTestId('explainer-play').click({ timeout: 30000 });
  const continuous = page.getByRole('button', { name: '连续讲解' });
  await expect(continuous).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: '交互模式' }).click();
  await page.getByTestId('explainer-toggle').click();
  const hint = page.getByRole('button', { name: '看提示', exact: true });
  const scrubber = page.getByTestId('explainer-scrubber');
  await expect(hint).toBeVisible();
  await expect(page.getByText('看顶点和图像的关系。')).toBeHidden();
  const first = await scrubber.inputValue();
  await page.waitForTimeout(850);
  expect(await scrubber.inputValue()).toBe(first);
  await hint.click();
  await expect(page.getByText('看顶点和图像的关系。')).toBeVisible();
  await page.getByRole('button', { name: '重听问题' }).click();
  await expect(hint).toBeVisible();
  expect(await scrubber.inputValue()).toBe(first);
  await page.getByRole('button', { name: '继续讲解' }).click();
  await expect(hint).toBeVisible();
  expect(Number(await scrubber.inputValue())).toBeGreaterThan(Number(first));
  // 极短的合成配音也必须停在一条清晰的提问字幕上，不能把上句渐隐的半帧冻在问题后面。
  await expect.poll(() => page.locator('.xp-stage .cap').evaluateAll(captions => captions
    .map(node => ({ text: node.textContent, opacity: Number(getComputedStyle(node).opacity) }))
    .filter(caption => caption.opacity > 0.01))).toEqual([{ text: '哪个量还不知道？', opacity: 1 }]);
  await hint.click();
  await expect(page.getByText('看区间端点。')).toBeVisible();
  // 等待时往回拖，旧提示应消失；重新播到第一处依然要停下。
  await scrubber.fill('0');
  await expect(page.getByTestId('explainer-start-cue')).toBeVisible();
  await expect(page.getByText('看区间端点。')).toBeHidden();
  await page.getByTestId('explainer-toggle').click();
  await expect(hint).toBeVisible();
  expect(await scrubber.inputValue()).toBe(first);
  await page.getByTestId('explainer-replay').click();
  await expect(hint).toBeVisible();
  expect(await scrubber.inputValue()).toBe(first);
  await continuous.click();
  await expect(hint).toBeHidden();
  await expect.poll(async () => Number(await scrubber.inputValue())).toBeGreaterThan(Number(first) + 1.5);
  await page.getByTestId('explainer-close').click();
  await expect(page.getByTestId('explainer-player')).toBeHidden();
  await page.getByTestId('explainer-play').click();
  await expect(continuous).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('explainer-start-cue')).toBeVisible();
  expect(generations).toBe(1);
});

test('脚本里的不可信文本按字面渲染：无 img / 无链接 / 不弹框', async ({ page, request, explainerServer: { WEB, CONTROL } }) => {
  const ids = await pairAndUpload(page, request, { WEB, CONTROL });
  const id = ids[0]!;
  await expect.poll(async () => (await (await page.request.get(`${WEB}/s/api/items/${id}/insight`)).json()).state, { timeout: 30000 }).toBe('ready');
  await page.request.post(`${WEB}/s/api/items/${id}/explainer`, { headers: { origin: WEB } });
  let ready: { state: string; script: { scenes: Array<Record<string, unknown>>; lines: Array<Record<string, unknown>> }; audio: unknown[]; remainingToday: number; warnings: string[] } | null = null;
  await expect.poll(async () => {
    const json = await (await page.request.get(`${WEB}/s/api/items/${id}/explainer`)).json();
    if (json.state === 'ready') ready = json;
    return json.state;
  }, { timeout: 30000 }).toBe('ready');

  // 往脚本里塞攻击载荷：题干 / 选项 / 字幕里的 HTML，步骤公式里的 \href。保留 line id，真实配音 URL 仍可用。
  const evil = '<img src=x onerror=alert(1)>';
  const script = ready!.script;
  const question = script.scenes.find(scene => scene.type === 'question')!;
  question.stem = `${question.stem ?? ''}${evil}`;
  question.options = [{ label: 'A', text: evil }];
  const steps = script.scenes.find(scene => scene.type === 'steps')!;
  (steps.rows as Array<Record<string, unknown>>)[0]!.tex = '\\href{javascript:alert(1)}{x}';
  script.lines[0]!.sub = evil;
  // 字幕里的公式（$…$）用 KaTeX 排，不露出 $；公式里的 \href 也不能变成链接。
  script.lines[1]!.sub = '读图：$U=1\\text{ V}$ 时 $I_乙=0.4\\text{ A}$';
  script.lines[2]!.sub = `${evil}$\\href{javascript:alert(1)}{x}$`;

  const dialogs: string[] = [];
  page.on('dialog', dialog => { dialogs.push(dialog.message()); void dialog.dismiss(); });
  const pageErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(String(error)));
  await page.route(url => url.pathname === `/s/api/items/${id}/explainer`, route =>
    route.request().method() === 'GET' ? route.fulfill({ json: ready }) : route.continue());

  await page.goto(`${WEB}/s/q/${id}`);
  await expect(page.getByTestId('explainer-play')).toBeVisible({ timeout: 15000 });
  await page.getByTestId('explainer-play').click();
  await expect(page.locator('.xp-stage .qcard')).toBeVisible({ timeout: 15000 });
  // 给动画/公式一点渲染时间。
  await page.waitForTimeout(500);

  expect(await page.locator('.xp-stage img').count()).toBe(0);
  expect(await page.locator('.xp-stage a').count()).toBe(0);
  await expect(page.locator('.xp-stage .qcard')).toContainText(evil);
  await expect(page.locator('.xp-stage .opts li span').first()).toContainText(evil);
  const caps = page.locator('.xp-stage .cap');
  await expect(caps.nth(0)).toContainText(evil);
  expect(await caps.nth(1).locator('.xp-katex').count()).toBe(2);
  const plainCaption = await caps.nth(1).evaluate(cap => {
    const copy = cap.cloneNode(true) as HTMLElement;
    copy.querySelectorAll('.xp-katex').forEach(node => node.remove());
    return copy.textContent;
  });
  expect(plainCaption).toBe('读图： 时 ');
  // 公式整个留在同一个不断行的小段里（只在标点处换行）。
  expect(await caps.nth(1).locator('i.nw').count()).toBe(2);
  await expect(caps.nth(2)).toContainText(evil);
  expect(dialogs).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('详情页讲解块各状态的 UI', async ({ page, request, explainerServer: { WEB, CONTROL } }) => {
  const ids = await pairAndUpload(page, request, { WEB, CONTROL });
  const id = ids[0]!;
  let routed: Record<string, unknown> = { state: 'none', remainingToday: 5 };
  await page.route(url => url.pathname === `/s/api/items/${id}/explainer`, route =>
    route.request().method() === 'GET' ? route.fulfill({ json: routed }) : route.continue());
  const show = async (state: Record<string, unknown>): Promise<void> => {
    routed = state;
    await page.goto(`${WEB}/s/q/${id}`);
    await expect(page.getByTestId('item-explainer')).toBeVisible({ timeout: 15000 });
  };

  await show({ state: 'none', remainingToday: 3 });
  await expect(page.getByTestId('explainer-generate')).toBeVisible();
  await expect(page.getByTestId('explainer-status')).toHaveText('今天还能生成 3 条');

  await show({ state: 'queued', stage: 'script', remainingToday: 5 });
  await expect(page.getByTestId('explainer-status')).toHaveText('正在写讲解稿…');
  await expect(page.getByTestId('explainer-generate')).toHaveCount(0);

  await show({ state: 'generating', stage: 'voice', remainingToday: 5 });
  await expect(page.getByTestId('explainer-status')).toHaveText('正在配音…');

  await show({ state: 'failed', message: 'AI 写的脚本没通过校验，没有生成。', retryable: true, remainingToday: 5 });
  await expect(page.getByTestId('explainer-status')).toHaveText('AI 写的脚本没通过校验，没有生成。');
  await expect(page.getByTestId('explainer-retry')).toBeVisible();

  await show({ state: 'failed', message: '这道题这一小时试得太多了，过一会儿再试。', retryable: false, remainingToday: 5 });
  await expect(page.getByTestId('explainer-status')).toHaveText('这道题这一小时试得太多了，过一会儿再试。');
  await expect(page.getByTestId('explainer-retry')).toHaveCount(0);

  await show({ state: 'limit', remainingToday: 0, message: '今天的 5 条讲解视频用完了，明天再来。' });
  await expect(page.getByTestId('explainer-status')).toHaveText('今天的 5 条讲解视频用完了，明天再来。');
  await expect(page.getByTestId('explainer-generate')).toHaveCount(0);

  await show({ state: 'unavailable', message: '当前 AI 模式不支持讲解视频。' });
  await expect(page.getByTestId('explainer-status')).toHaveText('当前 AI 模式不支持讲解视频。');
  await expect(page.getByTestId('explainer-generate')).toHaveCount(0);

  await show({ state: 'ready', script: { version: 1, title: 't', answer: 'x', lines: [], scenes: [] }, audio: [], remainingToday: 4, warnings: ['识别出的题目文字可能有错，讲解以照片为准。'] });
  await expect(page.getByTestId('explainer-play')).toBeVisible();
  await expect(page.getByTestId('explainer-status')).toHaveText('AI 讲解，仅供参考');
  await expect(page.getByTestId('item-explainer')).toContainText('识别出的题目文字可能有错，讲解以照片为准。');
});

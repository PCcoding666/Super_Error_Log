import { expect, test as base, type Locator, type Page } from '@playwright/test';
import sharp from 'sharp';
import type { ItemDetailResponse, ItemImage } from '../../src/web/apiTypes.js';
import { materialGateway, type MaterialGateway } from '../helpers/materialGateway.js';

const RECOGNIZED = '合成题干：因式分解 x² − 1。';
const REVISION = 271;
const DETAIL = /\/s\/api\/items\/[^/]+$/;
const TEXT = /\/s\/api\/items\/[^/]+\/text$/;
const IMAGE = /\/s\/(?:materials\/assets\/synthetic-344-[^/]+\/image|img\/item\/[^/?]+)(?:\?|$)/;
const PAGES = ['shared-z', 'question-a'].map((name): ItemImage => {
  const fullUrl = `/s/materials/assets/synthetic-344-${name}/image`;
  return { fullUrl, url: `${fullUrl}?s=big`, title: '原图' };
});

const test = base.extend<{ gateway: MaterialGateway }>({
  gateway: async ({}, use) => {
    const gateway = await materialGateway();
    try { await use(gateway); } finally { await gateway.close(); }
  },
});
test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });

async function jpeg(background: string): Promise<Buffer> {
  return sharp({ create: { width: 240, height: 320, channels: 3, background } }).jpeg().toBuffer();
}

async function fileItems(page: Page, gateway: MaterialGateway, count: number): Promise<void> {
  await page.goto(gateway.base + '/s/');
  await page.getByLabel('12 位邀请码').fill(gateway.codes[0]!);
  await page.getByRole('button', { name: '进入我的错题本' }).click();
  await page.getByRole('button', { name: '初中', exact: true }).click();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
  await page.locator('#home-capture-input').setInputFiles({ name: 'synthetic.jpg', mimeType: 'image/jpeg', buffer: await jpeg('#dde8ee') });
  await expect(page).toHaveURL(/\/s\/new$/);
  const photo = page.locator('section.intake-photo');
  await expect(photo.getByTestId('pick-candidate')).toHaveCount(count, { timeout: 30_000 });
  await photo.getByTestId('pick-page').click();
  await photo.getByTestId('pick-submit').click();
  await expect(page.locator('section.intake-photo[data-state="done"]')).toHaveCount(1, { timeout: 30_000 });
  await page.getByTestId('intake-done').click();
  await expect(page.getByTestId('item-card')).toHaveCount(count);
}

async function fileOneItem(page: Page, gateway: MaterialGateway): Promise<string> {
  await fileItems(page, gateway, 1);
  await page.getByTestId('item-card').click();
  await expect(page.getByTestId('question-text')).toContainText(RECOGNIZED);
  return new URL(page.url()).pathname.split('/').at(-1)!;
}

async function routeDetail(page: Page, update: (data: ItemDetailResponse) => void): Promise<void> {
  await page.route(DETAIL, async route => {
    const response = await route.fetch();
    const data = await response.json() as ItemDetailResponse;
    data.questionText = RECOGNIZED;
    data.revision = REVISION;
    data.images = PAGES;
    data.editable = true;
    update(data);
    await route.fulfill({ response, json: data });
  });
}

async function trackImages(page: Page, shouldFail: (url: URL) => boolean = () => false): Promise<string[]> {
  const seen: string[] = [];
  const [crop, shared, question] = await Promise.all([jpeg('#f1cfac'), jpeg('#dae8f4'), jpeg('#ddedcd')]);
  await page.route(IMAGE, async route => {
    const url = new URL(route.request().url());
    seen.push(url.pathname + url.search);
    if (shouldFail(url)) return route.fulfill({ status: 404, body: 'Synthetic missing image' });
    const body = url.pathname === PAGES[0]!.fullUrl ? shared : url.pathname === PAGES[1]!.fullUrl ? question : crop;
    await route.fulfill({ contentType: 'image/jpeg', body });
  });
  return seen;
}

const editor = (page: Page) => page.getByTestId('text-edit').filter({ visible: true });
const inputOf = (page: Page) => editor(page).getByTestId('text-edit-input').locator('textarea:not(.cloned-input)');
const toggleOf = (page: Page) => editor(page).getByTestId('question-compare-toggle');
const photoOf = (page: Page) => editor(page).getByTestId('compare-photo');

async function openEditor(page: Page, entry: 'stem' | 'more'): Promise<void> {
  if (entry === 'stem') await page.getByTestId('stem-edit').click();
  else {
    await page.getByTestId('item-more').click();
    await page.getByText('改题目文字', { exact: true }).click();
  }
  await expect(editor(page)).toBeVisible();
}

async function expectImage(container: Locator, src: string): Promise<void> {
  const img = container.locator('img');
  await expect(img).toHaveAttribute('src', src);
  await expect(img).toBeVisible();
  await expect.poll(() => img.evaluate(node => (node as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
}

async function cancelEditor(page: Page): Promise<void> {
  await editor(page).getByRole('button', { name: '取消', exact: true }).click();
  await expect(editor(page)).toBeHidden();
}

for (const entry of ['stem', 'more'] as const) {
  test(`对照原卷 ${entry}：切页、看图、轮询及保存失败保留草稿`, async ({ page, gateway }) => {
    let detailCalls = 0;
    let fetchedRevision = REVISION;
    let saved: string | null = null;
    const failMessage = '合成保存失败';
    const posts: Array<{ path: string; body: unknown }> = [];
    const seen = await trackImages(page);
    await routeDetail(page, data => {
      detailCalls += 1;
      if (saved !== null) {
        data.questionText = saved;
        data.revision = REVISION + 1;
      } else if (detailCalls > 1) {
        data.questionText = `${RECOGNIZED} 轮询刷新 ${detailCalls}`;
        data.revision = fetchedRevision;
      }
      data.answerPhotos = [{ id: 'synthetic-reading', status: 'reading', text: null, imageUrl: PAGES[0]!.url }];
    });
    await page.route(TEXT, async route => {
      const body = route.request().postDataJSON() as { text: string };
      posts.push({ path: new URL(route.request().url()).pathname, body });
      if (posts.length === 1) return route.fulfill({ status: 409, json: { error: { code: 'conflict', message: failMessage } } });
      saved = body.text;
      await route.fulfill({ json: { revision: REVISION + 1 } });
    });
    const id = await fileOneItem(page, gateway);
    const cropUrl = `/s/img/item/${id}?s=big`;
    const draft = `合成草稿 ${entry}：先展开，再核对。`;
    const finalDraft = `合成定稿 ${entry}：第 2 页有小问。`;
    const input = inputOf(page);
    const toggle = toggleOf(page);
    const comparison = editor(page).getByTestId('question-compare');
    const error = editor(page).getByTestId('text-edit-error');

    await openEditor(page, entry);
    await expect(input).toHaveValue(/合成题干/);
    await input.fill(draft);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(seen).not.toContain(cropUrl);
    await toggle.click();
    await expect(comparison.getByRole('button', { name: '题目裁图', exact: true, pressed: true })).toBeVisible();
    await expect(comparison.getByRole('button', { name: '整页原卷', exact: true, pressed: false })).toBeVisible();
    await expectImage(photoOf(page), cropUrl);
    await expect(input).toHaveValue(draft);

    await comparison.getByTestId('compare-source-pages').click();
    await expect(comparison.getByRole('button', { name: '题目裁图', exact: true, pressed: false })).toBeVisible();
    await expect(comparison.getByRole('button', { name: '整页原卷', exact: true, pressed: true })).toBeVisible();
    await expectImage(photoOf(page), PAGES[0]!.url);
    await comparison.getByTestId('compare-page-next').click();
    await expect(comparison.getByTestId('compare-page-count')).toHaveText('第 2 / 2 张');
    await expectImage(photoOf(page), PAGES[1]!.url);
    await expect(input).toHaveValue(draft);

    const openViewer = photoOf(page).getByRole('button', { name: '原图，查看大图' });
    await openViewer.click();
    const viewer = page.getByTestId('photo-viewer');
    await expectImage(viewer, PAGES[1]!.fullUrl);
    await viewer.getByTestId('photo-back').click();
    await expect(viewer).toBeHidden();
    await expect(openViewer).toBeFocused();
    await expect(input).toHaveValue(draft);

    await toggle.click();
    await expect(comparison).toHaveCount(0);
    await expect(input).toHaveValue(draft);
    await toggle.click();
    await expectImage(photoOf(page), PAGES[1]!.url);
    await editor(page).getByTestId('text-edit-save').click();
    await expect(error).toHaveText(failMessage);
    expect(posts).toEqual([{ path: `/s/api/items/${id}/text`, body: { revision: REVISION, target: 'question', text: draft } }]);
    await expect(input).toHaveValue(draft);
    await expectImage(photoOf(page), PAGES[1]!.url);

    await comparison.getByTestId('compare-page-prev').click();
    await expectImage(photoOf(page), PAGES[0]!.url);
    const beforePoll = detailCalls;
    fetchedRevision = REVISION + 23;
    await expect(page.getByTestId('question-text')).toContainText(`轮询刷新 ${beforePoll + 1}`, { timeout: 15_000 });
    await expect(input).toHaveValue(draft);
    await expect(error).toHaveText(failMessage);
    await expectImage(photoOf(page), PAGES[0]!.url);

    await input.fill(finalDraft);
    await editor(page).getByTestId('text-edit-save').click();
    await expect(editor(page)).toBeHidden();
    await expect(page.getByText('改好了，AI 会按新的内容重新解', { exact: true })).toBeVisible();
    expect(posts).toEqual([
      { path: `/s/api/items/${id}/text`, body: { revision: REVISION, target: 'question', text: draft } },
      { path: `/s/api/items/${id}/text`, body: { revision: REVISION, target: 'question', text: finalDraft } },
    ]);
    await openEditor(page, entry);
    await expect(input).toHaveValue(finalDraft);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });
}

test('裁图 404 仍可看整页，预览和高清分别重试', async ({ page, gateway }) => {
  const seen = await trackImages(page, url => !url.searchParams.has('r') && (
    url.pathname.startsWith('/s/img/item/') && url.searchParams.get('s') === 'big'
      || url.pathname === PAGES[0]!.fullUrl && !url.searchParams.has('s')
  ));
  await routeDetail(page, data => { data.images = PAGES.slice(0, 1); });
  const id = await fileOneItem(page, gateway);
  await openEditor(page, 'stem');
  await toggleOf(page).click();
  const photo = photoOf(page);
  const retry = photo.getByTestId('item-photo-retry');
  await expect(retry).toBeVisible();
  await editor(page).getByTestId('compare-source-pages').click();
  await expectImage(photo, PAGES[0]!.url);

  await editor(page).getByTestId('compare-source-crop').click();
  await expect(retry).toBeVisible();
  const cropRetry = `/s/img/item/${id}?s=big&r=1`;
  const beforeCropRetry = seen.length;
  await retry.click();
  await expectImage(photo, cropRetry);
  expect(seen.slice(beforeCropRetry)).toEqual([cropRetry]);

  await editor(page).getByTestId('compare-source-pages').click();
  await expectImage(photo, PAGES[0]!.url);
  await photo.getByRole('button', { name: '原图，查看大图' }).click();
  const viewer = page.getByTestId('photo-viewer');
  await expect(viewer.getByTestId('photo-viewer-error')).toBeVisible();
  await expect(photo.getByTestId('item-photo-error')).toHaveCount(0);
  const beforeFullRetry = seen.length;
  await viewer.getByTestId('photo-viewer-retry').click();
  const fullRetry = `${PAGES[0]!.fullUrl}?r=1`;
  await expectImage(viewer, fullRetry);
  expect(seen.slice(beforeFullRetry)).toEqual([fullRetry]);
  await viewer.getByTestId('photo-back').click();
  await expect(viewer).toBeHidden();
  await expectImage(photo, PAGES[0]!.url);
});

test('scope=full 只列为整题照片，scope=page 是整页原卷', async ({ page, gateway }) => {
  let scope = 'full';
  await trackImages(page);
  await routeDetail(page, data => {
    const fullUrl = `/s/img/item/${data.item.id}?scope=${scope}`;
    data.images = [{ fullUrl, url: `${fullUrl}&s=big`, title: scope === 'full' ? '整题照片' : '原图' }];
  });
  const id = await fileOneItem(page, gateway);
  await openEditor(page, 'stem');
  await toggleOf(page).click();
  await expect(editor(page).getByTestId('compare-no-pages')).toContainText('没有整页原卷');
  await expect(editor(page).getByTestId('compare-source-pages')).toHaveCount(0);
  await editor(page).getByTestId('compare-source-whole').click();
  await expectImage(photoOf(page), `/s/img/item/${id}?scope=full&s=big`);
  await cancelEditor(page);

  scope = 'page';
  await page.reload();
  await openEditor(page, 'stem');
  await expect(toggleOf(page)).toHaveAttribute('aria-expanded', 'false');
  await toggleOf(page).click();
  await expect(editor(page).getByTestId('compare-source-whole')).toHaveCount(0);
  await editor(page).getByTestId('compare-source-pages').click();
  await expectImage(photoOf(page), `/s/img/item/${id}?scope=page&s=big`);
});

test('无原图以及手写、批改、参考答案和答案照片编辑时隐藏对照', async ({ page, gateway }) => {
  let withPhotos = false;
  await trackImages(page);
  await routeDetail(page, data => {
    if (!withPhotos) {
      data.images = [];
      data.item.thumb = '';
      return;
    }
    data.work = [{ id: 'w1', label: '题目文字', text: '合成手写' }];
    data.marking = [{ id: 'm1', label: null, text: '合成批改' }];
    data.sourceAnswers = [{ id: 's1', label: null, text: '合成参考答案' }];
    data.answerPhotos = [{ id: 'a1', status: 'done', text: '合成答案照片', imageUrl: PAGES[0]!.url }];
  });
  await fileOneItem(page, gateway);
  await openEditor(page, 'stem');
  await expect(toggleOf(page)).toHaveCount(0);
  await cancelEditor(page);

  withPhotos = true;
  await page.reload();
  for (const entry of ['item-work', 'item-marking']) {
    await page.getByTestId(entry).click();
    const sheet = page.getByTestId('trace-sheet');
    await sheet.getByTestId('trace-edit').click();
    await expect(editor(page)).toBeVisible();
    await expect(toggleOf(page)).toHaveCount(0);
    await cancelEditor(page);
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
  }
  await page.getByTestId('item-answer').click();
  const solution = page.getByTestId('solution-sheet');
  for (const trace of ['照片里的参考答案', '你拍的答案']) {
    await solution.locator('section').filter({ hasText: trace }).getByRole('button', { name: '改', exact: true }).click();
    await expect(editor(page)).toBeVisible();
    await expect(toggleOf(page)).toHaveCount(0);
    await cancelEditor(page);
  }
});

test('取消或换题后，旧保存响应不会更新新编辑会话', async ({ page, gateway }) => {
  test.setTimeout(90_000);
  const firstStem = '合成甲题：计算 6 + 7。';
  const secondStem = '合成乙题：计算 8 × 9。';
  await gateway.configure({ pages: [{ parts: [
    { role: 'question', number: '1', text: firstStem },
    { role: 'question', number: '2', text: secondStem },
  ] }] });
  await trackImages(page);
  const reads: string[] = [];
  page.on('request', request => {
    const pathname = new URL(request.url()).pathname;
    if (DETAIL.test(pathname)) reads.push(pathname.split('/').at(-1)!);
  });
  await routeDetail(page, data => {
    data.questionText = data.item.excerpt;
    data.answerPhotos = [];
  });
  const releases: Array<() => void> = [];
  const posts: Array<{ path: string; body: unknown }> = [];
  const pending = (number: number) => expect.poll(() => releases.length).toBe(number);
  await page.route(TEXT, async route => {
    const index = posts.length;
    posts.push({ path: new URL(route.request().url()).pathname, body: route.request().postDataJSON() });
    await new Promise<void>(resolve => { releases[index] = resolve; });
    if (index === 0) return route.fulfill({ status: 409, json: { error: { code: 'conflict', message: '合成甲题旧错误' } } });
    await route.fulfill({ json: { revision: REVISION + 1 } });
  });
  const toast = page.getByText('改好了，AI 会按新的内容重新解', { exact: true });
  const save = editor(page).getByTestId('text-edit-save');
  const releaseAndSettle = async (index: number, status: number): Promise<void> => {
    const response = page.waitForResponse(res => new URL(res.url()).pathname === posts[index]!.path && res.status() === status);
    releases[index]!();
    await (await response).finished();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  };

  try {
    await fileItems(page, gateway, 2);
    const cards = page.getByTestId('item-card');
    await cards.filter({ hasText: firstStem }).click();
    const firstId = new URL(page.url()).pathname.split('/').at(-1)!;
    await openEditor(page, 'stem');
    await expect(inputOf(page)).toHaveValue(firstStem);
    await inputOf(page).fill('甲题已取消的草稿');
    await toggleOf(page).click();
    await expectImage(photoOf(page), `/s/img/item/${firstId}?s=big`);
    await save.click();
    await pending(1);
    await cancelEditor(page);

    await openEditor(page, 'stem');
    await expect(inputOf(page)).toHaveValue(firstStem);
    await expect(toggleOf(page)).toHaveAttribute('aria-expanded', 'false');
    await inputOf(page).fill('甲题再次编辑的草稿');
    await expect(save).not.toHaveAttribute('aria-disabled', 'true');
    await releaseAndSettle(0, 409);
    await expect(editor(page).getByTestId('text-edit-error')).toHaveCount(0);
    await expect(inputOf(page)).toHaveValue('甲题再次编辑的草稿');

    await save.click();
    await pending(2);
    await cancelEditor(page);
    await page.getByTestId('back-link').filter({ visible: true }).last().click();
    await cards.filter({ hasText: secondStem }).click();
    await expect(page.getByTestId('question-text').filter({ visible: true })).toContainText(secondStem);
    const secondId = new URL(page.url()).pathname.split('/').at(-1)!;
    expect(secondId).not.toBe(firstId);
    await openEditor(page, 'stem');
    await expect(inputOf(page)).toHaveValue(secondStem);
    await expect(toggleOf(page)).toHaveAttribute('aria-expanded', 'false');
    await inputOf(page).fill('乙题自己的草稿');
    await save.click();
    await pending(3);
    const readCount = reads.filter(id => id === firstId).length;
    await releaseAndSettle(1, 200);
    await expect(save).toHaveAttribute('aria-disabled', 'true');
    await expect(inputOf(page)).toHaveValue('乙题自己的草稿');
    await expect(toast).toHaveCount(0);
    expect(reads.filter(id => id === firstId)).toHaveLength(readCount);
    await releaseAndSettle(2, 200);
    await expect(editor(page)).toBeHidden();
    await expect(toast).toBeVisible();
    expect(posts).toEqual([
      { path: `/s/api/items/${firstId}/text`, body: { revision: REVISION, target: 'question', text: '甲题已取消的草稿' } },
      { path: `/s/api/items/${firstId}/text`, body: { revision: REVISION, target: 'question', text: '甲题再次编辑的草稿' } },
      { path: `/s/api/items/${secondId}/text`, body: { revision: REVISION, target: 'question', text: '乙题自己的草稿' } },
    ]);
  } finally {
    for (const release of releases) release();
  }
});

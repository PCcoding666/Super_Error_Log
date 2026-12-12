/** #216: the intake page offers every question in two groups (识别为错题 / 其他题) with a divider;
 * nothing is filed until an explicit pick. Synthetic data only; mock model replies. */
import sharp from 'sharp';
import { expect, test, type Page } from '@playwright/test';
import { materialGateway } from '../helpers/materialGateway.js';

test.use({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });

async function jpeg(color: { r: number; g: number; b: number }): Promise<{ name: string; mimeType: string; buffer: Buffer }> {
  return { name: 'synthetic.jpg', mimeType: 'image/jpeg', buffer: await sharp({ create: { width: 240, height: 320, channels: 3, background: color } }).jpeg().toBuffer() };
}

async function login(page: Page, base: string, code: string): Promise<void> {
  await page.goto(base + '/s/');
  await page.getByLabel('12 位邀请码').fill(code);
  await page.getByRole('button', { name: '进入我的错题本' }).click();
  await page.getByRole('button', { name: '初中', exact: true }).click();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
}

async function uploadOne(page: Page, file: { name: string; mimeType: string; buffer: Buffer }): Promise<void> {
  await page.locator('#home-capture-input').setInputFiles(file);
  await expect.poll(() => new URL(page.url()).pathname).toBe('/s/new');
}

test('wrong/right/undecided split into two groups; unchecking wrong and checking right files exactly the right one', async ({ page }) => {
  test.setTimeout(120_000);
  const g = await materialGateway({ pages: [{ parts: [
    { role: 'question', number: '1', text: '1. GROUPS-WRONG 计算 1+1。' },
    { role: 'teacher_mark', number: '1', text: '×' },
    { role: 'question', number: '2', text: '2. GROUPS-RIGHT 计算 2+2。' },
    { role: 'teacher_mark', number: '2', text: '√' },
    { role: 'question', number: '3', text: '3. GROUPS-UNDECIDED 计算 3+3。' },
  ] }] });
  try {
    await login(page, g.base, g.codes[0]!);
    await uploadOne(page, await jpeg({ r: 210, g: 220, b: 230 }));
    await expect.poll(async () => (await g.snapshot()).material_job!.every(job => !['running', 'queued'].includes(String(job.state)))).toBe(true);
    const rows = page.getByTestId('pick-candidate');
    await expect(rows).toHaveCount(3, { timeout: 30_000 });

    // Nothing filed by itself — not even the crossed question.
    expect((await g.snapshot()).error_item ?? []).toHaveLength(0);

    // Two groups with a divider: 识别为错题 first, 其他题 below.
    await expect(page.getByTestId('intake-group-wrong')).toHaveText('识别为错题');
    await expect(page.getByTestId('intake-group-divider')).toBeVisible();
    await expect(page.getByTestId('intake-group-other')).toHaveText('其他题');
    const wrong = page.locator('[data-testid="pick-candidate"]', { hasText: 'GROUPS-WRONG' });
    const right = page.locator('[data-testid="pick-candidate"]', { hasText: 'GROUPS-RIGHT' });
    const undecided = page.locator('[data-testid="pick-candidate"]', { hasText: 'GROUPS-UNDECIDED' });
    await expect(wrong).toHaveAttribute('data-verdict', 'wrong');
    await expect(right).toHaveAttribute('data-verdict', 'right');
    await expect(undecided).toHaveAttribute('data-verdict', 'confirm');
    await expect(wrong.getByTestId('intake-tag-wrong')).toHaveText('错题');
    await expect(right.getByTestId('intake-tag-right')).toHaveText('判为对');
    await expect(undecided.getByTestId('intake-excerpt')).toContainText('GROUPS-UNDECIDED');
    await expect(undecided.getByTestId('intake-crop')).toHaveCount(0);
    // The wrong row comes first; the right and undecided rows sit under the divider.
    const order = await rows.allTextContents();
    expect(order.findIndex(line => line.includes('GROUPS-WRONG'))).toBeLessThan(order.findIndex(line => line.includes('GROUPS-RIGHT')));
    expect(order.findIndex(line => line.includes('GROUPS-RIGHT'))).toBeLessThan(order.findIndex(line => line.includes('GROUPS-UNDECIDED')));

    // Wrong preselected; right and undecided offered but not preselected.
    await expect(wrong.getByTestId('pick-checkbox')).toBeChecked();
    await expect(right.getByTestId('pick-checkbox')).not.toBeChecked();
    await expect(undecided.getByTestId('pick-checkbox')).not.toBeChecked();
    await expect(page.getByTestId('intake-selected')).toHaveText('已选 1 题');
    // The photo line must not claim the unfiled wrong row is already in the notebook.
    const photo = page.locator('section.intake-photo');
    await expect(photo).toContainText('勾选后点「加入」才会进错题本');
    await expect(photo).not.toContainText('已加入错题本');

    // Uncheck the wrong row, check the right one: exactly one pick, and the button says so.
    await wrong.getByTestId('pick-checkbox').click();
    await right.getByTestId('pick-checkbox').click();
    await expect(page.getByTestId('intake-selected')).toHaveText('已选 1 题');
    await expect(page.getByTestId('intake-done')).toHaveText('加入已选 1 道并完成');
    await page.getByTestId('intake-done').click();

    // The notebook contains exactly the right question — the wrong one stayed out.
    await expect(page.getByTestId('item-card')).toHaveCount(1, { timeout: 20_000 });
    await expect(page.getByTestId('item-card').first()).toContainText('GROUPS-RIGHT');
    const state = await g.snapshot();
    expect(state.error_item).toHaveLength(1);
    expect(String(state.error_item![0]!.text_excerpt)).toContain('GROUPS-RIGHT');
    const questions = state.material_question!;
    const rightQuestion = questions.find(question => question.number === '2')!;
    const inclusion = (state.material_inclusion ?? []).filter(row => row.question_id === rightQuestion.id);
    expect(inclusion.map(row => Number(row.included))).toEqual([1]);
    expect((state.material_inclusion ?? []).some(row => row.question_id !== rightQuestion.id)).toBe(false);
  } finally { await g.close(); }
});

test('a grouped card spanning two photos shows the same two groups and files only the explicit pick', async ({ page }) => {
  test.setTimeout(180_000);
  const g = await materialGateway({ pages: [
    { parts: [
      { role: 'question', number: '5', subpart: '(1)', text: 'CARD-WRONG 计算 1+1。' },
      { role: 'teacher_mark', number: '5', subpart: '(1)', text: '×' },
    ] },
    { parts: [
      { role: 'question', number: '5', subpart: '(2)', text: 'CARD-RIGHT 计算 2+2。' },
      { role: 'teacher_mark', number: '5', subpart: '(2)', text: '√' },
    ] },
  ] });
  try {
    await login(page, g.base, g.codes[0]!);
    // One multi-page capture: 试卷 + 答题卡 form a paired set, so the two subparts fold into one 第 5 题 card.
    await page.locator('[data-testid="capture-mode-control"]:visible').last().click();
    await expect(page.getByTestId('capture-mode-sheet')).toBeVisible();
    await page.getByTestId('capture-mode-multi').click();
    await page.locator('#capture-start-input').setInputFiles(await jpeg({ r: 200, g: 180, b: 160 }));
    await expect(page.getByTestId('capture-count')).toHaveText('已拍 1 张');
    await page.locator('#camera-input').setInputFiles(await jpeg({ r: 160, g: 190, b: 210 }));
    await expect(page.getByTestId('capture-count')).toHaveText('已拍 2 张');
    await page.getByTestId('capture-page').nth(0).getByRole('button', { name: '试卷', exact: true }).click();
    await page.getByTestId('capture-page').nth(1).getByRole('button', { name: '答题卡', exact: true }).click();
    await page.getByTestId('capture-set-done').click();
    await expect.poll(() => new URL(page.url()).pathname).toBe('/s/new');
    await expect.poll(async () => (await g.snapshot()).material_job!.every(job => !['running', 'queued'].includes(String(job.state))), { timeout: 60_000 }).toBe(true);

    const card = page.getByTestId('intake-question-card');
    await expect(card).toHaveCount(1, { timeout: 20_000 });
    await expect(card).toHaveAttribute('data-question', '第 5 题');
    await expect(card.getByTestId('pick-candidate')).toHaveCount(2);
    expect((await g.snapshot()).error_item ?? []).toHaveLength(0);

    // The grouped card uses the same two-group presentation.
    await expect(card.getByTestId('intake-group-wrong')).toHaveText('识别为错题');
    await expect(card.getByTestId('intake-group-divider')).toBeVisible();
    // The second heading stays neutral even when every remaining row was judged right.
    await expect(card.getByTestId('intake-group-other')).toHaveText('其他题');
    const wrong = card.locator('[data-testid="pick-candidate"]', { hasText: 'CARD-WRONG' });
    const right = card.locator('[data-testid="pick-candidate"]', { hasText: 'CARD-RIGHT' });
    await expect(wrong.getByTestId('pick-checkbox')).toBeChecked();
    await expect(right.getByTestId('pick-checkbox')).not.toBeChecked();
    await expect(wrong.getByTestId('intake-tag-wrong')).toHaveText('错题');
    await expect(right.getByTestId('intake-tag-right')).toHaveText('判为对');

    // Uncheck wrong, check right, file exactly one through the card button.
    await wrong.getByTestId('pick-checkbox').click();
    await right.getByTestId('pick-checkbox').click();
    await expect(card.getByTestId('pick-submit')).toHaveText('仅加入本组 1 道');
    await card.getByTestId('pick-submit').click();
    await expect(card.getByTestId('intake-question')).toHaveCount(1, { timeout: 20_000 });
    await expect(card.getByTestId('intake-question')).toContainText('CARD-RIGHT');
    await expect(card.getByTestId('intake-filed-tag')).toHaveText('已加入');
    const state = await g.snapshot();
    expect(state.error_item).toHaveLength(1);
    expect(String(state.error_item![0]!.text_excerpt)).toContain('CARD-RIGHT');
    // The wrong subpart is still offered, waiting for its own explicit pick; the student's earlier
    // uncheck is a deliberate choice and stays unchecked.
    await expect(wrong).toBeVisible();
    await expect(wrong.getByTestId('pick-checkbox')).not.toBeChecked();
  } finally { await g.close(); }
});

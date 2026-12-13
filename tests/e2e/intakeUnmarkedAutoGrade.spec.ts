/**
 * #326: unmarked worksheets and paired paper + answer-sheet sets automatically AI-grade answered
 * questions into the same wrong-first preselected list, while unanswered questions are labeled
 * 「未作答」 (not preselected) with an auto-generated reference answer available in detail.
 * Synthetic data only; mock model replies.
 */
import sharp from 'sharp';
import { expect, test, type Page } from '@playwright/test';
import { materialGateway } from '../helpers/materialGateway.js';

test.use({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });

async function jpeg(color: { r: number; g: number; b: number }, name = 'synthetic.jpg'): Promise<{ name: string; mimeType: string; buffer: Buffer }> {
  return { name, mimeType: 'image/jpeg', buffer: await sharp({ create: { width: 240, height: 320, channels: 3, background: color } }).jpeg().toBuffer() };
}

async function login(page: Page, base: string, code: string): Promise<void> {
  await page.goto(base + '/s/');
  await page.getByLabel('12 位邀请码').fill(code);
  await page.getByRole('button', { name: '进入我的错题本' }).click();
  await page.getByRole('button', { name: '初中', exact: true }).click();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
}

test('unmarked worksheet auto-grades answered items, labels unanswered with reference answer, and files on confirm', async ({ page }) => {
  test.setTimeout(120_000);
  const g = await materialGateway({
    autoGrade: true,
    pages: [{ parts: [
      { role: 'question', number: '1', text: '1. UNMARKED-WRONG 计算 1 + 1。' },
      { role: 'student_work', number: '1', text: 'WRONG 3' },
      { role: 'question', number: '2', text: '2. UNMARKED-RIGHT 计算 2 + 2。' },
      { role: 'student_work', number: '2', text: 'RIGHT 4' },
      { role: 'question', number: '3', text: '3. UNMARKED-BLANK 计算 3 + 3。' },
    ] }],
  });
  try {
    await login(page, g.base, g.codes[0]!);
    await page.locator('#home-capture-input').setInputFiles(await jpeg({ r: 220, g: 226, b: 235 }));
    await expect.poll(() => new URL(page.url()).pathname).toBe('/s/new');

    await expect.poll(async () => {
      const snap = await g.snapshot();
      const jobs = snap.material_job ?? [];
      return jobs.some(job => job.kind === 'grade')
        && jobs.some(job => job.kind === 'answer')
        && jobs.every(job => !['queued', 'running'].includes(String(job.state)));
    }, { timeout: 30_000 }).toBe(true);

    const rows = page.getByTestId('pick-candidate');
    await expect(rows).toHaveCount(3, { timeout: 20_000 });
    await expect(page.getByTestId('intake-group-wrong')).toHaveText('识别为错题');
    await expect(page.getByTestId('intake-group-other')).toHaveText('其他题');

    const wrong = page.locator('[data-testid="pick-candidate"]', { hasText: 'UNMARKED-WRONG' });
    const right = page.locator('[data-testid="pick-candidate"]', { hasText: 'UNMARKED-RIGHT' });
    const blank = page.locator('[data-testid="pick-candidate"]', { hasText: 'UNMARKED-BLANK' });

    await expect(wrong).toHaveAttribute('data-verdict', 'wrong');
    await expect(wrong.getByTestId('intake-tag-wrong')).toHaveText('错题');
    await expect(wrong.getByTestId('pick-checkbox')).toBeChecked();

    await expect(right).toHaveAttribute('data-verdict', 'right');
    await expect(right.getByTestId('intake-tag-right')).toHaveText('判为对');
    await expect(right.getByTestId('pick-checkbox')).not.toBeChecked();

    await expect(blank).toHaveAttribute('data-verdict', 'confirm');
    await expect(blank.getByTestId('intake-tag-unanswered')).toHaveText('未作答');
    await expect(blank.getByTestId('pick-checkbox')).not.toBeChecked();

    // Open detail on the unanswered candidate: shows 未作答 and the AI-generated reference answer.
    await blank.getByTestId('candidate-detail').click();
    const sheet = page.getByTestId('candidate-detail-sheet');
    await expect(sheet).toBeVisible();
    await expect(sheet.getByTestId('candidate-traces-empty')).toHaveText('未作答。');
    await expect(sheet.getByTestId('candidate-answer')).toContainText('AI 给的');
    await expect(sheet.getByTestId('candidate-answer')).toContainText('Synthetic AI reference answer: 2');
    await sheet.getByTestId('candidate-detail-close').click();
    await expect(sheet).toBeHidden();

    // Confirming files only the preselected auto-graded wrong question.
    await expect(page.getByTestId('intake-done')).toHaveText('加入已选 1 道并完成');
    await page.getByTestId('intake-done').click();
    await expect(page.getByTestId('item-card')).toHaveCount(1, { timeout: 20_000 });
    await expect(page.getByTestId('item-card').first()).toContainText('UNMARKED-WRONG');
  } finally {
    await g.close();
  }
});

test('unmarked paired paper + answer-sheet set auto-grades subparts and labels unanswered questions', async ({ page }) => {
  test.setTimeout(120_000);
  const g = await materialGateway({
    autoGrade: true,
    pages: [
      { parts: [
        { role: 'question', number: '16', subpart: null, text: '16. PAIRED-CONTEXT 共用题干。' },
        { role: 'question', number: '16', subpart: '(1)', text: '(1) PAIRED-RIGHT 小问一。' },
        { role: 'question', number: '16', subpart: '(2)', text: '(2) PAIRED-WRONG 小问二。' },
        { role: 'question', number: '17', subpart: null, text: '17. PAIRED-BLANK 未作答题。' },
      ] },
      { parts: [
        { role: 'student_work', number: '16', subpart: '(1)', text: 'RIGHT (1)' },
        { role: 'student_work', number: '16', subpart: '(2)', text: 'WRONG (2)' },
      ] },
    ],
  });
  try {
    await login(page, g.base, g.codes[0]!);
    // Switch to multi-page capture mode, upload paper + answer sheet, and start extraction.
    await expect(page.locator('[data-testid="capture-dock"]:visible')).toHaveAttribute('data-capture-route', 'materials');
    await page.locator('[data-testid="capture-mode-control"]:visible').last().click();
    await expect(page.getByTestId('capture-mode-sheet')).toBeVisible();
    await page.getByTestId('capture-mode-multi').click();
    await page.locator('#capture-start-input').setInputFiles([
      await jpeg({ r: 230, g: 235, b: 240 }, 'paper.jpg'),
      await jpeg({ r: 240, g: 235, b: 225 }, 'sheet.jpg'),
    ]);
    await expect(page.getByTestId('capture-set-done')).toBeVisible({ timeout: 20_000 });
    await page.getByTestId('capture-set-done').click();
    await expect.poll(() => new URL(page.url()).pathname).toBe('/s/new');

    await expect.poll(async () => {
      const snap = await g.snapshot();
      const jobs = snap.material_job ?? [];
      return jobs.filter(job => job.kind === 'grade').length === 2
        && jobs.filter(job => job.kind === 'answer').length === 1
        && jobs.every(job => !['queued', 'running'].includes(String(job.state)));
    }, { timeout: 30_000 }).toBe(true);

    const card16 = page.locator('[data-testid="intake-question-card"][data-question="第 16 题"]');
    await expect(card16).toBeVisible({ timeout: 20_000 });
    const wrongSub = card16.locator('[data-testid="pick-candidate"]', { hasText: 'PAIRED-WRONG' });
    const rightSub = card16.locator('[data-testid="pick-candidate"]', { hasText: 'PAIRED-RIGHT' });
    await expect(wrongSub.getByTestId('intake-tag-wrong')).toHaveText('错题');
    await expect(wrongSub.getByTestId('pick-checkbox')).toBeChecked();
    await expect(rightSub.getByTestId('intake-tag-right')).toHaveText('判为对');
    await expect(rightSub.getByTestId('pick-checkbox')).not.toBeChecked();

    const card17 = page.locator('[data-testid="intake-question-card"][data-question="第 17 题"]');
    await expect(card17).toBeVisible();
    await expect(card17.getByTestId('intake-tag-unanswered')).toHaveText('未作答');
    await expect(card17.getByTestId('pick-checkbox')).not.toBeChecked();

    await expect(page.getByTestId('intake-done')).toHaveText('加入已选 1 道并完成');
    await page.getByTestId('intake-done').click();
    await expect(page.getByTestId('item-card')).toHaveCount(1, { timeout: 20_000 });
    await expect(page.getByTestId('item-card').first()).toContainText('PAIRED-WRONG');
  } finally {
    await g.close();
  }
});

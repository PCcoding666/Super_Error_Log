/** #360: at 320px the candidate detail keeps multi-line student work readable and draws an unseparated pipe table with blank cells as a real table. Synthetic data only. */
import sharp from 'sharp';
import { expect, test, type Page } from '@playwright/test';
import { materialGateway } from '../helpers/materialGateway.js';

test.use({ viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });

const WORK_TEXT = '先测电压\n再测电流';
const TABLE_TEXT = [
  '| 项目 |  | 电压（伏） | 电流（安） | 功率（瓦） | 结果 |',
  '| 甲 |  | 5 | 2 | 10 | 正常发光 |',
  '| 乙 |  | 4 | 3 | 12 | 较亮 |',
].join('\n');

async function login(page: Page, base: string, code: string): Promise<void> {
  await page.goto(base + '/s/');
  await page.getByLabel('12 位邀请码').fill(code);
  await page.getByRole('button', { name: '进入我的错题本' }).click();
  await expect(page.getByRole('heading', { name: '你现在读初中还是高中？' })).toBeVisible();
  await page.getByRole('button', { name: '初中', exact: true }).click();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
}

test('multi-line work keeps pre-wrap and a bounded pipe table with a blank middle cell renders as a table', async ({ page }) => {
  test.setTimeout(120_000);
  const buffer = await sharp({ create: { width: 320, height: 320, channels: 3, background: '#eef1f5' } }).jpeg().toBuffer();
  const g = await materialGateway({ pages: [{ parts: [
    { role: 'question', number: '1', text: '1. 合成题，记录两次测量的电压和电流，计算灯泡功率。' },
  ] }] });
  try {
    await login(page, g.base, g.codes[0]!);
    await page.locator('#home-capture-input').setInputFiles({ name: 'synthetic.jpg', mimeType: 'image/jpeg', buffer });
    await expect.poll(() => new URL(page.url()).pathname).toBe('/s/new');
    const row = page.getByTestId('pick-candidate');
    await expect(row).toHaveCount(1, { timeout: 30_000 });
    const checkbox = row.getByTestId('pick-checkbox');
    await expect(checkbox).not.toBeChecked();
    await checkbox.tap();
    await expect(checkbox).toBeChecked();

    await page.route(/\/intake\/candidates\/[^/]+\?revision=/, async route => {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({ response, json: {
        ...body,
        work: [
          { label: null, text: WORK_TEXT },
          { label: '订正', text: '|| U/V | I/A | P/W ||\n|| 5 | 2 | 10 ||\n|| 4 | 3 | ||' },
        ],
        answers: [{ text: TABLE_TEXT, source: 'manual', stale: false, claimedSource: null, fromPhoto: false }],
      } });
    });
    await row.getByTestId('candidate-detail').click();
    const modal = page.getByTestId('candidate-detail-sheet');
    await expect(modal).toBeVisible();
    await expect(modal.getByTestId('candidate-work')).toContainText('先测电压');
    await expect(modal.getByTestId('candidate-answer')).toContainText('项目');

    await expect(modal.getByTestId('detail-select')).toBeChecked();
    const work = modal.getByTestId('candidate-work');
    await work.scrollIntoViewIfNeeded();
    const prose = work.locator('.stem-text');
    await expect(prose).toHaveCSS('white-space', 'pre-wrap');
    expect(await prose.textContent()).toBe(WORK_TEXT);
    const lines = await prose.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return Array.from(range.getClientRects()).filter(rect => rect.width > 0).length;
    });
    expect(lines).toBe(2);
    await expect(work).toContainText('订正');
    await expect(work.locator('table tr').last().locator('td')).toHaveText(['', '4', '3', '', '']);

    const answer = modal.getByTestId('candidate-answer').first();
    const table = answer.locator('table');
    await expect(table).toHaveCount(1);
    await expect(table).toBeVisible();
    const cells = await table.locator('tr').evaluateAll(rows =>
      rows.map(row => Array.from(row.querySelectorAll('th, td')).map(cell => (cell.textContent ?? '').trim())),
    );
    expect(cells).toEqual([
      ['项目', '', '电压（伏）', '电流（安）', '功率（瓦）', '结果'],
      ['甲', '', '5', '2', '10', '正常发光'],
      ['乙', '', '4', '3', '12', '较亮'],
    ]);

    const wrapper = answer.locator('.stem-table-wrap');
    await wrapper.scrollIntoViewIfNeeded();
    await expect(wrapper).toHaveCSS('overflow-x', 'auto');
    const geometry = await wrapper.evaluate(el => {
      el.scrollLeft = el.scrollWidth;
      const sheet = el.closest('.candidate-detail')!;
      return {
        offset: el.scrollLeft,
        last: el.querySelector('tr:last-child td:last-child')!.getBoundingClientRect().right,
        edge: el.getBoundingClientRect().right,
        page: Math.max(document.documentElement.scrollWidth, sheet.scrollWidth),
      };
    });
    expect(geometry.offset).toBeGreaterThan(0);
    expect(geometry.last).toBeLessThanOrEqual(geometry.edge + 1);
    expect(geometry.page).toBeLessThanOrEqual(320);
    await modal.getByTestId('candidate-detail-close').click();
    await expect(modal).toBeHidden();
    await expect(checkbox).toBeChecked();
  } finally {
    await g.close();
  }
});

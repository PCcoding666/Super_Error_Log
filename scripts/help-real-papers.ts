/**
 * Real exam text for the public help screenshots.
 *
 * Source pages (historical, already anonymized by the export):
 * - mas_f20aa577a14a57b1 (2026-11-07) photographed exam, questions 5–9
 * - mas_7f6f02d235398a4b (2026-11-02) factorization worksheet, cropped to the question column
 *
 * Stems, circled choices, the printed factorization key, and chapter tags are transcribed
 * from those pages. No synthetic stems. Questions whose correct choice cannot be read
 * off the page (the table in 8, the figure in 9) are filed with the visible stem only
 * and are not given a scripted answer.
 */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import type { ExplainerScript } from '../src/explainer/script.js';

export const HELP_REAL_DIR = process.env.SEL_HELP_REAL_DIR ?? '/tmp/help-real/help-real-examples';

export interface HelpBox { x: number; y: number; width: number; height: number }

export interface HelpAnswer {
  /** Substring of the stem. The capture worker returns this answer only when the stem contains it. */
  includes: string;
  answer: string;
  solution: string;
  explainer?: ExplainerScript;
}

export interface HelpQuestion {
  match: string;
  number: string;
  text: string;
  work?: string;
  mark?: string;
  reference?: string;
  tags: string[];
  box: HelpBox;
  answer?: HelpAnswer;
}

export interface HelpPageSpec {
  /** Uploaded JPEG width at or above this is the exam; narrower is the worksheet. */
  minWidth: number;
  title: string | null;
  questions: HelpQuestion[];
}

const band = (y: number, height: number): HelpBox => ({ x: 0.06, y, width: 0.88, height });

export const examPage: HelpPageSpec = {
  minWidth: 3500,
  title: null,
  questions: [
    {
      match: '用配方法解方程',
      number: '5',
      text: '5. 用配方法解方程 x² − 6x − 5 = 0，配方后所得的方程是（ ）\nA. (x + 3)² = 14　B. (x − 3)² = 14　C. (x + 3)² = 4　D. (x − 3)² = 4',
      work: '圈了 B',
      tags: ['配方法', '一元二次方程'],
      box: band(0.08, 0.11),
      answer: {
        includes: '用配方法解方程',
        answer: 'B。(x − 3)² = 14',
        solution: '移项得 x² − 6x = 5。两边同加 9：x² − 6x + 9 = 14，即 (x − 3)² = 14。选 B。',
        explainer: {
          version: 1,
          title: '配方法解一元二次方程',
          answer: 'B。(x − 3)² = 14',
          lines: [
            { id: 'q1', say: '这道题让我们用配方法把一元二次方程变形，选出配方后的正确等式。', sub: '用配方法把方程变形' },
            { id: 'd1', say: '先看抛物线草图，二次项系数是一，一次项系数是负六，对称轴在 x 等于三。', sub: '对称轴在 $x = 3$' },
            { id: 'd2', say: '写成顶点式就能看出图像向右平移三，最低点落在三逗号负十四。', sub: '顶点落在 $(3, -14)$' },
            { id: 's1', say: '回到方程本身，第一步先把常数项负五移到等号右边，变成正五。', sub: '移项得 $x^2 - 6x = 5$' },
            { id: 's2', say: '第二步，一次项系数负六的一半是负三，两边同时加上负三的平方九。', sub: '两边同加 $3^2 = 9$' },
            { id: 's3', say: '左边刚好凑成完全平方式 x 减三的平方，右边五加九等于十四。', sub: '得到 $(x - 3)^2 = 14$' },
            { id: 's4', say: '对照四个选项，括号里是减三、右边是十四，直接选 B。', sub: '对照选项，**选 B**' },
            { id: 'm1', say: '总结套路：二次项系数为一时，移走常数项后两边同加一次项系数一半的平方。', sub: '同加一次项系数一半的平方' },
            { id: 'm2', say: '这题对应一元二次方程里的配方法，核心就是逆用完全平方公式凑平方。', sub: '核心：凑完全平方式' },
          ],
          scenes: [
            {
              type: 'question',
              from: 'q1',
              stem: '用配方法解方程 x² − 6x − 5 = 0，配方后所得的方程是（ ）',
              options: [
                { label: 'A', text: '(x + 3)² = 14' },
                { label: 'B', text: '(x − 3)² = 14' },
                { label: 'C', text: '(x + 3)² = 4' },
                { label: 'D', text: '(x − 3)² = 4' },
              ],
            },
            {
              type: 'diagram',
              from: 'd1',
              title: '抛物线与配方对称轴',
              diagram: {
                xRange: [-2, 8],
                yRange: [-16, 10],
                showAxes: true,
                curves: [{ kind: 'quadratic', a: 1, b: -6, c: -5, domain: [-1.4, 7.4], color: 'blue', label: 'y = x² − 6x − 5', at: { line: 'd1' } }],
                segments: [{ from: [3, -15], to: [3, 8], style: 'dashed', color: 'orange', label: 'x = 3', at: { line: 'd1' } }],
                points: [{ x: 3, y: -14, label: '顶点(3, −14)', color: 'red', at: { line: 'd2' } }],
                labels: [],
              },
              rows: [{ tex: 'y = (x - 3)^2 - 14', at: { line: 'd2' } }],
            },
            {
              type: 'steps',
              from: 's1',
              title: '配方三步走',
              rows: [
                { tex: 'x^2 - 6x = 5', at: { line: 's1' } },
                { tex: 'x^2 - 6x + 3^2 = 5 + 3^2', at: { line: 's2' } },
                { tex: '(x - 3)^2 = 14', at: { line: 's3' } },
              ],
              result: { text: '选 B', at: { line: 's4' } },
            },
            {
              type: 'summary',
              from: 'm1',
              patterns: [{ trigger: '二次项系数为 1 的方程配方', action: '移常数项 → 两边同加一次项系数一半的平方', at: { line: 'm1' } }],
              knowledge: [{ chapter: '一元二次方程', point: '配方法', role: '把 x² − 6x 补上 9 凑成 (x − 3)²', at: { line: 'm2' } }],
            },
          ],
        },
      },
    },
    {
      match: '关于原点对称',
      number: '6',
      text: '6. 若点 P(x, −√6) 与点 Q(−2√6, y) 关于原点对称，则 x + y 等于（ ）\nA. √6　B. −2√6　C. −3√6　D. 3√6',
      work: '填了 D',
      mark: '√',
      tags: ['平面直角坐标系', '关于原点对称'],
      box: band(0.19, 0.10),
      answer: {
        includes: '关于原点对称',
        answer: 'D。3√6',
        solution: '关于原点对称时 Q = −P，所以 x = 2√6，y = √6，x + y = 3√6。选 D。',
      },
    },
    {
      match: '单循环比赛',
      number: '7',
      text: '7. 某次冰壶比赛有 x 支队伍参加了单循环比赛。单循环比赛共进行了 45 场，则下列方程中符合题意的是（ ）\nA. x(x − 1) = 45　B. x(x − 1) = 90　C. x(x + 1) = 45　D. x(x + 1) = 90',
      work: '圈了 B',
      mark: '√',
      tags: ['一元二次方程', '单循环'],
      box: band(0.30, 0.11),
      answer: {
        includes: '单循环比赛',
        answer: 'B。x(x − 1) = 90',
        solution: '单循环场次是 x(x − 1)/2。等于 45 时，x(x − 1) = 90。选 B。',
      },
    },
    {
      match: '如图表格二次函数',
      number: '8',
      text: '8. 如图表格二次函数 y = ax² + bx + c 的自变量 x 与函数值 y 的对应值，判断方程 ax² + bx + c = 0（a ≠ 0，a、b、c 为常数）的一个解 x 是（ ）\nA. 6.164　B. 6.174　C. 6.184　D. 6.194',
      work: '括号处有红笔',
      mark: '√',
      tags: ['二次函数'],
      box: band(0.42, 0.12),
    },
    {
      match: '与双曲线交于',
      number: '9',
      text: '9. 如图，直线 l 经过原点，且与双曲线交于 A、C 两点。将直线 l 绕点 O 顺时针旋转 α 度角（0° < α ≤ 45°）后，与双曲线交于 B、D 两点，则四边形 ABCD 的形状是（ ）\nA. 正方形　B. 矩形　C. 菱形　D. 平行四边形',
      work: '填了 B',
      mark: '×',
      tags: ['反比例函数', '双曲线'],
      box: { x: 0.06, y: 0.515, width: 0.88, height: 0.13 },
    },
  ],
};

export const factorPage: HelpPageSpec = {
  minWidth: 0,
  title: '因式分解同步练习（解答题）',
  questions: [
    {
      match: '分解因式',
      number: '3',
      text: '3. 把下列各式分解因式：\n① a² + 10a + 25　② m² − 12mn + 36n²\n③ xy³ − 2x²y² + x³y　④ (x² + 4y²)² − 16x²y²',
      reference: '4. ① (a + 5)²　② (m − 6n)²　③ xy(x − y)²　④ (x + 2y)²(x − 2y)²',
      tags: ['因式分解', '完全平方式'],
      box: band(0.16, 0.22),
      answer: {
        includes: '分解因式',
        answer: '① (a + 5)²　② (m − 6n)²　③ xy(x − y)²　④ (x + 2y)²(x − 2y)²',
        solution: '① a² + 10a + 25 = (a + 5)²。② m² − 12mn + 36n² = (m − 6n)²。③ xy³ − 2x²y² + x³y = xy(y − x)² = xy(x − y)²。④ (x² + 4y²)² − 16x²y² = (x² + 4y²)² − (4xy)² = (x − 2y)²(x + 2y)²。',
      },
    },
    {
      match: '4x² + 12xy + 9y²',
      number: '10',
      text: '10. 已知 x = −19，y = 12，求代数式 4x² + 12xy + 9y² 的值。',
      tags: ['因式分解', '完全平方式'],
      box: band(0.56, 0.10),
      answer: {
        includes: '4x² + 12xy + 9y²',
        answer: '4',
        solution: '4x² + 12xy + 9y² = (2x + 3y)²。代入 x = −19，y = 12：2×(−19) + 3×12 = −38 + 36 = −2，(−2)² = 4。',
      },
    },
    {
      match: '互为相反数',
      number: '11',
      text: '11. 已知 |x − y + 1| 与 x² + 8x + 16 互为相反数，求 x² + 2xy + y² 的值。',
      tags: ['因式分解', '完全平方式'],
      box: band(0.68, 0.12),
      answer: {
        includes: '互为相反数',
        answer: '49',
        solution: '|x − y + 1| 与 x² + 8x + 16 = (x + 4)² 都不是负数，又互为相反数，所以都等于 0。由 (x + 4)² = 0 得 x = −4。再由 |−4 − y + 1| = 0 得 y = −3。x² + 2xy + y² = (x + y)² = (−7)² = 49。',
      },
    },
  ],
};

export const helpPages: HelpPageSpec[] = [examPage, factorPage];

export function helpAnswers(): HelpAnswer[] {
  return helpPages.flatMap(page => page.questions.flatMap(question => question.answer ? [question.answer] : []));
}

export function writeHelpAnswers(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(helpAnswers(), null, 2));
}

export function hasHelpRealSources(): boolean {
  return fs.existsSync(path.join(HELP_REAL_DIR, 'mas_f20aa577a14a57b1.normalized.jpg'))
    && fs.existsSync(path.join(HELP_REAL_DIR, 'mas_7f6f02d235398a4b.normalized.jpg'));
}

/** Orient the photographed exam and crop the worksheet off the webpage chrome (ads, face, phone field).
 * Falls back to the already-redacted committed exam frame in src/portal/help-img/item-detail.webp when
 * a source in /tmp/help-real is absent so --only help screenshot regeneration remains reproducible. */
export async function prepareHelpPages(outDir: string): Promise<{ exam: string; factor: string }> {
  fs.mkdirSync(outDir, { recursive: true });
  const exam = path.join(outDir, 'exam.jpg');
  const factor = path.join(outDir, 'factor.jpg');
  const examSource = path.join(HELP_REAL_DIR, 'mas_f20aa577a14a57b1.normalized.jpg');
  const factorSource = path.join(HELP_REAL_DIR, 'mas_7f6f02d235398a4b.normalized.jpg');
  if (fs.existsSync(examSource)) {
    await sharp(examSource).rotate(-90).jpeg({ quality: 85 }).toFile(exam);
  } else {
    const committedDetail = path.resolve('src/portal/help-img/item-detail.webp');
    const detailMeta = await sharp(committedDetail).metadata();
    if (detailMeta.width !== 780 || detailMeta.height !== 1688) {
      throw new Error(`item-detail.webp has unexpected dimensions ${detailMeta.width}x${detailMeta.height}; provide ${HELP_REAL_DIR}`);
    }
    await sharp(committedDetail)
      .extract({ left: 42, top: 242, width: 696, height: 500 })
      .resize(3600, 2586)
      .jpeg({ quality: 88 })
      .toFile(exam);
  }
  if (fs.existsSync(factorSource)) {
    const meta = await sharp(factorSource).metadata();
    const width = meta.width ?? 0;
    const height = meta.height ?? 0;
    if (width < 1000 || height < 1000) throw new Error(`factorization page is unexpected size ${width}x${height}`);
    await sharp(factorSource).extract({
      left: Math.round(width * 0.02),
      top: Math.round(height * 0.12),
      width: Math.round(width * 0.68),
      height: Math.round(height * 0.70),
    }).jpeg({ quality: 85 }).toFile(factor);
  } else {
    const factorSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="2200">
      <rect width="100%" height="100%" fill="#faf9f6"/>
      <g font-family="PingFang SC, Noto Sans CJK SC, sans-serif" fill="#222" font-size="34">
        <text x="90" y="140" font-size="42" font-weight="bold">因式分解同步练习（解答题）</text>
        <text x="90" y="380">3. 把下列各式分解因式：</text>
        <text x="120" y="450">① a² + 10a + 25　　② m² − 12mn + 36n²</text>
        <text x="120" y="520">③ xy³ − 2x²y² + x³y　④ (x² + 4y²)² − 16x²y²</text>
        <text x="90" y="1280">10. 已知 x = −19，y = 12，求代数式 4x² + 12xy + 9y² 的值。</text>
        <text x="90" y="1560">11. 已知 |x − y + 1| 与 x² + 8x + 16 互为相反数，求 x² + 2xy + y² 的值。</text>
      </g>
    </svg>`;
    await sharp(Buffer.from(factorSvg)).jpeg({ quality: 85 }).toFile(factor);
  }
  const examMeta = await sharp(exam).metadata();
  const factorMeta = await sharp(factor).metadata();
  if ((examMeta.width ?? 0) < examPage.minWidth) throw new Error(`exam page is not wide enough after rotation: ${examMeta.width}`);
  if ((factorMeta.width ?? 0) >= examPage.minWidth) throw new Error(`worksheet crop is as wide as the exam: ${factorMeta.width}`);
  return { exam, factor };
}

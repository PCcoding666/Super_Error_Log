/**
 * 人教版初中数学、物理、化学教材目录（章/单元 → 节/课题），用于快速录入的章节与知识点归类（#209）。
 * 版本：数学七上至八上为 2024 版，八下为 2026 春版，九上为 2026 秋版（九下新版尚未出版，暂不收录）；
 * 物理八上、八下、九全一册为 2024 版；化学九上、九下为 2024 版。来源：人教社教师之家与电子课本网的教材目录页，
 * 2026-12-04 核对。不收录跨学科实践、复习与提高、实验活动。
 */
export interface PepChapter { readonly title: string; readonly sections: readonly string[] }
export interface PepSubject { readonly subject: '数学' | '物理' | '化学'; readonly chapters: readonly PepChapter[] }

const ch = (title: string, ...sections: string[]): PepChapter => ({ title, sections });

export const PEP_JUNIOR_TEXTBOOK: readonly PepSubject[] = [
  {
    subject: '数学', chapters: [
      ch('第一章 有理数', '正数和负数', '有理数及其大小比较'),
      ch('第二章 有理数的运算', '有理数的加法与减法', '有理数的乘法与除法', '有理数的乘方'),
      ch('第三章 代数式', '列代数式表示数量关系', '代数式的值'),
      ch('第四章 整式的加减', '整式', '整式的加法与减法'),
      ch('第五章 一元一次方程', '方程', '解一元一次方程', '实际问题与一元一次方程'),
      ch('第六章 几何图形初步', '几何图形', '直线、射线、线段', '角'),
      ch('第七章 相交线与平行线', '相交线', '平行线', '定义、命题、定理', '平移'),
      ch('第八章 实数', '平方根', '立方根', '实数及其简单运算'),
      ch('第九章 平面直角坐标系', '用坐标描述平面内点的位置', '坐标方法的简单应用'),
      ch('第十章 二元一次方程组', '二元一次方程组的概念', '消元——解二元一次方程组', '实际问题与二元一次方程组', '三元一次方程组的解法'),
      ch('第十一章 不等式与不等式组', '不等式', '一元一次不等式', '一元一次不等式组'),
      ch('第十二章 数据的收集、整理与描述', '统计调查', '用统计图描述数据'),
      ch('第十三章 三角形', '三角形的概念', '与三角形有关的线段', '三角形的内角与外角'),
      ch('第十四章 全等三角形', '全等三角形及其性质', '三角形全等的判定', '角的平分线'),
      ch('第十五章 轴对称', '图形的轴对称', '画轴对称的图形', '等腰三角形'),
      ch('第十六章 整式的乘法', '幂的运算', '整式的乘法', '乘法公式'),
      ch('第十七章 因式分解', '用提公因式法分解因式', '用公式法分解因式'),
      ch('第十八章 分式', '分式及其基本性质', '分式的乘法与除法', '分式的加法与减法', '整数指数幂', '分式方程'),
      ch('第十九章 二次根式', '二次根式及其性质', '二次根式的乘法与除法', '二次根式的加法与减法'),
      ch('第二十章 勾股定理', '勾股定理及其应用', '勾股定理的逆定理及其应用'),
      ch('第二十一章 四边形', '四边形及多边形', '平行四边形', '特殊的平行四边形'),
      ch('第二十二章 函数', '函数的概念', '函数的表示'),
      ch('第二十三章 一次函数', '一次函数的概念', '一次函数的图象和性质', '一次函数与方程(组)不等式', '实际问题与一次函数'),
      ch('第二十四章 数据的分析', '数据的集中趋势', '数据的离散程度', '数据的四分位数', '数据的分组'),
      ch('第二十五章 一元二次方程', '一元二次方程的概念', '降次——解一元二次方程', '实际问题与一元二次方程'),
      ch('第二十六章 二次函数', '二次函数的概念', '二次函数的图象和性质', '二次函数与一元二次方程', '实际问题与二次函数'),
      ch('第二十七章 反比例函数', '反比例函数的概念', '反比例函数的图象和性质', '实际问题与反比例函数'),
      ch('第二十八章 旋转', '图形的旋转', '中心对称'),
      ch('第二十九章 圆', '圆的有关概念', '圆的有关性质', '弧长和扇形面积'),
      ch('第三十章 直线与圆的位置关系', '直线与圆', '三角形的内切圆', '正多边形与圆'),
    ],
  },
  {
    subject: '物理', chapters: [
      ch('第一章 机械运动', '长度和时间的测量', '运动的描述', '运动的快慢', '速度的测量'),
      ch('第二章 声现象', '声音的产生与传播', '声音的特性', '声的利用', '噪声的危害和控制'),
      ch('第三章 物态变化', '温度', '熔化和凝固', '汽化和液化', '升华和凝华'),
      ch('第四章 光现象', '光的直线传播', '光的反射', '平面镜成像', '光的折射', '光的色散'),
      ch('第五章 透镜及其应用', '透镜', '生活中的透镜', '凸透镜成像的规律', '眼睛和眼镜'),
      ch('第六章 质量与密度', '质量', '密度', '测量液体和固体的密度', '密度的应用'),
      ch('第七章 力', '力', '弹力', '重力'),
      ch('第八章 运动和力', '牛顿第一定律', '二力平衡', '摩擦力', '同一直线上二力的合成'),
      ch('第九章 压强', '压强', '液体的压强', '大气压强', '流体压强与流速的关系'),
      ch('第十章 浮力', '浮力', '阿基米德原理', '物体的浮沉条件及应用'),
      ch('第十一章 功和机械能', '功', '功率', '动能和势能', '机械能及其转化'),
      ch('第十二章 简单机械', '杠杆', '滑轮', '机械效率'),
      ch('第十三章 内能', '热量', '分子动理论的初步知识', '内能'),
      ch('第十四章 内能的利用', '能量的转化与守恒', '热机', '热机的效率'),
      ch('第十五章 电流和电路', '两种电荷', '电流和电路', '串联电路和并联电路', '电流的测量', '串、并联电路中电流的规律'),
      ch('第十六章 电压', '电压', '串、并联电路中电压的规律', '电阻', '变阻器'),
      ch('第十七章 欧姆定律', '电流与电压、电阻的关系', '欧姆定律', '电阻的测量', '欧姆定律在串、并联电路中的应用'),
      ch('第十八章 电功率', '电能', '电功率', '焦耳定律'),
      ch('第十九章 生活用电', '安全用电', '家庭电路的基本组成'),
      ch('第二十章 电与磁', '磁现象', '电生磁', '电磁铁', '电动机', '磁生电'),
      ch('第二十一章 电磁波及其应用', '电磁波的海洋', '广播、电视和移动通信', '卫星通信和光纤通信'),
      ch('第二十二章 能源与可持续发展', '能源利用的现状和面临的挑战', '新能源的发展'),
    ],
  },
  {
    subject: '化学', chapters: [
      ch('第一单元 走进化学世界', '物质的变化和性质', '化学实验与科学探究'),
      ch('第二单元 空气和氧气', '我们周围的空气', '氧气', '制取氧气'),
      ch('第三单元 物质构成的奥秘', '分子和原子', '原子结构', '元素'),
      ch('第四单元 自然界的水', '水资源及其利用', '水的组成', '物质组成的表示'),
      ch('第五单元 化学反应的定量关系', '质量守恒定律', '化学方程式'),
      ch('第六单元 碳和碳的氧化物', '碳单质的多样性', '碳的氧化物', '二氧化碳的实验室制取'),
      ch('第七单元 能源的合理利用与开发', '燃料的燃烧', '化石能源的合理利用'),
      ch('第八单元 金属和金属材料', '金属材料', '金属的化学性质', '金属资源的利用和保护'),
      ch('第九单元 溶液', '溶液及其应用', '溶解度', '溶质的质量分数'),
      ch('第十单元 常见的酸、碱、盐', '溶液的酸碱性', '常见的酸和碱', '常见的盐'),
      ch('第十一单元 化学与社会', '化学与人体健康', '化学与可持续发展'),
    ],
  },
];

/** The catalog as prompt text: one line per chapter, sections after a colon. */
export function pepTextbookPromptText(): string {
  return PEP_JUNIOR_TEXTBOOK.map(s => `【${s.subject}】\n${s.chapters.map(c => `${c.title}：${c.sections.join('；')}`).join('\n')}`).join('\n');
}

const squash = (value: string): string => value.replace(/\s+/g, '');
/** 「第四单元 自然界的水」 → 「自然界的水」. */
const chapterName = (title: string): string => title.replace(/^第[一二三四五六七八九十]+[章单元]+\s*/, '');

/**
 * Resolve a model's chapter to one catalog chapter: the exact title, or its name without the 第…章/单元 prefix.
 * Searches the named subject first, then (unknown subject) every subject when the match is unambiguous.
 */
export function matchPepChapter(subject: string | null, raw: string | null): PepChapter | null {
  const text = squash(raw ?? '');
  if (!text) return null;
  const pools = PEP_JUNIOR_TEXTBOOK.filter(s => s.subject === subject?.trim());
  const search = (subjects: readonly PepSubject[]) => subjects.flatMap(s => s.chapters)
    .filter(c => squash(c.title) === text || squash(chapterName(c.title)) === text);
  const inSubject = search(pools);
  if (inSubject.length === 1) return inSubject[0]!;
  if (pools.length) return null;
  const anywhere = search(PEP_JUNIOR_TEXTBOOK);
  return anywhere.length === 1 ? anywhere[0]! : null;
}

/** Keep only knowledge points that are sections of the matched chapter, in catalog spelling, deduplicated, at most 3. */
export function pepSectionsOf(chapter: PepChapter, points: readonly string[]): string[] {
  const out: string[] = [];
  for (const point of points) {
    const text = squash(point.replace(/^(课题\s*\d+|第\s*\d+\s*节|\d+\.\d+)\s*/, ''));
    const hit = chapter.sections.find(section => squash(section) === text);
    if (hit && !out.includes(hit)) out.push(hit);
  }
  return out.slice(0, 3);
}

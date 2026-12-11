import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { MockAiProvider } from '../../src/ai/mockProvider.js';
import { setAiProviderForTest } from '../../src/ai/index.js';
import { getDb } from '../../src/db/connection.js';
import { createBatch, processBatch } from '../../src/services/batchService.js';
import { archiveItem, correctItem, listItems, submitReflection } from '../../src/services/itemService.js';
import { parentAggregate, recurrenceAlerts, weakTags } from '../../src/services/trendService.js';
import { createProfile } from '../../src/services/studentService.js';
import { WEEK1_DIR } from '../../src/fixtures/generate.js';
import type { Subject } from '../../src/domain/types.js';

function loadFixtures(): Array<{ filename: string; mime: string; buffer: Buffer }> {
  return fs.readdirSync(WEEK1_DIR).sort().map((filename) => ({
    filename,
    mime: filename.endsWith('.pdf') ? 'application/pdf' : filename.endsWith('.jpg') ? 'image/jpeg' : 'image/png',
    buffer: fs.readFileSync(path.join(WEEK1_DIR, filename)),
  }));
}

describe('错题趋势、归档与家长汇总', () => {
  let studentId = '';

  beforeAll(async () => {
    setAiProviderForTest(new MockAiProvider());
    studentId = createProfile({ nickname: '趋势测试', subjects: ['数学', '物理', '化学'], weekendPref: '周六上午' }).id;
    const { batchId } = await createBatch(studentId, loadFixtures());
    await processBatch(batchId);
    for (const item of listItems(studentId).filter((i) => i.status === 'needs_review')) {
      correctItem(item.id, {
        subject: (item.subject ?? '数学') as Subject,
        chapter: '单元',
        knowledgeTags: JSON.parse(item.knowledge_tags) as string[],
        questionType: '计算题',
        isKeyGap: false,
      });
    }
    for (const item of listItems(studentId).filter((i) => i.status === 'ready_for_reflection')) {
      submitReflection(item.id, {
        attemptState: '完全不会',
        cause: '知识概念',
        masteryFeeling: 1,
        reviewValue: '必须再做',
      }, 'student');
    }
  });

  it('趋势与复发预警：薄弱标签、同错因复发', () => {
    const tags = weakTags(studentId);
    expect(tags.length).toBeGreaterThan(0);
    expect(tags[0]!.count).toBeGreaterThanOrEqual(2);

    const alerts = recurrenceAlerts(studentId);
    expect(alerts.some((a) => a.kind === 'tag' && a.count >= 2)).toBe(true);
    expect(alerts.some((a) => a.kind === 'cause' && a.name === '知识概念' && a.count >= 8)).toBe(true);

  });

  it('归档门禁：有复发证据拒绝归档；无复发且学生判没必要可归档', () => {
    const recurring = listItems(studentId).find((i) => i.status === 'eligible_for_review')!;
    // 反思已是 必须再做 → 直接拒绝
    const deny = archiveItem(recurring.id);
    expect(deny.ok).toBe(false);

    // 构造无复发题：独立知识点标签 + 学生判没必要
    submitReflection(recurring.id, {
      attemptState: '本来会但审题计算书写失误',
      cause: '审题遗漏',
      masteryFeeling: 3,
      reviewValue: '没必要再做',
    }, 'student');
    getDb().prepare('UPDATE error_item SET knowledge_tags = ? WHERE id = ?').run(JSON.stringify(['绝版知识点xyz']), recurring.id);
    const allow = archiveItem(recurring.id);
    expect(allow.ok).toBe(true);
    expect(listItems(studentId).find((i) => i.id === recurring.id)!.status).toBe('archived_not_worth_review');
  });

  it('家长聚合：只有数字与标签名，不含题目原文/反思/提示/答案', () => {
    const agg = parentAggregate(studentId);
    expect(agg.topWeakTags.length).toBeGreaterThan(0);

    const serialized = JSON.stringify(agg);
    const sample = listItems(studentId)[0]!;
    if (sample.text_excerpt) expect(serialized).not.toContain(sample.text_excerpt);
    expect(serialized).not.toContain('提示：');
    expect(serialized).not.toContain('标准答案');
    expect(serialized).not.toContain('完全不会'); // 反思作答状态不外泄
  });

});

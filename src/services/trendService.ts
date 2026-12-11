import { getDb } from '../db/connection.js';

export interface WeakTag {
  tag: string;
  subject: string | null;
  count: number;
  causes: string[];
}

export interface RecurrenceAlert {
  kind: 'tag' | 'cause';
  name: string;
  count: number;
}

/** 薄弱知识点：按未归档题目中出现频次聚合 */
export function weakTags(studentId: string, limit = 10): WeakTag[] {
  const rows = getDb()
    .prepare(
      `SELECT je.value AS tag, ei.subject, COUNT(*) AS n
       FROM error_item ei, json_each(ei.knowledge_tags) je
       WHERE ei.student_id = ? AND ei.status != 'archived_not_worth_review'
       GROUP BY je.value ORDER BY n DESC LIMIT ?`,
    )
    .all(studentId, limit) as Array<{ tag: string; subject: string | null; n: number }>;

  return rows.map((r) => {
    const causes = getDb()
      .prepare(
        `SELECT DISTINCT d.cause FROM error_diagnosis d
         JOIN error_item ei ON ei.id = d.item_id
         WHERE ei.student_id = ? AND ei.knowledge_tags LIKE ?`,
      )
      .all(studentId, `%"${r.tag}"%`) as Array<{ cause: string }>;
    return { tag: r.tag, subject: r.subject, count: r.n, causes: causes.map((c) => c.cause) };
  });
}

/** 错误模式复发：同知识点或同错因出现 ≥2 次 */
export function recurrenceAlerts(studentId: string): RecurrenceAlert[] {
  const db = getDb();
  const tagRows = db
    .prepare(
      `SELECT je.value AS name, COUNT(*) AS n
       FROM error_item ei, json_each(ei.knowledge_tags) je
       WHERE ei.student_id = ? AND ei.status != 'archived_not_worth_review'
       GROUP BY je.value HAVING n >= 2 ORDER BY n DESC`,
    )
    .all(studentId) as Array<{ name: string; n: number }>;
  const causeRows = db
    .prepare(
      `SELECT d.cause AS name, COUNT(*) AS n
       FROM error_diagnosis d JOIN error_item ei ON ei.id = d.item_id
       WHERE ei.student_id = ? AND ei.status != 'archived_not_worth_review'
       GROUP BY d.cause HAVING n >= 2 ORDER BY n DESC`,
    )
    .all(studentId) as Array<{ name: string; n: number }>;
  return [
    ...tagRows.map((r) => ({ kind: 'tag' as const, name: r.name, count: r.n })),
    ...causeRows.map((r) => ({ kind: 'cause' as const, name: r.name, count: r.n })),
  ];
}

export type ForbiddenParentContentKey =
  | 'cause'
  | 'causes'
  | 'text_excerpt'
  | 'textExcerpt'
  | 'remark'
  | 'question'
  | 'questionText'
  | 'stem'
  | 'photo'
  | 'photos'
  | 'image'
  | 'reflection'
  | 'ai_suggestion'
  | 'student_words'
  | 'handwriting';

type ElementOf<T> = T extends readonly (infer U)[] ? U : T;
type NestedKeys<T> = keyof T | { [K in keyof T]: keyof ElementOf<T[K]> }[keyof T];
export type AssertAggregateOnly<T> = Extract<NestedKeys<T>, ForbiddenParentContentKey> extends never ? T : never;

export interface ParentAggregate {
  topWeakTags: Array<{ tag: string; count: number }>;
}

/** 家长聚合视图：只输出聚合数字与标签名，不含题目原文/反思/图片 */
export function parentAggregate(studentId: string): AssertAggregateOnly<ParentAggregate> {
  const db = getDb();
  const topWeakTags = db
    .prepare(
      `SELECT je.value AS tag, COUNT(*) AS count
       FROM error_item ei, json_each(ei.knowledge_tags) je
       WHERE ei.student_id = ? AND ei.status != 'archived_not_worth_review'
       GROUP BY je.value ORDER BY count DESC LIMIT 5`,
    )
    .all(studentId) as Array<{ tag: string; count: number }>;

  return { topWeakTags };
}

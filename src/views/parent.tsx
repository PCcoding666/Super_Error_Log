import type { ReactNode } from 'react';
import { Layout } from './layout.js';
import type { ParentAggregate } from '../services/trendService.js';

/** 家长聚合视图：只有聚合数字与知识点名称，无题目原文、无反思、无图片 */
export function ParentPage(props: { data: ParentAggregate }): ReactNode {
  const d = props.data;
  return (
    <Layout title="家长视图" role="parent">
      <h1>家长视图（仅汇总）</h1>
      <p className="muted">
        这里只展示趋势与汇总数字。孩子的错题原文、图片和私人反思不会出现在这里——那些是孩子自己的学习空间。
      </p>

      <section className="card">
        <h2>需要关注的知识点（Top 5）</h2>
        {d.topWeakTags.length === 0 ? (
          <p className="muted">暂无数据。</p>
        ) : (
          <ul className="list">
            {d.topWeakTags.map((t) => (
              <li key={t.tag} className="row">
                <span>{t.tag}</span>
                <span>{t.count} 次</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </Layout>
  );
}

import type { ReactNode } from 'react';
import type { AdminTraceDetailResult, AdminTraceFilters, AdminTraceListResult, AdminTraceRow } from './traces.js';
import { OPERATIONS, Shell, time } from './views.js';

const OUTCOME_LABELS: Record<string, string> = {
  succeeded: '成功',
  model_failed: '模型失败',
  rule_failed: '规则拒收',
  degraded: '软降级',
  blocked: '规则/频控拦截',
};

const KIND_LABELS: Record<string, string> = {
  material_extract: '照片识别',
  material_answer: '材料解答',
  material_grade: '材料批改',
  insight: 'AI 解答',
  explainer: '讲解视频',
  correction: '修改建议',
  answer_read: '答案转写',
  ai_call: '模型调用',
};

const outcomeLabel = (outcome: string): string => OUTCOME_LABELS[outcome] ?? outcome;
const kindLabel = (kind: string): string => KIND_LABELS[kind] ?? OPERATIONS[kind] ?? kind;
const durationText = (ms: number | null | undefined): string => ms == null ? '—' : `${(ms / 1000).toFixed(2)} s`;

function outcomeBadgeClass(outcome: string): string {
  if (outcome === 'succeeded') return 'badge success';
  if (outcome === 'degraded' || outcome === 'blocked') return 'badge warning';
  return 'badge failure';
}

export function tracesLink(filters: AdminTraceFilters, changes: Partial<AdminTraceFilters> = {}): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries({ ...filters, ...changes })) {
    if (value !== '' && !(key === 'page' && value === 1)) query.set(key, String(value));
  }
  return `/admin/traces${query.size ? `?${query}` : ''}`;
}

function TraceTable({ rows, emptyText }: { rows: AdminTraceRow[]; emptyText: string }): ReactNode {
  return (
    <div className="table-scroll">
      <table className="traces-table">
        <thead>
          <tr>
            <th scope="col">时间</th>
            <th scope="col">追踪编号</th>
            <th scope="col">账号</th>
            <th scope="col">链路</th>
            <th scope="col">结果</th>
            <th scope="col">规则 / 错误码</th>
            <th scope="col">模型 / 耗时</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(row => (
            <tr key={`${row.studentId}:${row.id}`}>
              <td>{time(row.startedAt)}</td>
              <td className="mono">
                <a href={`/admin/traces/${encodeURIComponent(row.id)}`} data-testid={`trace-link-${row.id}`}>{row.id}</a>
                {row.rid ? <small className="block subtle">rid {row.rid}</small> : null}
              </td>
              <td>{row.accountLabel}</td>
              <td>
                {kindLabel(row.kind)}
                {row.entityId ? <small className="mono block subtle">{row.entityType}:{row.entityId}</small> : null}
              </td>
              <td><span className={outcomeBadgeClass(row.outcome)}>{outcomeLabel(row.outcome)}</span></td>
              <td>
                {row.ruleCode ? <code className="mono">{row.ruleCode}</code> : row.errorCode ? <code className="mono">{row.errorCode}</code> : '—'}
                {row.ruleDetail ? <small className="block subtle">{row.ruleDetail}</small> : null}
              </td>
              <td>
                {row.model ?? '—'}
                <small className="block subtle">{durationText(row.durationMs)}</small>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 && <p className="empty">{emptyText}</p>}
    </div>
  );
}

export function AdminTracesPage(result: AdminTraceListResult): ReactNode {
  const { filters, rows } = result;
  return (
    <Shell title="追踪诊断台" signedIn>
      <div className="page-heading">
        <div>
          <p className="eyebrow">DEBUG TRACES</p>
          <h1>追踪诊断台</h1>
          <p className="subtle">按追踪编号、请求编号（rid）、usageId、jobId 或百炼 request_id 秒查单次运行全链路。</p>
        </div>
        <div className="refresh">
          <a className="button secondary" href="/admin/">返回用量总览</a>
        </div>
      </div>

      <form method="get" action="/admin/traces" className="filters trace-filters" aria-label="追踪筛选">
        <label>
          编号搜索
          <input type="search" name="q" placeholder="tr_xxxx / rid / usageId / jobId / itemId" defaultValue={filters.q} data-testid="trace-search-input" />
        </label>
        <label>
          结果状态
          <select name="outcome" defaultValue={filters.outcome} data-testid="trace-outcome-select">
            <option value="">全部状态</option>
            {Object.entries(OUTCOME_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </label>
        <label>
          业务链路
          <select name="kind" defaultValue={filters.kind}>
            <option value="">全部链路</option>
            {Object.entries(KIND_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </label>
        <label>
          账号
          <select name="studentId" defaultValue={filters.studentId}>
            <option value="">全部账号</option>
            {result.accountOptions.map(account => (
              <option key={account.studentId} value={account.studentId}>{account.label} · {account.studentId.slice(0, 8)}</option>
            ))}
          </select>
        </label>
        <div className="filter-actions">
          <button type="submit" data-testid="trace-search-submit">查询</button>
          <a href="/admin/traces">重置</a>
        </div>
      </form>

      <section className="panel" data-testid="traces-panel">
        <div className="section-heading">
          <div>
            <h2>运行记录</h2>
            <p className="subtle small">最新在前 · 每页 {rows.length ? result.rows.length : 0} / 共 {result.total} 条</p>
          </div>
          <span className="badge">{result.total} 条记录</span>
        </div>
        <TraceTable rows={rows} emptyText="当前筛选下没有追踪记录。" />
        <div className="pagination">
          <span className="subtle small">第 {filters.page} 页 / 共 {result.pages} 页</span>
          <div>
            {filters.page > 1 && <a className="button secondary" href={tracesLink(filters, { page: filters.page - 1 })}>上一页</a>}
            {filters.page < result.pages && <a className="button secondary" href={tracesLink(filters, { page: filters.page + 1 })}>下一页</a>}
          </div>
        </div>
      </section>
    </Shell>
  );
}

export function AdminTraceDetailPage(detail: AdminTraceDetailResult): ReactNode {
  const { trace, related, payloadEnabled, raws, resetDone } = detail;
  return (
    <Shell title={`追踪 ${trace.id}`} signedIn>
      <div className="page-heading">
        <div>
          <p className="eyebrow">TRACE DETAIL</p>
          <h1 className="mono">{trace.id}</h1>
          <p className="subtle">
            {trace.accountLabel} · {kindLabel(trace.kind)} · 开始于 {time(trace.startedAt)} · 耗时 {durationText(trace.durationMs)}
          </p>
        </div>
        <div className="refresh">
          <a className="button secondary" href="/admin/traces">返回追踪列表</a>
        </div>
      </div>

      {resetDone && (
        <p className="notice" role="status" data-testid="rate-limit-reset-notice">
          已清除该题的当前小时频控窗口，后续重试可立即重新计数。
        </p>
      )}

      <section className="panel" data-testid="trace-summary">
        <div className="section-heading">
          <div>
            <h2>概要与定位</h2>
            <p className="subtle small">状态、命中的规则/错误码以及上游百炼请求号。</p>
          </div>
          <span className={outcomeBadgeClass(trace.outcome)} data-testid="trace-detail-outcome">{outcomeLabel(trace.outcome)}</span>
        </div>
        <dl className="trace-kv">
          <dt>追踪编号</dt><dd className="mono">{trace.id}</dd>
          <dt>网关请求号 (rid)</dt><dd className="mono">{trace.rid ?? '—'}</dd>
          <dt>关联对象</dt><dd className="mono">{trace.entityType && trace.entityId ? `${trace.entityType}:${trace.entityId}` : '—'}</dd>
          <dt>任务 ID (jobId)</dt><dd className="mono">{trace.jobId ?? '—'}</dd>
          <dt>规则码 (ruleCode)</dt><dd className="mono" data-testid="trace-detail-rule">{trace.ruleCode ?? '—'}</dd>
          <dt>错误码 (errorCode)</dt><dd className="mono">{trace.errorCode ?? '—'}</dd>
          <dt>规则说明</dt><dd>{trace.ruleDetail ?? '—'}</dd>
          <dt>主模型 / 线路</dt><dd className="mono">{trace.model ?? '—'} / {trace.provider ?? '—'}</dd>
          <dt>上游 request_id</dt><dd className="mono">{trace.upstreamRid ?? '—'}</dd>
          <dt>HTTP 状态</dt><dd className="mono">{trace.httpStatus ?? '—'}</dd>
        </dl>
        {trace.entityType === 'item' && trace.entityId && (
          <form method="post" action={`/admin/traces/${encodeURIComponent(trace.id)}/reset-limit`} className="trace-actions">
            <button type="submit" className="secondary" data-testid="reset-rate-limit-btn">清除该题频控锁</button>
          </form>
        )}
      </section>

      <section className="panel" data-testid="trace-steps">
        <div className="section-heading">
          <div>
            <h2>步骤时间线</h2>
            <p className="subtle small">本次运行内每次模型调用与校验结果。</p>
          </div>
          <span className="badge">{trace.steps.length} 步</span>
        </div>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">#</th>
                <th scope="col">阶段</th>
                <th scope="col">模型</th>
                <th scope="col">结果</th>
                <th scope="col">规则 / 错误码</th>
                <th scope="col">耗时 / HTTP</th>
                <th scope="col">usageId / 上游 request_id</th>
              </tr>
            </thead>
            <tbody>
              {trace.steps.map((step, index) => (
                <tr key={`${step.usageId ?? step.stage}-${index}`}>
                  <td>{index + 1}</td>
                  <td className="mono">{step.stage}</td>
                  <td className="mono">{step.model ?? '—'}<small className="block subtle">{step.provider ?? ''}</small></td>
                  <td><span className={outcomeBadgeClass(step.outcome)}>{outcomeLabel(step.outcome)}</span></td>
                  <td>
                    {step.ruleCode ? <code className="mono">{step.ruleCode}</code> : step.errorCode ? <code className="mono">{step.errorCode}</code> : '—'}
                    {step.parseSite ? <small className="mono block subtle">{step.parseSite}</small> : null}
                    {step.ruleDetail ? <small className="block subtle">{step.ruleDetail}</small> : null}
                  </td>
                  <td className="mono">{durationText(step.durationMs)}<small className="block subtle">HTTP {step.httpStatus ?? '—'}</small></td>
                  <td className="mono">
                    {step.usageId ?? '—'}
                    {step.upstreamRid ? <small className="block subtle">{step.upstreamRid}</small> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {trace.steps.length === 0 && <p className="empty">本次运行未发起底层模型调用（例如在调度前被频控/门禁拦截）。</p>}
        </div>
      </section>

      {related.length > 0 && (
        <section className="panel" data-testid="trace-related">
          <div className="section-heading">
            <div>
              <h2>同一对象的最近运行</h2>
              <p className="subtle small">便于在被频控拦截时回溯前几轮为什么失败。</p>
            </div>
            <span className="badge">{related.length} 条</span>
          </div>
          <TraceTable rows={related} emptyText="没有关联记录。" />
        </section>
      )}

      <section className="panel" data-testid="trace-payloads">
        <div className="section-heading">
          <div>
            <h2>模型原始请求与输出（ai-raw.db）</h2>
            <p className="subtle small">受环境变量 SEL_DEBUG_TRACE_PAYLOAD=1 控制，测试期开启，正式期可一键关闭。</p>
          </div>
        </div>
        {!payloadEnabled ? (
          <p className="notice" data-testid="trace-payload-disabled">当前未开启原始载荷查看（SEL_DEBUG_TRACE_PAYLOAD != 1），已隐藏请求与响应正文。</p>
        ) : raws.length === 0 ? (
          <p className="empty">没有找到对应的原始模型调用记录（可能尚未开启 ai-raw.db 或已被清理）。</p>
        ) : (
          raws.map(raw => (
            <details key={raw.id} className="trace-raw" data-testid={`trace-raw-${raw.id}`}>
              <summary className="mono">
                {raw.operation} · {raw.model} · usageId={raw.id} · HTTP {raw.httpStatus ?? '—'}
                {raw.parseStatus ? ` · parse=${raw.parseStatus}${raw.parseCode ? `(${raw.parseCode})` : ''}` : ''}
              </summary>
              <div className="trace-raw-grid">
                <div>
                  <h3>脱敏请求{raw.requestTruncated ? '（已截断）' : ''}</h3>
                  <pre className="trace-pre">{JSON.stringify(raw.request, null, 2)}</pre>
                </div>
                <div>
                  <h3>原始响应{raw.responseTruncated ? '（已截断）' : ''}</h3>
                  <pre className="trace-pre">{raw.responseRaw ?? '（空响应）'}</pre>
                </div>
              </div>
            </details>
          ))
        )}
      </section>
    </Shell>
  );
}

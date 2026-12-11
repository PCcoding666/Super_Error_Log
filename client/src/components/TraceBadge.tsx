import { useState, type MouseEvent, type ReactNode } from 'react';
import type { DebugTraceBadge } from '../../../src/web/apiTypes';
import { useDevMode } from '../lib/devMode';

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fallback below */ }
  try {
    const el = document.createElement('textarea');
    el.value = text;
    el.setAttribute('readonly', '');
    el.style.position = 'fixed';
    el.style.opacity = '0';
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

export function TraceBadge(props: { trace?: DebugTraceBadge | null; label?: string; className?: string }): ReactNode {
  const [devMode] = useDevMode();
  const [copied, setCopied] = useState(false);
  if (!devMode || !props.trace) return null;
  const { trace } = props;
  const meta: string[] = [trace.outcome];
  if (trace.ruleCode) meta.push(`rule=${trace.ruleCode}`);
  else if (trace.errorCode) meta.push(`err=${trace.errorCode}`);
  if (trace.ruleDetail) meta.push(trace.ruleDetail);
  if (trace.lastFailureRule) meta.push(`last=${trace.lastFailureRule}`);

  const onCopy = (event: MouseEvent<HTMLButtonElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    void copyText(trace.traceId).then(ok => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className={`trace-badge${props.className ? ` ${props.className}` : ''}`} data-testid="trace-badge" data-outcome={trace.outcome} data-trace-id={trace.traceId}>
      <span className="trace-badge-id">
        {props.label ? `${props.label} ` : ''}编号 {trace.traceId}
      </span>
      <button type="button" className="trace-badge-copy" onClick={onCopy} data-testid="trace-copy">
        {copied ? '已复制' : '复制'}
      </button>
      {trace.outcome !== 'succeeded' || trace.ruleCode ? (
        <span className="trace-badge-meta">{meta.join(' · ')}</span>
      ) : null}
    </div>
  );
}

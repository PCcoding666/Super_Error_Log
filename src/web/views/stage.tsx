import type { ReactNode } from 'react';
import { stageChoices } from '../../classification/itemCategories.js';
import { ACCOUNT_ROLE_LABELS, type AccountRole } from '../../studentHost/accountRole.js';
import { STAGES } from '../../classification/stages.js';
import { UNSUPPORTED_SUBJECT_MESSAGE } from '../../materials/subjects.js';
import { Page, Phrased, Problem } from './layout.js';

/**
 * First entry of a new account: choose 初中 or 高中 before the notebook. No default is preselected.
 * 标题里的「初中」「高中」各自用 .q 保持在同一行，怎么断行都不会把这两个词拆开。
 * 只包两个字的词，不包半句话：字号放大到 200%、屏幕只有 320 宽时也不会把标题撑出屏幕。
 */
export function StageChoicePage(props: { error?: string | null }): ReactNode {
  return (
    <Page title="选择学段" back={null} showSettings={false}>
      <h1>你现在读<span className="q">初中</span>还是<span className="q">高中</span>？</h1>
      {props.error ? <Problem title="还没选好" detail={props.error} /> : null}
      <p className="lead">错题会按这个学段整理章节。以后可以在设置里改。</p>
      <p className="hint" data-testid="stage-subjects">{UNSUPPORTED_SUBJECT_MESSAGE}</p>
      <form method="post" action="/s/stage" className="material-surface" data-testid="stage-choice">
        <div className="btn-stack">
          {STAGES.map(stage => <button key={stage} className="btn primary" type="submit" name="grade" value={stage}>{stage}</button>)}
        </div>
      </form>
    </Page>
  );
}

/** 设置页的邀请码到期提醒（网关只在 7 天内到期或已没有可用码时给出）。 */
function InviteExpiryNotice(props: { inviteExpires: string | null | undefined }): ReactNode {
  if (!props.inviteExpires) return null;
  const expiry = props.inviteExpires === 'none' ? null : new Date(props.inviteExpires);
  const days = expiry ? Math.ceil((expiry.getTime() - Date.now()) / 86_400_000) : 0;
  return (
    <div className="card tone-orange" role="alert" data-testid="invite-expiring">
      <p><b>{days <= 0 ? '你的邀请码已经过期了。' : `你的邀请码 ${days} 天后（${expiry!.toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai', month: 'long', day: 'numeric' })}）到期。`}</b></p>
      <p>这台手机还能继续用。换手机或换浏览器时要用邀请码登录，现在换一个新的吧。</p>
      <form method="post" action="/s/account/regenerate"><button type="submit" className="btn" data-testid="regenerate-invitation" data-key="regenerate-invitation">一键换新邀请码</button></form>
    </div>
  );
}

export function SettingsPage(props: { studentHostWorker?: boolean; accountRole?: AccountRole | null; grade?: string; error?: string; inviteExpires?: string | null }): ReactNode {
  return (
    <Page title="设置" showSettings={false} bodyClass="settings-page">
      <h1>设置</h1>
      {props.error ? <Problem title="设置没有保存" detail={props.error} /> : null}
      {props.studentHostWorker ? <InviteExpiryNotice inviteExpires={props.inviteExpires} /> : null}
      <form method="post" action="/s/settings/grade" className="inset-group" data-submit-on-change="">
        <div className="popup-row">
          <label htmlFor="student-grade">我的学段</label>
          <span className="popup-value"><select id="student-grade" name="grade" defaultValue={props.grade ?? '初中'}>{stageChoices(props.grade).map(grade => <option key={grade} value={grade}>{grade}</option>)}</select></span>
        </div>
        <button type="submit" className="btn secondary no-js-only">保存学段</button>
      </form>
      <p className="hint group-footer">新收录的题目默认使用这个学段。已有题目的学段可在题目详情里单独修改。</p>
      <div className="inset-group">
      <dl className="settings-list">
        {props.accountRole ? (
          <div className="settings-row">
            <dt>账号身份</dt>
            <dd data-testid="account-role">{ACCOUNT_ROLE_LABELS[props.accountRole]}</dd>
          </div>
        ) : null}
        <div className="settings-row">
          <dt>服务连接</dt>
          <dd className="settings-connection">
            <span role="status" data-testid="connection-ok" data-connection-status="">已连接</span>
            <button className="link-btn hidden" type="button" data-connection-retry="" data-key="connection-retry">重试</button>
          </dd>
        </div>
      </dl>
      {props.studentHostWorker ? <a className="settings-link" href="/s/account" data-testid="settings-my-invite" data-key="settings-my-invite">我的邀请码<span className="chev" aria-hidden="true">›</span></a> : null}
      <a className="settings-link" href="/s/install" data-key="settings-install"><Phrased text="怎么放到主屏幕" /><span className="chev" aria-hidden="true">›</span></a>
      </div>
      {props.studentHostWorker ? (
        <form method="post" action="/s/logout" className="settings-logout">
          <button className="link-btn" type="submit" data-testid="logout" data-key="logout">退出登录</button>
          <p className="hint">退出后需重新输入邀请码，学习记录会保留。</p>
        </form>
      ) : null}
    </Page>
  );
}

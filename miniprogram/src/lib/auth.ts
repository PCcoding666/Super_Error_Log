import { API_ORIGIN } from './config';
import type { ApiError } from './types';

const TOKEN_KEY = 'sel_mp_token';
const SERVICE_ID_KEY = 'sel_mp_service_id';
const EXPIRES_AT_KEY = 'sel_mp_expires_at';
const WECHAT_BOUND_KEY = 'sel_mp_wechat_bound';
const DEV_MODE_KEY = 'sel_mp_dev_mode';
const EXPLICIT_LOGOUT_KEY = 'sel_mp_explicit_logout';

const sessionResetListeners = new Set<() => void>();

export function onSessionReset(fn: () => void): () => void {
  sessionResetListeners.add(fn);
  return () => sessionResetListeners.delete(fn);
}

function notifySessionReset(): void {
  for (const fn of sessionResetListeners) {
    try { fn(); } catch { /* ignore */ }
  }
}

export function isExplicitLogout(): boolean {
  try {
    return wx.getStorageSync(EXPLICIT_LOGOUT_KEY) === '1';
  } catch {
    return false;
  }
}

export function setExplicitLogout(flag: boolean): void {
  try {
    if (flag) wx.setStorageSync(EXPLICIT_LOGOUT_KEY, '1');
    else wx.removeStorageSync(EXPLICIT_LOGOUT_KEY);
  } catch {
    /* ignore */
  }
}

export interface SessionInfo {
  token: string;
  serviceId: string;
  expiresAt: string;
  wechatBound?: boolean;
}

export class AuthError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly retryAfterSeconds = 0,
  ) {
    super(message);
    this.name = 'AuthError';
  }
}

export function getToken(): string {
  try {
    return String(wx.getStorageSync(TOKEN_KEY) || '');
  } catch {
    return '';
  }
}

export function hasSession(): boolean {
  const token = getToken();
  if (!token) return false;
  try {
    const expiresAt = String(wx.getStorageSync(EXPIRES_AT_KEY) || '');
    if (expiresAt && Date.parse(expiresAt) <= Date.now()) {
      clearSession();
      return false;
    }
  } catch {
    /* ignore */
  }
  return true;
}

export function saveSession(info: SessionInfo): void {
  const prevToken = getToken();
  if (prevToken && prevToken !== info.token) {
    notifySessionReset();
  }
  setExplicitLogout(false);
  wx.setStorageSync(TOKEN_KEY, info.token);
  wx.setStorageSync(SERVICE_ID_KEY, info.serviceId);
  wx.setStorageSync(EXPIRES_AT_KEY, info.expiresAt);
  if (typeof info.wechatBound === 'boolean') {
    wx.setStorageSync(WECHAT_BOUND_KEY, info.wechatBound ? '1' : '0');
  }
}

export function clearSession(): void {
  try {
    wx.removeStorageSync(TOKEN_KEY);
    wx.removeStorageSync(SERVICE_ID_KEY);
    wx.removeStorageSync(EXPIRES_AT_KEY);
    wx.removeStorageSync(WECHAT_BOUND_KEY);
  } catch {
    /* ignore */
  }
  notifySessionReset();
}

export function getDevMode(): boolean {
  try {
    return wx.getStorageSync(DEV_MODE_KEY) === '1';
  } catch {
    return false;
  }
}

export function setDevMode(enabled: boolean): void {
  try {
    wx.setStorageSync(DEV_MODE_KEY, enabled ? '1' : '0');
  } catch {
    /* ignore */
  }
}

export function wxLogin(): Promise<string> {
  return new Promise((resolve, reject) => {
    wx.login({
      success: res => {
        if (res.code) resolve(res.code);
        else reject(new AuthError(0, 'wx_login_failed', '未能获取微信登录凭证，请重试。'));
      },
      fail: () => reject(new AuthError(0, 'wx_login_failed', '微信登录调起失败，请重试。')),
    });
  });
}

function postJson<T>(url: string, data: Record<string, unknown>, extraHeaders: Record<string, string> = {}): Promise<T> {
  return new Promise((resolve, reject) => {
    wx.request({
      url,
      method: 'POST',
      data,
      header: {
        accept: 'application/json',
        'content-type': 'application/json',
        ...extraHeaders,
      },
      timeout: 20_000,
      success: res => {
        const body = res.data as T | ApiError | undefined;
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(body as T);
          return;
        }
        const err = (body as ApiError | undefined)?.error;
        const retryHeader = res.header?.['Retry-After'] ?? res.header?.['retry-after'];
        const retryAfter = retryHeader ? Math.max(0, Number(retryHeader) || 0) : 0;
        reject(new AuthError(
          res.statusCode,
          err?.code ?? 'auth_failed',
          err?.message ?? '暂时连不上服务器，请稍后再试。',
          retryAfter,
        ));
      },
      fail: () => reject(new AuthError(0, 'network_error', '暂时连不上服务器，请检查网络后再试。')),
    });
  });
}

export type WechatLoginResult =
  | { status: 'ok'; token: string; serviceId: string; expiresAt: string; wechatBound: true }
  | { status: 'unbound'; bindTicket: string };

export async function wechatLogin(): Promise<WechatLoginResult> {
  const jsCode = await wxLogin();
  const res = await postJson<WechatLoginResult>(`${API_ORIGIN}/s/native/wechat/login`, { jsCode });
  if (res.status === 'ok') {
    saveSession(res);
  }
  return res;
}

export async function wechatBind(bindTicket: string, code: string): Promise<SessionInfo> {
  const res = await postJson<{
    status: 'ok';
    token: string;
    serviceId: string;
    expiresAt: string;
    wechatBound: boolean;
  }>(`${API_ORIGIN}/s/native/wechat/bind`, { bindTicket, code });
  saveSession(res);
  return res;
}

export async function inviteLogin(code: string): Promise<SessionInfo> {
  const res = await postJson<{
    token: string;
    serviceId: string;
    expiresAt: string;
  }>(`${API_ORIGIN}/s/native/login`, { code, deviceInfo: 'WeChatMiniProgram' });
  saveSession(res);
  return res;
}

export async function logout(): Promise<void> {
  const token = getToken();
  setExplicitLogout(true);
  clearSession();
  if (!token) return;
  try {
    await postJson<void>(`${API_ORIGIN}/s/native/logout`, {}, { authorization: `Bearer ${token}` });
  } catch {
    /* ignore */
  }
}

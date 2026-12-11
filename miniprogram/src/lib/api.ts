import { clearSession, getToken } from './auth';
import { API_ORIGIN, CLIENT_BUILD } from './config';
import type {
  ApiError,
  DiscardResponse,
  FigureDataResponse,
  IntakeCandidateDetail,
  IntakeResponse,
  ItemAnswerPhoto,
  ItemDetailResponse,
  ItemExplainer,
  ItemInsight,
  ItemRemark,
  NativeAccountResponse,
  NotebookResponse,
  SettingsResponse,
  UploadModeResponse,
} from './types';

export class RequestError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public requestId: string | null = null,
  ) {
    super(message);
    this.name = 'RequestError';
  }
}

let redirectingToLogin = false;
const reportedWindow = new Map<string, number>();

export function resetLoginRedirectGuard(): void {
  redirectingToLogin = false;
}

function redirectToLogin(): void {
  if (redirectingToLogin) return;
  redirectingToLogin = true;
  clearSession();
  wx.reLaunch({
    url: '/pages/login/login',
    complete: () => {
      setTimeout(() => { redirectingToLogin = false; }, 1000);
    },
  });
}

export function reportClientError(
  kind: string,
  meta: { code?: string; message?: string; route?: string; rid?: string | null; status?: number; retryable?: boolean } = {},
): void {
  const token = getToken();
  if (!token) return;
  const route = meta.route ?? '/mp';
  const key = `${kind}:${meta.code ?? ''}:${route}`;
  const now = Date.now();
  const last = reportedWindow.get(key) ?? 0;
  if (now - last < 60_000) return;
  reportedWindow.set(key, now);
  wx.request({
    url: `${API_ORIGIN}/s/native/web/api/client-log`,
    method: 'POST',
    header: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    data: {
      events: [{
        kind,
        code: meta.code,
        message: meta.message?.slice(0, 200),
        route,
        rid: meta.rid ?? undefined,
        status: meta.status,
        retryable: meta.retryable,
        build: CLIENT_BUILD,
        online: true,
        visible: true,
      }],
    },
  });
}

function requestRaw<T>(
  fullUrl: string,
  options: {
    method?: 'GET' | 'POST';
    data?: Record<string, unknown> | ArrayBuffer;
    headers?: Record<string, string>;
    timeout?: number;
    skipAuthRedirect?: boolean;
  } = {},
): Promise<T> {
  const token = getToken();
  if (!token) {
    if (!options.skipAuthRedirect) redirectToLogin();
    return Promise.reject(new RequestError(401, 'unauthorized', '登录已失效，请重新登录。'));
  }
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {
    accept: 'application/json',
    authorization: `Bearer ${token}`,
    ...(options.headers ?? {}),
  };
  if (method === 'POST' && options.data && !(options.data instanceof ArrayBuffer) && !headers['content-type']) {
    headers['content-type'] = 'application/json';
  }
  return new Promise<T>((resolve, reject) => {
    wx.request({
      url: fullUrl,
      method,
      data: options.data,
      header: headers,
      timeout: options.timeout ?? 25_000,
      success: res => {
        const rid = (res.header?.['x-sel-request-id'] ?? res.header?.['X-Sel-Request-Id'] ?? null) as string | null;
        if (res.statusCode === 401) {
          if (!options.skipAuthRedirect && getToken() === token) redirectToLogin();
          const body = res.data as ApiError | undefined;
          reject(new RequestError(401, body?.error?.code ?? 'unauthorized', body?.error?.message ?? '登录已失效，请重新登录。', body?.error?.requestId ?? rid));
          return;
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(res.data as T);
          return;
        }
        const body = res.data as ApiError | undefined;
        const code = body?.error?.code ?? `http_${res.statusCode}`;
        const message = body?.error?.message ?? '暂时连不上，稍后再试。';
        const requestId = body?.error?.requestId ?? rid;
        if (res.statusCode >= 500 && getToken() === token) {
          reportClientError('api_server_error', { code, status: res.statusCode, rid: requestId, route: fullUrl.replace(API_ORIGIN, '') });
        }
        reject(new RequestError(res.statusCode, code, message, requestId));
      },
      fail: () => {
        if (getToken() === token) {
          reportClientError('api_network_error', { code: 'network', route: fullUrl.replace(API_ORIGIN, '') });
        }
        reject(new RequestError(0, 'network', '暂时连不上，检查网络后再试。'));
      },
    });
  });
}

function callWebApi<T>(path: string, options?: Parameters<typeof requestRaw>[1]): Promise<T> {
  return requestRaw<T>(`${API_ORIGIN}/s/native/web/api${path}`, options);
}

function buildQuery(params: Record<string, string | number | undefined>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === '') continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

export const api = {
  notebook: (query: Record<string, string>) =>
    callWebApi<NotebookResponse>(`/notebook${buildQuery(query)}`),
  item: (id: string) =>
    callWebApi<ItemDetailResponse>(`/items/${encodeURIComponent(id)}`),
  discard: (ids: string[]) =>
    callWebApi<DiscardResponse>('/items/discard', { method: 'POST', data: { ids } }),
  restore: (id: string) =>
    callWebApi<{ ok: true }>(`/items/${encodeURIComponent(id)}/restore`, { method: 'POST', data: {} }),
  insight: (id: string) =>
    callWebApi<ItemInsight>(`/items/${encodeURIComponent(id)}/insight`),
  requestInsight: (id: string, retry = false) =>
    callWebApi<ItemInsight>(`/items/${encodeURIComponent(id)}/insight`, { method: 'POST', data: { retry } }),
  figureData: (id: string) =>
    callWebApi<FigureDataResponse>(`/items/${encodeURIComponent(id)}/figure-data`),
  explainer: (id: string) =>
    callWebApi<ItemExplainer>(`/items/${encodeURIComponent(id)}/explainer`),
  requestExplainer: (id: string, retry = false) =>
    callWebApi<ItemExplainer>(`/items/${encodeURIComponent(id)}/explainer`, { method: 'POST', data: { retry } }),
  editText: (id: string, revision: number, target: string, text: string) =>
    callWebApi<{ revision: number }>(`/items/${encodeURIComponent(id)}/text`, { method: 'POST', data: { revision, target, text } }),
  addAnswerPhoto: (id: string, jpegBytes: ArrayBuffer) =>
    callWebApi<{ photo: ItemAnswerPhoto }>(`/items/${encodeURIComponent(id)}/answer-photos`, {
      method: 'POST',
      data: jpegBytes,
      headers: { 'content-type': 'image/jpeg' },
      timeout: 60_000,
    }),
  editAnswerPhoto: (id: string, photoId: string, text: string) =>
    callWebApi<{ photo: ItemAnswerPhoto }>(`/items/${encodeURIComponent(id)}/answer-photos/${encodeURIComponent(photoId)}`, {
      method: 'POST',
      data: { text },
    }),
  retryAnswerPhoto: (id: string, photoId: string) =>
    callWebApi<{ ok: true }>(`/items/${encodeURIComponent(id)}/answer-photos/${encodeURIComponent(photoId)}/retry`, { method: 'POST', data: {} }),
  deleteAnswerPhoto: (id: string, photoId: string) =>
    callWebApi<{ ok: true }>(`/items/${encodeURIComponent(id)}/answer-photos/${encodeURIComponent(photoId)}/delete`, { method: 'POST', data: {} }),
  remark: (id: string, text: string) =>
    callWebApi<{ remark: ItemRemark }>(`/items/${encodeURIComponent(id)}/remark`, { method: 'POST', data: { text } }),
  category: (id: string, values: { grade: string; subject: string; chapter: string }) =>
    callWebApi<{ ok: true }>(`/items/${encodeURIComponent(id)}/category`, { method: 'POST', data: values }),
  settings: () =>
    callWebApi<SettingsResponse>('/settings'),
  grade: (grade: string) =>
    callWebApi<{ ok: true }>('/settings/grade', { method: 'POST', data: { grade } }),
  intake: (query: Record<string, string> = {}) =>
    callWebApi<IntakeResponse>(`/intake${buildQuery(query)}`),
  uploadMode: () =>
    callWebApi<UploadModeResponse>('/upload'),
  select: (photoId: string, ids: string[]) =>
    callWebApi<{ ok: true; included: number; pending?: number; skipped: number }>(
      `/intake/photos/${encodeURIComponent(photoId)}/select`,
      { method: 'POST', data: { ids } },
    ),
  dismissCandidates: (photoId: string, ids: string[]) =>
    callWebApi<DiscardResponse>(
      `/intake/photos/${encodeURIComponent(photoId)}/dismiss-candidates`,
      { method: 'POST', data: { ids } },
    ),
  candidateDetail: (questionId: string, revision: number) =>
    callWebApi<IntakeCandidateDetail>(`/intake/candidates/${encodeURIComponent(questionId)}?revision=${revision}`),
  retryPhoto: (photoId: string) =>
    callWebApi<{ ok: true }>(`/intake/photos/${encodeURIComponent(photoId)}/retry`, { method: 'POST', data: {} }),
  dismissPhoto: (photoId: string) =>
    callWebApi<{ ok: true }>(`/intake/photos/${encodeURIComponent(photoId)}/dismiss`, { method: 'POST', data: {} }),
  account: () =>
    requestRaw<NativeAccountResponse>(`${API_ORIGIN}/s/native/account`),
  unbindWechat: () =>
    requestRaw<{ ok: true; wechatBound: false }>(`${API_ORIGIN}/s/native/wechat/unbind`, { method: 'POST', data: {} }),
  bindCurrentWechat: (jsCode: string) =>
    requestRaw<{ ok: true; wechatBound: true }>(`${API_ORIGIN}/s/native/wechat/bind-current`, { method: 'POST', data: { jsCode } }),
};

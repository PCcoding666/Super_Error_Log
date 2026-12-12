import crypto from 'node:crypto';

export type WechatAuthErrorCode = 'invalid_js_code' | 'wechat_upstream_error';

export class WechatAuthError extends Error {
  constructor(public readonly code: WechatAuthErrorCode, message: string) {
    super(message);
    this.name = 'WechatAuthError';
  }
}

export interface WechatCodeExchanger {
  exchange(jsCode: string): Promise<{ openid: string }>;
}

const WECHAT_SESSION_URL = 'https://api.weixin.qq.com/sns/jscode2session';
const WECHAT_TIMEOUT_MS = 10_000;
const INVALID_CODE_ERRCODES = new Set([40029, 40163, 40226]);

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function createMockWechatExchanger(): WechatCodeExchanger {
  return {
    async exchange(jsCode: string): Promise<{ openid: string }> {
      if (typeof jsCode !== 'string' || !jsCode.startsWith('mock:') || jsCode.length <= 5 || jsCode.length > 128) {
        throw new WechatAuthError('invalid_js_code', '微信授权无效或已过期，请重试。');
      }
      return { openid: `mock_openid_${jsCode.slice(5)}` };
    },
  };
}

export function createWechatExchangerFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): WechatCodeExchanger | null {
  const appId = env.SEL_WECHAT_APPID?.trim();
  const appSecret = env.SEL_WECHAT_APPSECRET?.trim();
  if (appId && appSecret) {
    return {
      async exchange(jsCode: string): Promise<{ openid: string }> {
        const trimmed = typeof jsCode === 'string' ? jsCode.trim() : '';
        if (!trimmed || trimmed.length > 256) {
          throw new WechatAuthError('invalid_js_code', '微信授权无效或已过期，请重试。');
        }
        const params = new URLSearchParams({
          appid: appId,
          secret: appSecret,
          js_code: trimmed,
          grant_type: 'authorization_code',
        });
        let response: Response;
        try {
          response = await fetchImpl(`${WECHAT_SESSION_URL}?${params.toString()}`, {
            method: 'GET',
            headers: { accept: 'application/json' },
            signal: AbortSignal.timeout(WECHAT_TIMEOUT_MS),
          });
        } catch {
          throw new WechatAuthError('wechat_upstream_error', '微信登录服务连接超时，请稍后再试。');
        }
        if (!response.ok) {
          throw new WechatAuthError('wechat_upstream_error', '微信登录服务暂时不可用，请稍后再试。');
        }
        let body: { openid?: unknown; errcode?: unknown } | null = null;
        try {
          body = await response.json() as { openid?: unknown; errcode?: unknown };
        } catch {
          throw new WechatAuthError('wechat_upstream_error', '微信登录返回异常，请稍后再试。');
        }
        const errcode = typeof body?.errcode === 'number' ? body.errcode : 0;
        if (errcode !== 0) {
          if (INVALID_CODE_ERRCODES.has(errcode)) {
            throw new WechatAuthError('invalid_js_code', '微信授权无效或已过期，请重试。');
          }
          throw new WechatAuthError('wechat_upstream_error', '微信登录校验失败，请稍后再试。');
        }
        if (typeof body?.openid !== 'string' || !body.openid.trim()) {
          throw new WechatAuthError('wechat_upstream_error', '微信登录返回缺少用户标识，请稍后再试。');
        }
        return { openid: body.openid.trim() };
      },
    };
  }
  if (env.SEL_AI_MODE === 'mock') {
    return createMockWechatExchanger();
  }
  return null;
}

const DEFAULT_TICKET_TTL_MS = 10 * 60 * 1000;
const MAX_TICKETS = 2000;

export class BindTicketStore {
  private readonly tickets = new Map<string, { openid: string; expiresAt: number }>();

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly ttlMs = DEFAULT_TICKET_TTL_MS,
    private readonly maxSize = MAX_TICKETS,
  ) {}

  private sweep(nowMs: number): void {
    for (const [key, entry] of this.tickets) {
      if (nowMs >= entry.expiresAt) this.tickets.delete(key);
    }
  }

  issue(openid: string): string {
    const nowMs = this.now();
    this.sweep(nowMs);
    while (this.tickets.size >= this.maxSize) {
      const oldest = this.tickets.keys().next().value;
      if (oldest === undefined) break;
      this.tickets.delete(oldest);
    }
    const ticket = crypto.randomBytes(32).toString('base64url');
    this.tickets.set(sha256(ticket), { openid, expiresAt: nowMs + this.ttlMs });
    return ticket;
  }

  peek(ticket: string): string | null {
    if (typeof ticket !== 'string' || ticket.length === 0 || ticket.length > 512) return null;
    const key = sha256(ticket);
    const entry = this.tickets.get(key);
    if (!entry) return null;
    if (this.now() >= entry.expiresAt) {
      this.tickets.delete(key);
      return null;
    }
    return entry.openid;
  }

  consume(ticket: string): void {
    if (typeof ticket !== 'string' || ticket.length === 0 || ticket.length > 512) return;
    this.tickets.delete(sha256(ticket));
  }
}

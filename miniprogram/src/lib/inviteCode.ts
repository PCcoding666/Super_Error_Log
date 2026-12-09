const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 12;

export function normalizeInvitationCodeInput(raw: string): string | null {
  const cleaned = raw.toUpperCase().replace(/[\s-]+/g, '');
  if (cleaned.length !== CODE_LENGTH) return null;
  for (const ch of cleaned) {
    if (!CODE_ALPHABET.includes(ch)) return null;
  }
  return cleaned;
}

export function formatInvitationCode(normalized: string): string {
  return [normalized.slice(0, 4), normalized.slice(4, 8), normalized.slice(8, 12)].join('-');
}

/**
 * 从扫码内容或粘贴文本提取邀请码：支持裸码、带短横线/空格，以及
 * `https://study.pccoding666.com/s/?code=XXXX-XXXX-XXXX`（或 `/s/login?code=...`）。
 */
export function extractInvitationCode(raw: string): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  const direct = normalizeInvitationCodeInput(trimmed);
  if (direct) return formatInvitationCode(direct);
  const queryMatch = /[?&]code=([^&#]+)/i.exec(trimmed);
  if (queryMatch?.[1]) {
    let decoded = queryMatch[1];
    try { decoded = decodeURIComponent(decoded); } catch { /* ignore */ }
    const fromQuery = normalizeInvitationCodeInput(decoded);
    if (fromQuery) return formatInvitationCode(fromQuery);
  }
  return null;
}

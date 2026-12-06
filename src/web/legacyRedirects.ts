import type { NextFunction, Request, Response } from 'express';

/**
 * Issue #217: the student UI is the Ionic SPA (`client/`, served at /s/, /s/new, /s/q/:id, /s/me).
 * The old server-rendered pages under src/web/views/ stay in the codebase (their POST endpoints and
 * image routes still work), but their GET pages must never render again. This single, explicit table
 * 303-redirects every legacy GET page that has an SPA replacement. It is mounted in createWebClientRouter
 * before the materials router and the legacy page handlers, so there is exactly one place to review.
 *
 * Rules:
 * - GET only. HEAD /s/settings is the connectivity probe in clientScript.ts (`redirect:'error'`,
 *   requires `r.ok`), so HEAD keeps the old 2xx behaviour. POST/PUT/DELETE are never redirected.
 * - Nothing from the query string is preserved; the only id that matters is the one in the path
 *   (/s/items/:id → /s/q/:id).
 * - Image/crop/asset routes (/s/img/*, /s/materials/assets/*, /s/materials/fragments/*,
 *   /s/practice/:pid/:itemId/work/:wid/image, /s/practice/:pid/submission/:id/image), the JSON APIs,
 *   the still server-rendered pages (/s/account, /s/install, /s/materials/questions/:id, …) and the
 *   SPA shell paths are NOT in this table and keep working.
 */
const LEGACY_GET_REDIRECTS: ReadonlyArray<{ readonly match: RegExp; readonly location: string }> = [
  // 旧错题本 → SPA 错题本；题目详情及其编辑页 → SPA 详情页（保留路径里的题目 id）。
  { match: /^\/items\/?$/i, location: '/s/' },
  { match: /^\/items\/([^/]+)\/edit\/?$/i, location: '/s/q/$1' },
  { match: /^\/items\/([^/]+)\/fix\/?$/i, location: '/s/q/$1' },
  { match: /^\/items\/([^/]+)\/category\/?$/i, location: '/s/q/$1' },
  { match: /^\/items\/([^/]+)\/?$/i, location: '/s/q/$1' },
  // 旧设置页 → SPA 设置页（GET；HEAD 仍是页面脚本的连接探测）。
  { match: /^\/settings\/?$/i, location: '/s/me' },
  // 旧录入 / 勾选 / 材料列表 → SPA 录入态。
  { match: /^\/photos\/?$/i, location: '/s/new' },
  { match: /^\/photos\/([^/]+)\/?$/i, location: '/s/new' },
  { match: /^\/capture\/?$/i, location: '/s/new' },
  { match: /^\/materials\/?$/i, location: '/s/new' },
  // 练习模块整体「即将推出」：旧练习 / 打印 / 录结果 / 结果页一律回 SPA 错题本。
  { match: /^\/practices\/?$/i, location: '/s/' },
  { match: /^\/practice\/([^/]+)\/submit\/?$/i, location: '/s/' },
  { match: /^\/practice\/([^/]+)\/feedback\/?$/i, location: '/s/' },
  { match: /^\/practice\/([^/]+)\/?$/i, location: '/s/' },
  { match: /^\/choose\/?$/i, location: '/s/' },
  { match: /^\/why(?:\/.*)?$/i, location: '/s/' },
  { match: /^\/print\/([^/]+)\/sheet\/?$/i, location: '/s/' },
  { match: /^\/print\/([^/]+)\/?$/i, location: '/s/' },
  { match: /^\/record\/([^/]+)\/?$/i, location: '/s/' },
  { match: /^\/results\/([^/]+)\/?$/i, location: '/s/' },
];

/** Express middleware; `request.path` is relative to the /s mount. */
export function legacyPageRedirect(request: Request, response: Response, next: NextFunction): void {
  if (request.method !== 'GET') { next(); return; }
  for (const { match, location } of LEGACY_GET_REDIRECTS) {
    const found = request.path.match(match);
    if (found) {
      response.redirect(303, found[1] === undefined ? location : location.replace('$1', found[1]));
      return;
    }
  }
  next();
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { MOCK_TRANSCRIPT } from '../../src/ai/asr.js';
import { RateLimiter } from '../../src/mobile/rateLimit.js';
import { StudentRegistry } from '../../src/studentHost/registry.js';
import { createStudentHostGateway, NATIVE_PROTOCOL_VERSION, type StudentHostGateway } from '../../src/studentHost/router.js';
import { createMockWechatExchanger, type WechatCodeExchanger } from '../../src/studentHost/wechatAuth.js';
import { StudentWorkerPool } from '../../src/studentHost/workers.js';

const healthOnlyWorkerScript = fileURLToPath(new URL('../helpers/healthOnlyWorker.mjs', import.meta.url));
const builtWorkerScript = fileURLToPath(new URL('../../dist/studentHost/worker.js', import.meta.url));

const roots: string[] = [];
const gateways: StudentHostGateway[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(gateways.splice(0).map(g => g.close()));
  await Promise.all(servers.splice(0).map(s => new Promise<void>(resolve => s.close(() => resolve()))));
  roots.splice(0).forEach(r => fs.rmSync(r, { recursive: true, force: true }));
});

interface HostSetup {
  base: string;
  registry: StudentRegistry;
  pool: StudentWorkerPool;
}

async function setupWechatHost(options: {
  wechatExchanger?: WechatCodeExchanger | null;
  legacyCapture?: boolean;
  lightweightWorker?: boolean;
} = {}): Promise<HostSetup> {
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sel-wx-'));
  roots.push(hostDir);
  const registry = StudentRegistry.open(hostDir);
  const workerOpts = options.lightweightWorker
    ? { workerScript: healthOnlyWorkerScript, execArgv: [] as string[] }
    : fs.existsSync(builtWorkerScript)
      ? { workerScript: builtWorkerScript, execArgv: [] as string[] }
      : {};
  const pool = new StudentWorkerPool({
    dirFor: studentId => registry.studentDir(studentId),
    startTimeoutMs: 60_000,
    ...workerOpts,
    env: {
      SEL_STUDENT_WORKER_FAKE: '1',
      SEL_AI_MODE: 'mock',
      ...(options.legacyCapture ? { SEL_E2E_LEGACY_CAPTURE: '1' } : {}),
    },
  });
  const gateway = await createStudentHostGateway({
    hostDir,
    registry,
    pool,
    failureDelayMs: 0,
    wechatExchanger: options.wechatExchanger === undefined ? createMockWechatExchanger() : options.wechatExchanger,
  });
  gateways.push(gateway);
  const app = express();
  app.disable('x-powered-by');
  app.use('/s', gateway.router({ limiter: new RateLimiter(), ipOf: req => req.socket.remoteAddress ?? 'unknown' }));
  app.use((_req, res) => res.status(404).json({ error: { code: 'not_found', message: '接口不存在。' } }));
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise<void>(resolve => server.once('listening', resolve));
  return { base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, registry, pool };
}

function wxClient(base: string, token?: string) {
  const headers = (extra: Record<string, string> = {}): Record<string, string> => ({
    'user-agent': 'MicroMessenger/8.0.50 MiniProgram',
    accept: 'application/json',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...extra,
  });
  return {
    get: (pathname: string) => fetch(`${base}${pathname}`, { headers: headers(), redirect: 'manual' }),
    postJson: (pathname: string, body: unknown, extra: Record<string, string> = {}) =>
      fetch(`${base}${pathname}`, {
        method: 'POST',
        headers: headers({ 'content-type': 'application/json', ...extra }),
        body: JSON.stringify(body),
        redirect: 'manual',
      }),
    postRaw: (pathname: string, body: BodyInit, extra: Record<string, string> = {}) =>
      fetch(`${base}${pathname}`, {
        method: 'POST',
        headers: headers(extra),
        body,
        redirect: 'manual',
      }),
  };
}

async function waitFor<T>(fn: () => Promise<T | null | undefined>, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error('Timed out waiting for condition');
}

describe('微信小程序网关与共用后端', () => {
  it('未配置微信 AppID/AppSecret 时 /s/native/wechat/* 返回 503，且连续无效 jsCode 触发按 IP 429 限流不打穿上游', async () => {
    const env = await setupWechatHost({ wechatExchanger: null });
    const res = await wxClient(env.base).postJson('/s/native/wechat/login', { jsCode: 'mock:user1' });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: 'wechat_not_configured' } });

    let upstreamCalls = 0;
    const countingExchanger: WechatCodeExchanger = {
      async exchange(jsCode: string) {
        upstreamCalls += 1;
        return createMockWechatExchanger().exchange(jsCode);
      },
    };
    const rateEnv = await setupWechatHost({ wechatExchanger: countingExchanger, lightweightWorker: true });
    const client = wxClient(rateEnv.base);
    let lastRes: Response | null = null;
    for (let i = 0; i < 12; i += 1) {
      lastRes = await client.postJson('/s/native/wechat/login', { jsCode: 'bad_js_code' });
    }
    expect(lastRes!.status).toBe(429);
    expect(lastRes!.headers.get('retry-after')).toMatch(/^\d+$/);
    // 超过 10 次失败预算后的第 11、12 次直接网关拦截，不再调微信 jscode2session 上游
    expect(upstreamCalls).toBe(10);
  }, 60_000);

  it('微信登录→bindTicket绑定邀请码→限流→二次一键登录→跨号冲突拒绝→换码/找回失效→导出元数据→停用拒登', async () => {
    const env = await setupWechatHost({ lightweightWorker: true });
    const { studentId } = env.registry.createStudent();
    const { code } = env.registry.issueInvitation(studentId);
    const anon = wxClient(env.base);

    // 无效 jsCode 报错
    const badCode = await anon.postJson('/s/native/wechat/login', { jsCode: 'bad_code' });
    expect(badCode.status).toBe(400);
    expect(await badCode.json()).toMatchObject({ error: { code: 'invalid_js_code' } });

    // 未绑定返回 bindTicket
    const first = await anon.postJson('/s/native/wechat/login', { jsCode: 'mock:stu_a' });
    expect(first.status).toBe(200);
    const firstBody = await first.json() as { status: string; bindTicket: string };
    expect(firstBody.status).toBe('unbound');
    expect(firstBody.bindTicket.length).toBeGreaterThan(20);

    // 假票据被拒
    const badTicket = await anon.postJson('/s/native/wechat/bind', { bindTicket: 'fake_ticket', code });
    expect(badTicket.status).toBe(400);
    expect(await badTicket.json()).toMatchObject({ error: { code: 'invalid_ticket' } });

    // 错邀请码多次触发 429，且不消耗有效 bindTicket
    let lastWrong: Response | null = null;
    for (let i = 0; i < 12; i += 1) {
      lastWrong = await anon.postJson('/s/native/wechat/bind', { bindTicket: firstBody.bindTicket, code: 'WRONG-CODE-1234' });
    }
    expect(lastWrong!.status).toBe(429);
    expect(lastWrong!.headers.get('retry-after')).toMatch(/^\d+$/);

    // 正确邀请码绑定成功
    const bound = await anon.postJson('/s/native/wechat/bind', { bindTicket: firstBody.bindTicket, code });
    expect(bound.status).toBe(200);
    const boundBody = await bound.json() as {
      status: string;
      token: string;
      serviceId: string;
      expiresAt: string;
      protocolVersion: number;
      wechatBound: boolean;
    };
    expect(boundBody.status).toBe('ok');
    expect(boundBody.protocolVersion).toBe(NATIVE_PROTOCOL_VERSION);
    expect(boundBody.wechatBound).toBe(true);

    // 已消费的 bindTicket 不能重放
    const replay = await anon.postJson('/s/native/wechat/bind', { bindTicket: firstBody.bindTicket, code });
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ error: { code: 'invalid_ticket' } });

    // 二次 wx.login 直接一键登录并拿到同一 serviceId
    const second = await anon.postJson('/s/native/wechat/login', { jsCode: 'mock:stu_a' });
    expect(second.status).toBe(200);
    const secondBody = await second.json() as { status: string; token: string; serviceId: string; wechatBound: boolean };
    expect(secondBody.status).toBe('ok');
    expect(secondBody.serviceId).toBe(boundBody.serviceId);
    expect(secondBody.wechatBound).toBe(true);

    // 绑定当次会话可查看邀请码；二次 wx.login 免密会话按设计不持有明文邀请码（inviteCode 为 null）
    const authed = wxClient(env.base, boundBody.token);
    const acc1 = await authed.get('/s/native/account');
    expect(acc1.status).toBe(200);
    expect(await acc1.json()).toMatchObject({
      wechatBound: true,
      inviteCode: code,
      accountRole: 'student',
      accountRoleLabel: '学生',
    });

    const authedSecond = wxClient(env.base, secondBody.token);
    const accSecond = await authedSecond.get('/s/native/account');
    expect(accSecond.status).toBe(200);
    expect(await accSecond.json()).toMatchObject({
      wechatBound: true,
      inviteCode: null,
      accountRole: 'student',
    });

    // 已绑定学生 A 的微信号若尝试绑定学生 B 的邀请码（或设置页 bind-current 到 B），返回 409 拒绝改绑且不影响 A
    const studentB = env.registry.createStudent().studentId;
    const codeB = env.registry.issueInvitation(studentB).code;
    const sessionB = env.registry.redeem(codeB);
    const conflictBindCurrent = await wxClient(env.base, sessionB.sessionToken).postJson('/s/native/wechat/bind-current', {
      jsCode: 'mock:stu_a',
    });
    expect(conflictBindCurrent.status).toBe(409);
    expect(await conflictBindCurrent.json()).toMatchObject({ error: { code: 'wechat_already_bound' } });
    expect(env.registry.hasWechatBinding(studentId)).toBe(true);
    expect(env.registry.hasWechatBinding(studentB)).toBe(false);

    // 个人信息导出（account.json）包含 wechatBindings 绑定时间元数据，不含 openid 明文或哈希
    const exportOut = fs.mkdtempSync(path.join(os.tmpdir(), 'sel-wx-export-'));
    roots.push(exportOut);
    const exportedDir = env.registry.exportStudent(studentId, exportOut);
    const accountJsonRaw = fs.readFileSync(path.join(exportedDir, 'account.json'), 'utf8');
    expect(accountJsonRaw).not.toContain('mock_openid_stu_a');
    expect(accountJsonRaw).not.toContain('openid_hash');
    const accountJson = JSON.parse(accountJsonRaw) as { wechatBindings: Array<{ bound_at: string }> };
    expect(accountJson.wechatBindings).toHaveLength(1);
    expect(accountJson.wechatBindings[0]?.bound_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const unbind = await authed.postJson('/s/native/wechat/unbind', {});
    expect(unbind.status).toBe(200);
    expect(await unbind.json()).toEqual({ ok: true, wechatBound: false });

    // 趁未绑定状态拿到一张针对 mock:stu_a 的有效 bindTicket，随后重新绑回 A，验证凭旧票据绑 B 同样返回 409
    const ticketWhileUnbound = await (await anon.postJson('/s/native/wechat/login', { jsCode: 'mock:stu_a' })).json() as {
      status: string;
      bindTicket: string;
    };
    expect(ticketWhileUnbound.status).toBe('unbound');

    // 在设置页重新绑定当前微信到 A
    const rebind = await authed.postJson('/s/native/wechat/bind-current', { jsCode: 'mock:stu_a' });
    expect(rebind.status).toBe(200);
    expect(await rebind.json()).toEqual({ ok: true, wechatBound: true });

    const conflictViaTicket = await anon.postJson('/s/native/wechat/bind', {
      bindTicket: ticketWhileUnbound.bindTicket,
      code: codeB,
    });
    expect(conflictViaTicket.status).toBe(409);
    expect(await conflictViaTicket.json()).toMatchObject({ error: { code: 'wechat_already_bound' } });

    // 学生换新邀请码（regenerateOwnInvitation）会同步清除旧微信绑定
    env.registry.regenerateOwnInvitation(boundBody.token);
    const afterRegen = await anon.postJson('/s/native/wechat/login', { jsCode: 'mock:stu_a' });
    expect((await afterRegen.json() as { status: string }).status).toBe('unbound');

    // 重新绑定后，管理员找回重置（resetInvitation）同样清除微信绑定
    expect((await authed.postJson('/s/native/wechat/bind-current', { jsCode: 'mock:stu_a' })).status).toBe(200);
    const resetRes = env.registry.resetInvitation(studentId);
    expect(env.registry.hasWechatBinding(studentId)).toBe(false);
    expect(((await (await anon.postJson('/s/native/wechat/login', { jsCode: 'mock:stu_a' })).json()) as { status: string }).status).toBe('unbound');

    // 自助找回（recoverInvitation）同样清除微信绑定
    const selfReg = env.registry.registerStudent('测试学生甲', '+6581234567', { recoveryPin: '2580' });
    const tSelf = await (await anon.postJson('/s/native/wechat/login', { jsCode: 'mock:stu_self' })).json() as { bindTicket: string };
    expect((await anon.postJson('/s/native/wechat/bind', { bindTicket: tSelf.bindTicket, code: selfReg.code })).status).toBe(200);
    expect(env.registry.hasWechatBinding(selfReg.studentId)).toBe(true);
    env.registry.recoverInvitation('测试学生甲', '+6581234567', '2580');
    expect(env.registry.hasWechatBinding(selfReg.studentId)).toBe(false);
    expect(((await (await anon.postJson('/s/native/wechat/login', { jsCode: 'mock:stu_self' })).json()) as { status: string }).status).toBe('unbound');

    // 停用账号后禁止微信一键登录（且清理绑定）
    const tAgain = await (await anon.postJson('/s/native/wechat/login', { jsCode: 'mock:stu_a' })).json() as { bindTicket: string };
    expect((await anon.postJson('/s/native/wechat/bind', { bindTicket: tAgain.bindTicket, code: resetRes.code })).status).toBe(200);
    env.registry.disableStudent(studentId);
    expect(env.registry.hasWechatBinding(studentId)).toBe(false);
  }, 90_000);

  it('语音转写 POST /s/native/web/voice、材料流程直出图片、figure-data(solid/html) 与 figure-svg.png', async () => {
    const env = await setupWechatHost({ legacyCapture: false });
    const { studentId } = env.registry.createStudent();
    const { code } = env.registry.issueInvitation(studentId);
    const anon = wxClient(env.base);
    const u = await (await anon.postJson('/s/native/wechat/login', { jsCode: 'mock:stu_mat' })).json() as { bindTicket: string };
    const { token } = await (await anon.postJson('/s/native/wechat/bind', { bindTicket: u.bindTicket, code })).json() as { token: string };
    const mp = wxClient(env.base, token);

    // 选学段
    expect((await mp.postJson('/s/native/web/api/settings/grade', { grade: '高中' })).status).toBe(200);

    // 语音接口只放行 POST（GET 仍为 404）
    expect((await mp.get('/s/native/web/voice')).status).toBe(404);
    const voice = await mp.postRaw('/s/native/web/voice', new Uint8Array([1, 2, 3, 4]), { 'content-type': 'audio/aac' });
    expect(voice.status).toBe(200);
    expect(await voice.json()).toMatchObject({ text: MOCK_TRANSCRIPT });

    // 材料流程：建批次 -> 上传 -> complete
    const mode = await (await mp.get('/s/native/web/api/upload')).json() as { mode: string; draftNamespace: string };
    expect(mode.mode).toBe('materials');
    expect(mode.draftNamespace).toBeTruthy();

    const capRes = await mp.postRaw(
      '/s/native/web/materials/captures',
      JSON.stringify({ requestId: crypto.randomUUID() }),
      { 'content-type': 'application/json', 'x-draft-namespace': mode.draftNamespace },
    );
    expect(capRes.status).toBe(200);
    const cap = await capRes.json() as { id: string };

    const imgBytes = await sharp({ create: { width: 640, height: 840, channels: 3, background: '#ffffff' } }).jpeg().toBuffer();
    const form = new FormData();
    form.append('captureId', cap.id);
    form.append('hints', JSON.stringify({ captureMode: 'single' }));
    form.append('photo', new Blob([new Uint8Array(imgBytes)], { type: 'image/jpeg' }), 'paper.jpg');
    const upRes = await mp.postRaw('/s/native/web/materials/uploads', form, {
      'x-draft-namespace': mode.draftNamespace,
      'x-upload-id': crypto.randomUUID(),
    });
    expect(upRes.status).toBe(200);

    const completeRes = await mp.postRaw(
      `/s/native/web/materials/captures/${cap.id}/complete`,
      '{}',
      { 'content-type': 'application/json', 'x-draft-namespace': mode.draftNamespace },
    );
    expect([200, 204]).toContain(completeRes.status);

    // 等待出现可勾选题或已入库题
    const photo = await waitFor(async () => {
      const intake = await (await mp.get('/s/native/web/api/intake')).json() as {
        photos: Array<{ id: string; state: string; questions: Array<{ id: string }>; candidates: Array<{ id: string }> }>;
      };
      const first = intake.photos[0];
      if (!first) return null;
      if (first.questions.length > 0 || first.candidates.length > 0) return first;
      return null;
    });

    let itemId = photo.questions[0]?.id;
    if (!itemId && photo.candidates.length > 0) {
      const sel = await mp.postJson(`/s/native/web/api/intake/photos/${photo.id}/select`, { ids: [photo.candidates[0]!.id] });
      expect(sel.status).toBe(200);
      const nb = await (await mp.get('/s/native/web/api/notebook?subject=' + encodeURIComponent('数学'))).json() as {
        groups: Array<{ items: Array<{ id: string }> }>;
      };
      itemId = nb.groups.flatMap(g => g.items)[0]?.id;
      if (!itemId) {
        const intake2 = await (await mp.get('/s/native/web/api/intake')).json() as {
          photos: Array<{ questions: Array<{ id: string }> }>;
        };
        itemId = intake2.photos[0]?.questions[0]?.id;
      }
    }
    expect(itemId).toMatch(/^itm_/);

    // 验证 /s/native/web/img/item/:id 直接返回 200 image/jpeg（不再 303 重定向）
    const thumbRes = await mp.get(`/s/native/web/img/item/${itemId}?s=thumb`);
    expect(thumbRes.status).toBe(200);
    expect(thumbRes.headers.get('content-type')).toContain('image/jpeg');

    // 验证 figure-data (solid) 与 (html -> png)
    const detail = await (await mp.get(`/s/native/web/api/items/${itemId}`)).json() as { item: { id: string } };
    expect(detail.item.id).toBe(itemId);

    const dbPath = path.join(env.registry.studentDir(studentId), 'app.db');
    const solidContent = {
      answer: '2',
      solution: '连接 $AC$ 可得结果。',
      uncertain: null,
      figure: {
        kind: 'solid',
        points: { A: [0, 0, 0], B: [1, 0, 0], C: [0, 1, 0], P: [0, 0, 1] },
        edges: [['A', 'B'], ['B', 'C'], ['C', 'A'], ['P', 'A'], ['P', 'B'], ['P', 'C']],
        highlights: [{ from: 'P', to: 'A', label: '高' }],
        faces: [['A', 'B', 'C']],
        caption: '三棱锥 P-ABC',
      },
      images: 0,
    };

    // 让 worker 自己建出当前题目的 item_insight 行，再覆盖其 content_json
    await mp.postJson(`/s/native/web/api/items/${itemId}/insight`, {});
    await waitFor(async () => {
      const ins = await (await mp.get(`/s/native/web/api/items/${itemId}/insight`)).json() as { state: string };
      return ins.state === 'ready' ? ins : null;
    });

    const db2 = new DatabaseSync(dbPath, { timeout: 5000 });
    db2.prepare('UPDATE item_insight SET content_json = ? WHERE item_id = ?').run(JSON.stringify(solidContent), itemId!);
    db2.close();

    const solidFig = await mp.get(`/s/native/web/api/items/${itemId}/figure-data`);
    expect(solidFig.status).toBe(200);
    expect(await solidFig.json()).toMatchObject({
      kind: 'solid',
      caption: '三棱锥 P-ABC',
      points: { A: [0, 0, 0] },
    });

    // 换成含 <svg> 的 html figure 并验证 figure-svg.png 渲染出有效 PNG
    const svgContent = {
      ...solidContent,
      figure: {
        kind: 'html',
        html: '<div><svg width="120" height="80"><rect x="10" y="10" width="100" height="60" fill="#0066d6"/></svg></div>',
      },
    };
    const db3 = new DatabaseSync(dbPath, { timeout: 5000 });
    db3.prepare('UPDATE item_insight SET content_json = ? WHERE item_id = ?').run(JSON.stringify(svgContent), itemId!);
    db3.close();

    const htmlFigRes = await mp.get(`/s/native/web/api/items/${itemId}/figure-data`);
    expect(htmlFigRes.status).toBe(200);
    const htmlFig = await htmlFigRes.json() as { kind: string; svgPngUrl: string | null; webPath: string };
    expect(htmlFig.kind).toBe('html');
    expect(htmlFig.svgPngUrl).toMatch(/^\/s\/api\/items\/itm_[0-9a-f]{16}\/figure-svg\.png\?v=/);

    const pngRes = await mp.get(`/s/native/web${htmlFig.svgPngUrl!.slice(2)}`);
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get('content-type')).toContain('image/png');
    const pngBuf = new Uint8Array(await pngRes.arrayBuffer());
    expect(Array.from(pngBuf.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);

    // 验证非白名单元素/属性（如 <image href="file:...">、未加引号事件、style url()）一律拒绝渲染
    for (const unsafeHtml of [
      '<svg width="100" height="80"><image href="file:///etc/passwd" width="100" height="80"/><rect x="0" y="0" width="10" height="10"/></svg>',
      '<svg width="100" height="80" onload=alert(1)><rect x="0" y="0" width="10" height="10"/></svg>',
      '<svg width="100" height="80"><rect x="0" y="0" width="10" height="10" style="fill:url(http://127.0.0.1/x)"/></svg>',
    ]) {
      const dbUnsafe = new DatabaseSync(dbPath, { timeout: 5000 });
      dbUnsafe.prepare('UPDATE item_insight SET content_json = ? WHERE item_id = ?').run(
        JSON.stringify({ ...solidContent, figure: { kind: 'html', html: unsafeHtml } }),
        itemId!,
      );
      dbUnsafe.close();
      const unsafeData = await (await mp.get(`/s/native/web/api/items/${itemId}/figure-data`)).json() as {
        kind: string;
        svgPngUrl: string | null;
      };
      expect(unsafeData).toMatchObject({ kind: 'html', svgPngUrl: null });
      const unsafePng = await mp.get(`/s/native/web/api/items/${itemId}/figure-svg.png`);
      expect(unsafePng.status).toBe(404);
    }
  }, 120_000);
});

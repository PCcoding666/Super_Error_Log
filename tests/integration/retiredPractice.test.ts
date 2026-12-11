import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import sharp from 'sharp';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { packetsDir } from '../../src/config.js';
import { getDb, newId } from '../../src/db/connection.js';
import { assembleCloudService, type CloudAssembly } from '../../src/mobile/cloudAssembly.js';
import { ensureStudentProfile } from '../../src/services/studentService.js';
import { seedPracticeItems } from '../helpers/practiceTask.js';

const historicalDate = '2024-04-01T00:00:00.000Z';
const tables = [
  'review_recommendation', 'review_packet', 'review_packet_item', 'review_attempt', 'mastery_event',
  'v2_setting', 'v2_print_snapshot', 'practice_task', 'practice_progress', 'practice_question_progress',
  'practice_work', 'practice_submission', 'practice_submission_photo',
];

function history() {
  const db = getDb();
  return {
    archives: Object.fromEntries(tables.map(name => [name, db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()])),
    schedules: db.prepare('SELECT id,status,next_review_at FROM error_item ORDER BY id').all(),
  };
}

describe('retired practice on existing installations', () => {
  let cloud: CloudAssembly;
  let demo: ReturnType<ReturnType<typeof createApp>['listen']>;
  let base: string, local: string, token: string, first: string, second: string, available: string, packet: string;
  const work = newId('wrk');
  const submission = newId('psp');
  let before: ReturnType<typeof history>;
  const root = mkdtempSync(path.join(tmpdir(), 'sel-retired-practice-'));

  beforeAll(async () => {
    const db = getDb();
    const owner = ensureStudentProfile().id;
    [first, second, available] = seedPracticeItems(3) as [string, string, string];
    packet = newId('pkt');
    db.prepare('INSERT INTO v2_photo(job_id, student_id, registered_at, bridged_revision) SELECT job_id, ?, ?, 1 FROM mobile_item_link')
      .run(owner, historicalDate);
    db.prepare("INSERT INTO review_packet(id,student_id,week,status,created_at,generated_at) VALUES(?,?,'2024-W14','generated',?,?)")
      .run(packet, owner, historicalDate, historicalDate);
    for (const [i, id] of [first, second].entries()) {
      db.prepare('INSERT INTO review_packet_item(packet_id,item_id,position) VALUES(?,?,?)').run(packet, id, i);
    }
    db.prepare("UPDATE error_item SET status='temporarily_mastered',next_review_at=? WHERE id=?").run('2024-04-08', first);
    db.prepare("UPDATE error_item SET status='packet_generated' WHERE id=?").run(second);
    db.prepare("INSERT INTO review_attempt(id,item_id,packet_id,completion,correct,created_at) VALUES(?,?,?,'independent',1,?)")
      .run(newId('att'), first, packet, historicalDate);
    db.prepare('INSERT INTO item_note(item_id,text,updated_at) VALUES(?,?,?)').run(first, '我记下的原题笔记', historicalDate);
    const jpeg = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'white' } }).jpeg().toBuffer();
    db.prepare("INSERT INTO practice_work(id,packet_id,item_id,request_key,source_hash,image,status,created_at) VALUES(?,?,?,?,?,?,'ready',?)")
      .run(work, packet, second, crypto.randomUUID(), 'synthetic-work', jpeg, historicalDate);
    db.prepare('INSERT INTO practice_submission_photo(id,packet_id,request_key,source_hash,image,created_at) VALUES(?,?,?,?,?,?)')
      .run(submission, packet, crypto.randomUUID(), 'synthetic-submission', jpeg, historicalDate);
    const folder = path.join(packetsDir(), packet);
    mkdirSync(folder);
    writeFileSync(path.join(folder, 'p0-crop.jpg'), jpeg);
    const pdf = path.join(folder, 'historical.pdf');
    writeFileSync(pdf, '%PDF-1.4\n% fixture\n%%EOF');
    db.prepare('UPDATE review_packet SET pdf_path=? WHERE id=?').run(pdf, packet);
    const partial = JSON.stringify({ items: [{ itemId: first, cropMedia: 'p0-crop.jpg', diagramMedia: [] }], answerSheet: [] });
    db.prepare("INSERT INTO v2_print_snapshot(packet_id,status,progress_done,progress_total,snapshot_json,created_at) VALUES(?,'preparing',1,2,?,?)")
      .run(packet, partial, historicalDate);
    before = history();

    cloud = await assembleCloudService({
      host: '127.0.0.1', port: 0, mode: 'cloud', dataDir: root, pairingToken: '',
      vision: { baseUrl: 'https://example.invalid', apiKey: '', timeoutMs: 1000, bailianOnly: true,
        models: { inventory: 'mock', transcribe: 'mock', verify: 'mock', ground: 'mock' } },
    }, {
      adminServer: false,
      configureMaterials: () => {},
      vision: {
        inventory: async () => { throw Error('unexpected recognition'); },
        recognizeQuestion: async () => { throw Error('unexpected recognition'); },
      },
    });
    await cloud.listen();
    base = `http://127.0.0.1:${cloud.boundPort()}`;
    ({ token } = await cloud.pairing.redeem(cloud.pairing.createSession().payload, crypto.randomUUID(), 'synthetic'));
    demo = createApp().listen(0, '127.0.0.1');
    await new Promise<void>(resolve => demo.once('listening', resolve));
    local = `http://127.0.0.1:${(demo.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (demo) await new Promise<void>(resolve => demo.close(() => resolve()));
    if (cloud) await cloud.close();
    rmSync(root, { recursive: true, force: true });
  });

  function web(route: string, method = 'GET', fields?: Record<string, string>) {
    return fetch(base + route, {
      method, headers: { cookie: `sel_device=${token}`, origin: base }, redirect: 'manual',
      body: fields && new URLSearchParams(fields),
    });
  }

  it('keeps historical questions readable without presenting practice status or changing their schedule', async () => {
    const native = await fetch(base + '/v2/week', { headers: { authorization: `Bearer ${token}` } });
    expect(native.status).toBe(200);
    const week = await native.json() as { backlog: Array<{ id: string }> };
    expect(week.backlog.map(item => item.id).sort()).toEqual([first, second, available].sort());

    const response = await web('/s/api/notebook?grade=全部&subject=数学&status=todo');
    expect(response.status).toBe(200);
    const notebook = await response.json();
    expect(notebook).not.toHaveProperty('status');
    expect(notebook).not.toHaveProperty('todo');
    const items: Array<{ id: string }> = notebook.groups.flatMap((group: {items: Array<{ id: string }>}) => group.items);
    expect(items.map(item => item.id).sort()).toEqual([first, second, available].sort());
    for (const card of items) {
      expect(card).not.toHaveProperty('statusLabel');
      expect(card).not.toHaveProperty('status');
      const detail = await web(`/s/api/items/${card.id}`);
      expect(detail.status).toBe(200);
      const saved = await detail.json();
      expect(saved.item).toMatchObject({ id: card.id, excerpt: expect.stringContaining('求解') });
      expect(saved.canDiscard).toBe(true);
      expect(saved.item).not.toHaveProperty('statusLabel');
      if (card.id === first) expect(saved.remark).toMatchObject({ text: '我记下的原题笔记', updatedAt: historicalDate });
    }
    expect(history()).toEqual(before);
  });

  it('rejects manual selection, print, answers and results from authenticated browser and native clients', async () => {
    const paths = [
      '/s/choose', '/s/items/select', `/s/items/${available}/practice`, '/s/practices/start',
      `/s/why/${packet}/start`, `/s/why/${packet}/${second}/answer`, `/s/why/${packet}/${second}/submit`,
      `/s/print/${packet}`, `/s/record/${packet}`, '/s/settings',
      ...['prepare', 'pause', 'resume', 'cancel', 'submission', 'review', 'assign', 'confirm',
        `${second}/work`, `${second}/work/retry`, `${second}/hint`, `${second}/skip`, `${second}/result`]
        .map(action => `/s/practice/${packet}/${action}`),
    ];
    for (const route of paths) {
      const response = await web(route, 'POST', { itemIds: available, key: crypto.randomUUID(), correct: 'yes',
        performedOn: '2024-04-04', practiceSlot: '本周内', paperLocation: 'home' });
      expect([404, 410], route).toContain(response.status);
    }
    // GET was formerly also used for recommendations and print media. HEAD must never start a print job.
    for (const route of [`/s/img/print/${packet}/p0-crop.jpg`, `/s/practice/${packet}/submission/${submission}/image`,
      `/s/practice/${packet}/${second}/work/${work}/image`]) {
      expect([404, 410], route).toContain((await web(route)).status);
    }
    for (const route of [`/s/print/${packet}`, `/s/results/${packet}`]) {
      const head = await web(route, 'HEAD');
      if (head.status === 303) expect(head.headers.get('location')).toBe('/s/');
      else expect([404, 410], route).toContain(head.status);
    }
    const skipped = await web('/s/skip', 'POST', { step: 'why', practice: packet });
    expect([400, 404, 410]).toContain(skipped.status);
    const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    expect((await fetch(base + '/v2/health', { headers: auth })).status).toBe(200);
    const nativeRoutes = [
      ['GET', '/v2/practice/recommend'], ['HEAD', '/v2/practice/recommend'], ['POST', '/v2/practice'], ['GET', '/v2/practice'],
      ['GET', `/v2/practice/${packet}`], ['POST', `/v2/practice/${packet}/print`], ['GET', `/v2/practice/${packet}/print`],
      ['GET', `/v2/practice/${packet}/print/media/p0-crop.jpg`], ['POST', `/v2/practice/${packet}/return`],
      ['GET', `/v2/practice/${packet}/summary`], ['GET', '/v2/settings'], ['PUT', '/v2/settings'],
    ] as const;
    for (const [method, route] of nativeRoutes) {
      const body = ['POST', 'PUT'].includes(method) ? JSON.stringify({
        itemIds: [available], results: [{ itemId: second, completion: 'independent', correct: true, performedOn: '2024-04-04' }],
        practiceSlot: '本周内', paperLocation: 'home',
      }) : undefined;
      expect([404, 410], `${method} ${route}`).toContain((await fetch(base + route, { method, body, headers: auth, redirect: 'manual' })).status);
    }
    expect(history()).toEqual(before);
  });

  it('retires the local demo print and return routes and removes practice metrics from the parent summary', async () => {
    for (const [method, route] of [
      ['GET', '/plan'], ['POST', '/plan'], ['GET', `/packets/${packet}`], ['POST', `/packets/${packet}/generate`],
      ['GET', `/packets/${packet}/pdf`], ['GET', `/packets/${packet}/print-preview`], ['GET', `/packets/${packet}/return`],
      ['POST', `/packets/${packet}/return`], ['POST', `/packets/${packet}/return-upload`],
    ] as const) {
      expect([404, 410], `${method} ${route}`).toContain((await fetch(local + route, {
        method, redirect: 'manual', body: method === 'POST' ? new URLSearchParams({ itemIds: available }) : undefined,
      })).status);
    }
    const itemList = await fetch(local + '/api/items');
    expect(itemList.status).toBe(200);
    const {items} = await itemList.json();
    const listed = items.find((item: { id: string }) => item.id === first);
    expect(listed).toMatchObject({ id: first, subject: '数学' });
    expect(listed).not.toHaveProperty('status');
    const detail = await fetch(local + '/api/items/' + first);
    expect(detail.status).toBe(200);
    const {item} = await detail.json();
    expect(item).toMatchObject({ id: first, text_excerpt: expect.stringContaining('求解') });
    expect(item).not.toHaveProperty('status');
    expect(item).not.toHaveProperty('next_review_at');
    const aggregate = await fetch(local + '/api/parent/aggregate', { headers: { cookie: 'sel_role=parent' } });
    expect(aggregate.status).toBe(200);
    const { aggregate: body } = await aggregate.json();
    expect(body).not.toHaveProperty('weeklyCompletion');
    expect(body).not.toHaveProperty('subjectMastery');
    expect(body.topWeakTags).toEqual(expect.arrayContaining([{ tag: '方程0', count: 1 }]));
    expect(history()).toEqual(before);
  });
});

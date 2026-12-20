/**
 * #334：打印包按题冻结学段（初中/高中）并让辅导跟随冻结学段。
 * - freezeInputs 把每题学段写入 v2 清单（记录 print-coach-v2），coach 逐题收到各自的学段；
 * - 准备/重启期间学段不可变：改学段即失败，清单与已完成进度不被改写；
 * - 显式重试只在冻结依据（含学段）仍匹配时保留进度，否则整体重冻结、丢弃旧进度；
 * - 历史 v1 清单（含部分进度）不套用学段规则、不升级；ready 快照不受后续学段修改影响。
 * 合成材料 + 假 coach，不调真实模型。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { getDb, newId, now } from '../../src/db/connection.js';
import { ensureStudentProfile } from '../../src/services/studentService.js';
import { MaterialStore } from '../../src/materials/store.js';
import { setQuestionIncluded } from '../../src/materials/learning.js';
import { editItemCategory } from '../../src/classification/itemCategories.js';
import { createLearningPractice } from '../../src/learning/queries.js';
import { requestPrint, getPrintStatus, resumePendingSnapshots, type PrintSnapshot } from '../../src/v2/printService.js';
import { PRINT_COACH_PROMPT_VERSION, type CoachProvider } from '../../src/ai/provider.js';
import type { Stage } from '../../src/classification/stages.js';
import type { LearningContext } from '../../src/learning/contracts.js';
import type { Diagnosis } from '../../src/ai/evidence.js';
import type { Fragment } from '../../src/materials/contracts.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

async function fixture() {
    const db = getDb(), owner = ensureStudentProfile().id, store = new MaterialStore(db, owner);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'print-stage-')); dirs.push(dir);
    async function item(number: string, stem: string) {
        const q = store.createQuestion({ number, subject: '数学' }).id;
        const id = newId('mas'), sourceId = newId('ast'), batch = newId('bat');
        const bytes = await sharp({ create: { width: 200, height: 100, channels: 3, background: '#ffffff' } }).jpeg().toBuffer();
        const folder = path.join(dir, id); fs.mkdirSync(folder);
        const file = path.join(folder, 'legacy-source.jpg'); fs.writeFileSync(file, bytes);
        const hash = createHash('sha256').update(bytes).digest('hex');
        db.prepare('INSERT INTO source_batch(id,student_id,created_at) VALUES(?,?,?)').run(batch, owner, now());
        db.prepare('INSERT INTO source_asset(id,batch_id,filename,mime,size,content_hash,storage_path,created_at) VALUES(?,?,?,?,?,?,?,?)').run(sourceId, batch, 'synthetic.jpg', 'image/jpeg', bytes.length, hash, file, now());
        const capture = store.createCapture(crypto.randomUUID());
        db.prepare('INSERT INTO material_asset(id,owner_id,capture_id,source_asset_id,status,upload_request_id) VALUES(?,?,?,?,?,?)').run(id, owner, capture.id, sourceId, 'legacy', null);
        const f: Fragment = { assetId: id, fragmentId: newId('mfr'), revision: 1, sourceHash: hash, box: { x: .1, y: .1, width: .7, height: .6 }, role: 'question', text: stem, number, subpart: null, page: 1, order: 0, requiresDiagram: false, check: 'passed', uncertainties: [] };
        store.putFragment(f);
        store.linkFragment(f.fragmentId, 1, { questionId: q, attemptId: null });
        const itemId = setQuestionIncluded(store, q, true, store.getQuestion(q)!.revision).itemId!;
        return { itemId, q, file, bytes };
    }
    return { db, store, owner, item };
}
function setGrade(itemId: string, grade: Stage) {
    expect(editItemCategory(getDb(), ensureStudentProfile().id, itemId, { grade, subject: '数学', chapter: '未分类' })).toBeNull();
}
function packet(ids: string[]) {
    for (const id of ids) getDb().prepare("UPDATE error_item SET status='eligible_for_review' WHERE id=?").run(id);
    const r = createLearningPractice({ itemIds: ids });
    expect(r.ok).toBe(true);
    if (!r.ok) throw Error('packet failed');
    return r.detail.id;
}
/** 每题、每次运行都产生不同提示/答案，便于分辨“沿用已完成进度”与“重新生成”。 */
function recordingCoach(tag: string) {
    const calls: Array<{ number: string; text: string; stage: Stage | undefined }> = [];
    const coach: CoachProvider = {
        coachForPrint: async (context: LearningContext, _diagnosis: Diagnosis, stage?: Stage) => {
            calls.push({ number: context.questionNumber, text: context.questionText, stage });
            return { hints: [`方法提示-${tag}-${context.questionNumber}`, `进一步-${tag}-${context.questionNumber}`], solution: `解法-${tag}-${context.questionNumber}`, answer: `答案-${tag}-${context.questionNumber}`, source: 'ai_generated' };
        },
    };
    return { coach, calls };
}
/** 第 2 题辅导时破坏其原图字节，让准备在完成后一题失败（第 1 题进度已落库）。 */
function corruptOnSecond(target: { file: string }, inner: CoachProvider): CoachProvider {
    return { coachForPrint: async (context, diagnosis, stage) => {
        if (context.questionNumber === '2') fs.writeFileSync(target.file, 'changed');
        return inner.coachForPrint(context, diagnosis, stage);
    } };
}
async function settled(id: string) {
    for (let i = 0; i < 200; i++) {
        const r = getPrintStatus(id, 'all');
        if (r.httpStatus === 200 && r.body.status !== 'preparing') return r.body;
        await new Promise(r => setTimeout(r, 5));
    }
    throw Error('print timeout');
}
function snapshot(body: Record<string, unknown>) { expect(body.status, JSON.stringify(body)).toBe('ready'); return body.snapshot as PrintSnapshot; }
function frozen(id: string) {
    return (getDb().prepare('SELECT manifest_json FROM v2_print_basis WHERE packet_id=?').get(id) as { manifest_json: string }).manifest_json;
}
function snapshotJson(id: string): string | null {
    return (getDb().prepare('SELECT snapshot_json FROM v2_print_snapshot WHERE packet_id=?').get(id) as { snapshot_json: string | null }).snapshot_json;
}
function manifestOf(id: string) {
    return JSON.parse(frozen(id)) as { version: number; coachPromptVersion?: string; items: Array<{ itemId: string; stage?: string }> };
}
function markPreparing(id: string) {
    getDb().prepare("UPDATE v2_print_snapshot SET status='preparing' WHERE packet_id=?").run(id);
}

describe('print stage freeze and continuation (#334)', () => {
    it('freezes each item stage into a v2 manifest and passes it to coach per item', async () => {
        const f = await fixture();
        const a = await f.item('1', '初中题干一'), b = await f.item('2', '高中题干二');
        setGrade(b.itemId, '高中');
        const id = packet([a.itemId, b.itemId]);
        const { coach, calls } = recordingCoach('A');
        expect(requestPrint(id, coach, 'all').httpStatus).toBe(202);
        const s = snapshot(await settled(id));
        const manifest = manifestOf(id);
        expect(manifest.version).toBe(2);
        expect(manifest.coachPromptVersion).toBe(PRINT_COACH_PROMPT_VERSION);
        expect(manifest.items.map(i => [i.itemId, i.stage])).toEqual([[a.itemId, '初中'], [b.itemId, '高中']]);
        expect(calls.map(c => [c.number, c.stage, c.text])).toEqual([['1', '初中', '初中题干一'], ['2', '高中', '高中题干二']]);
        expect(s.answerSheet.map(e => [e.hint1, e.answer.text])).toEqual([['方法提示-A-1', '答案-A-1'], ['方法提示-A-2', '答案-A-2']]);
    });
    it('rejects a stage change during preparation; explicit retry refreezes wholly and drops old partials', async () => {
        const f = await fixture();
        const a = await f.item('1', '题干一'), b = await f.item('2', '题干二');
        const id = packet([a.itemId, b.itemId]);
        const first = recordingCoach('A');
        const mutating: CoachProvider = { coachForPrint: async (context, diagnosis, stage) => {
            if (context.questionNumber === '2') setGrade(a.itemId, '高中');
            return first.coach.coachForPrint(context, diagnosis, stage);
        } };
        requestPrint(id, mutating, 'all');
        const failed = await settled(id);
        expect(failed.status).toBe('failed');
        expect(String(failed.error)).toContain('学段');
        const before = frozen(id);
        expect(JSON.parse(snapshotJson(id)!).items).toHaveLength(1); // 第 1 题已完成
        const retry = recordingCoach('B');
        // Interrupt the second write of a retry. Both the old basis and partial must survive together.
        const partial = snapshotJson(id);
        getDb().exec(`CREATE TEMP TRIGGER fail_refreeze BEFORE UPDATE OF snapshot_json ON v2_print_snapshot
          WHEN NEW.snapshot_json IS NULL BEGIN SELECT RAISE(ABORT, 'injected snapshot failure'); END;`);
        try {
            expect(requestPrint(id, retry.coach, 'all')).toMatchObject({ body: { status: 'failed', error: 'injected snapshot failure' } });
            expect(frozen(id)).toBe(before);
            expect(snapshotJson(id)).toBe(partial);
            expect(retry.calls).toHaveLength(0);
        } finally { getDb().exec('DROP TRIGGER fail_refreeze'); }
        expect(requestPrint(id, retry.coach, 'all').httpStatus).toBe(202);
        const s = snapshot(await settled(id));
        expect(frozen(id)).not.toBe(before);
        expect(manifestOf(id).items.map(i => i.stage)).toEqual(['高中', '初中']);
        expect(retry.calls.map(c => [c.number, c.stage])).toEqual([['1', '高中'], ['2', '初中']]);
        expect(s.answerSheet.map(e => e.answer.text)).toEqual(['答案-B-1', '答案-B-2']); // 旧进度被丢弃重做
    });
    it('keeps completed entries on retry when the frozen basis including stage still matches', async () => {
        const f = await fixture();
        const a = await f.item('1', '题干一'), b = await f.item('2', '题干二');
        setGrade(b.itemId, '高中');
        const id = packet([a.itemId, b.itemId]);
        const first = recordingCoach('A');
        requestPrint(id, corruptOnSecond(b, first.coach), 'all');
        expect((await settled(id)).status).toBe('failed');
        fs.writeFileSync(b.file, b.bytes);
        const before = frozen(id);
        const retry = recordingCoach('B');
        requestPrint(id, retry.coach, 'all');
        const s = snapshot(await settled(id));
        expect(retry.calls.map(c => [c.number, c.stage])).toEqual([['2', '高中']]); // 只补第 2 题，用冻结学段
        expect(s.answerSheet[0]!.answer.text).toBe('答案-A-1');
        expect(s.answerSheet[0]!.hint1).toBe('方法提示-A-1');
        expect(s.answerSheet[1]!.answer.text).toBe('答案-B-2');
        expect(frozen(id)).toBe(before);
    });
    it('continues after restart from the frozen stage without redoing completed items', async () => {
        const f = await fixture();
        const a = await f.item('1', '题干一'), b = await f.item('2', '题干二');
        setGrade(b.itemId, '高中');
        const id = packet([a.itemId, b.itemId]);
        const first = recordingCoach('A');
        requestPrint(id, corruptOnSecond(b, first.coach), 'all');
        expect((await settled(id)).status).toBe('failed');
        fs.writeFileSync(b.file, b.bytes);
        const before = frozen(id);
        markPreparing(id); // 模拟重启后残留 preparing 行
        const resumed = recordingCoach('B');
        resumePendingSnapshots(resumed.coach);
        const s = snapshot(await settled(id));
        expect(resumed.calls.map(c => [c.number, c.stage])).toEqual([['2', '高中']]);
        expect(s.answerSheet[0]!.answer.text).toBe('答案-A-1');
        expect(frozen(id)).toBe(before);
    });
    it('fails a restart whose frozen stage no longer matches, keeping partials intact until an explicit retry', async () => {
        const f = await fixture();
        const a = await f.item('1', '题干一'), b = await f.item('2', '题干二');
        setGrade(b.itemId, '高中');
        const id = packet([a.itemId, b.itemId]);
        const first = recordingCoach('A');
        requestPrint(id, corruptOnSecond(b, first.coach), 'all');
        expect((await settled(id)).status).toBe('failed');
        fs.writeFileSync(b.file, b.bytes);
        setGrade(a.itemId, '高中'); setGrade(b.itemId, '初中'); // 已完成题与待做题的学段都变了
        const before = frozen(id), partial = snapshotJson(id);
        markPreparing(id);
        const resumed = recordingCoach('B');
        resumePendingSnapshots(resumed.coach);
        const failed = await settled(id);
        expect(failed.status).toBe('failed');
        expect(String(failed.error)).toContain('学段');
        expect(resumed.calls).toEqual([]);
        expect(frozen(id)).toBe(before);
        expect(snapshotJson(id)).toBe(partial);
        const retry = recordingCoach('C');
        expect(requestPrint(id, retry.coach, 'all').httpStatus).toBe(202);
        const s = snapshot(await settled(id));
        expect(retry.calls.map(c => [c.number, c.stage])).toEqual([['1', '高中'], ['2', '初中']]);
        expect(s.answerSheet.map(e => e.answer.text)).toEqual(['答案-C-1', '答案-C-2']);
        expect(manifestOf(id).items.map(i => i.stage)).toEqual(['高中', '初中']);
    });
    it('continues a historical v1 partial without stage rules and never upgrades it', async () => {
        const f = await fixture();
        const a = await f.item('1', '题干一'), b = await f.item('2', '题干二');
        setGrade(b.itemId, '高中');
        const id = packet([a.itemId, b.itemId]);
        const first = recordingCoach('A');
        requestPrint(id, corruptOnSecond(b, first.coach), 'all');
        expect((await settled(id)).status).toBe('failed');
        fs.writeFileSync(b.file, b.bytes);
        // 把冻结依据改写成历史 v1 形状（无学段、无提示词版本），模拟旧库部分进度行。
        const v1 = { version: 1, items: manifestOf(id).items.map(({ stage: _stage, ...rest }) => rest) };
        const v1Json = JSON.stringify(v1);
        f.db.prepare('UPDATE v2_print_basis SET manifest_json=? WHERE packet_id=?').run(v1Json, id);
        setGrade(b.itemId, '初中'); // v1 不查学段：改学段也不失效、不重做
        markPreparing(id);
        const resumed = recordingCoach('B');
        resumePendingSnapshots(resumed.coach);
        const s = snapshot(await settled(id));
        expect(resumed.calls.map(c => [c.number, c.stage])).toEqual([['2', undefined]]);
        expect(s.answerSheet[0]!.answer.text).toBe('答案-A-1');
        expect(s.answerSheet[1]!.answer.text).toBe('答案-B-2');
        expect(frozen(id)).toBe(v1Json);
        // v1 ready 快照同样不受后续学段修改影响。
        setGrade(a.itemId, '高中');
        const again = recordingCoach('C');
        const r = requestPrint(id, again.coach, 'all');
        expect(r.httpStatus).toBe(200);
        if (r.httpStatus !== 200) throw Error('expected 200');
        expect(JSON.stringify((r.body as { snapshot: PrintSnapshot }).snapshot)).toBe(JSON.stringify(s));
        expect(again.calls).toEqual([]);
        expect(frozen(id)).toBe(v1Json);
    });
    it('leaves a ready v2 sheet and its frozen basis untouched when grades change later', async () => {
        const f = await fixture();
        const a = await f.item('1', '题干一'), b = await f.item('2', '题干二');
        setGrade(b.itemId, '高中');
        const id = packet([a.itemId, b.itemId]);
        const first = recordingCoach('A');
        requestPrint(id, first.coach, 'all');
        const s = snapshot(await settled(id));
        const bytes = JSON.stringify(s), before = frozen(id);
        setGrade(a.itemId, '高中'); setGrade(b.itemId, '初中');
        const again = recordingCoach('B');
        const r = requestPrint(id, again.coach, 'all');
        expect(r.httpStatus).toBe(200);
        if (r.httpStatus !== 200) throw Error('expected 200');
        expect(JSON.stringify((r.body as { snapshot: PrintSnapshot }).snapshot)).toBe(bytes);
        expect(again.calls).toEqual([]);
        expect(frozen(id)).toBe(before);
    });
    it('refuses a tampered frozen stage on continuation without calling coach', async () => {
        const f = await fixture();
        const a = await f.item('1', '题干一');
        const id = packet([a.itemId]);
        const first = recordingCoach('A');
        requestPrint(id, first.coach, 'all');
        snapshot(await settled(id));
        const manifest = manifestOf(id);
        manifest.items[0]!.stage = '初一';
        f.db.prepare('UPDATE v2_print_basis SET manifest_json=? WHERE packet_id=?').run(JSON.stringify(manifest), id);
        markPreparing(id);
        const resumed = recordingCoach('B');
        resumePendingSnapshots(resumed.coach);
        const failed = await settled(id);
        expect(failed.status).toBe('failed');
        expect(String(failed.error)).toContain('打印清单学段不合法');
        expect(resumed.calls).toEqual([]);
    });
    it('mock print follows the frozen per-item stage end to end', async () => {
        const f = await fixture();
        const a = await f.item('1', 'mock 题干一'), b = await f.item('2', 'mock 题干二');
        setGrade(b.itemId, '高中');
        const id = packet([a.itemId, b.itemId]);
        expect(requestPrint(id, undefined, 'all').httpStatus).toBe(202); // 默认 mock provider
        const s = snapshot(await settled(id));
        expect(manifestOf(id).items.map(i => i.stage)).toEqual(['初中', '高中']);
        expect(s.answerSheet[0]!.hint2).toContain('初中');
        expect(s.answerSheet[1]!.hint2).toContain('高中');
        expect(s.answerSheet.map(e => e.answer.text)).toEqual(['【mock】第 1 题参考答案', '【mock】第 2 题参考答案']);
    });
});

import { afterEach, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { getDb, newId, now } from '../../src/db/connection.js';
import { localDayText } from '../../src/domain/calendarDay.js';
import { ensureStudentProfile } from '../../src/services/studentService.js';
import { backfillLegacyMaterials } from '../../src/materials/legacy.js';
import { MaterialStore } from '../../src/materials/store.js';
import { setQuestionIncluded } from '../../src/materials/learning.js';
import { createLearningPractice } from '../../src/learning/queries.js';
import { submitLearningReturns } from '../../src/v2/returnService.js';
import { requestPrint, getPrintStatus, type PrintSnapshot } from '../../src/v2/printService.js';
import { editItemCategory, readItemCategory } from '../../src/classification/itemCategories.js';
import type { Fragment } from '../../src/materials/contracts.js';
import type { CoachProvider } from '../../src/ai/provider.js';
import type { LearningScope } from '../../src/learning/contracts.js';

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0))
        fs.rmSync(dir, { recursive: true, force: true });
});

type CoachCall = { text: string; stage: unknown; diagnosis: unknown };

function coachSpy(calls: CoachCall[], labelOf: (text: string) => string): CoachProvider {
    const provider = {
        coachForPrint: async (...args: unknown[]) => {
            const text = (args[0] as { questionText: string }).questionText;
            const label = labelOf(text);
            calls.push({ text, stage: args[2], diagnosis: args[1] });
            return {
                hints: [`hint-1-${label}`, `hint-2-${label}`],
                solution: `solution-${label}`,
                answer: `AI answer ${label}`,
                source: 'ai_generated' as const,
            };
        },
    };
    return provider as unknown as CoachProvider;
}

async function materialFixture() {
    const db = getDb(), owner = ensureStudentProfile().id, store = new MaterialStore(db, owner);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'print-coach-stage-'));
    dirs.push(dir);
    async function asset(color: string) {
        const id = newId('mas'), sourceId = newId('ast'), batch = newId('bat');
        const bytes = await sharp({ create: { width: 200, height: 100, channels: 3, background: color } }).jpeg().toBuffer();
        const folder = path.join(dir, id);
        fs.mkdirSync(folder);
        const file = path.join(folder, 'synthetic.jpg');
        fs.writeFileSync(file, bytes);
        const hash = createHash('sha256').update(bytes).digest('hex');
        db.prepare('INSERT INTO source_batch(id,student_id,created_at) VALUES(?,?,?)').run(batch, owner, now());
        db.prepare('INSERT INTO source_asset(id,batch_id,filename,mime,size,content_hash,storage_path,created_at) VALUES(?,?,?,?,?,?,?,?)').run(sourceId, batch, 'synthetic.jpg', 'image/jpeg', bytes.length, hash, file, now());
        const capture = store.createCapture(crypto.randomUUID());
        db.prepare('INSERT INTO material_asset(id,owner_id,capture_id,source_asset_id,status,upload_request_id) VALUES(?,?,?,?,?,?)').run(id, owner, capture.id, sourceId, 'legacy', null);
        return { id, sourceId, hash };
    }
    async function item(color: string, text: string, number: string) {
        const a = await asset(color);
        const questionId = store.createQuestion({ number, subject: '数学' }).id;
        const fragment: Fragment = { assetId: a.id, fragmentId: newId('mfr'), revision: 1, sourceHash: a.hash, box: { x: .1, y: .1, width: .7, height: .6 }, role: 'question', text, number, subpart: null, page: 1, order: 0, requiresDiagram: false, check: 'passed', uncertainties: [] };
        store.putFragment(fragment);
        store.linkFragment(fragment.fragmentId, 1, { questionId, attemptId: null });
        return setQuestionIncluded(store, questionId, true, store.getQuestion(questionId)!.revision).itemId!;
    }
    return { db, owner, store, asset, item };
}

async function legacyItem(f: Awaited<ReturnType<typeof materialFixture>>, text: string, reference: string) {
    const a = await f.asset('#00aa00');
    const item = newId('itm'), job = crypto.randomUUID();
    const batch = (f.db.prepare('SELECT batch_id FROM source_asset WHERE id=?').get(a.sourceId) as { batch_id: string }).batch_id;
    f.db.prepare('INSERT INTO error_item(id,student_id,batch_id,asset_id,item_index,status,text_excerpt,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)').run(item, f.store.studentId, batch, a.sourceId, 1, 'eligible_for_review', text, now(), now());
    f.db.prepare('INSERT INTO mobile_item_link(item_id,job_id,question_id,question_revision) VALUES(?,?,?,?)').run(item, job, crypto.randomUUID(), 1);
    const evidence = {
        version: 1, questionNumber: '1', questionText: text, subject: '数学', chapter: '', knowledgeTags: [], questionType: '',
        questionRegion: { x: .1, y: .1, width: .7, height: .6 }, requiresDiagram: false,
        regions: [{ id: 'real-answer-region', kind: 'reference_answer', box: { x: .8, y: .8, width: .1, height: .1 }, confidence: 1, cleanForPrint: false }],
        observations: [{ id: 'real-answer-observation', kind: 'reference_answer', text: reference, regionId: 'real-answer-region', confidence: 1 }],
        uncertainties: [],
    };
    f.db.prepare('INSERT INTO evidence_record(item_id,content_json,verified,confidence_badge,updated_at) VALUES(?,?,?,?,?)').run(item, JSON.stringify(evidence), 1, 'ok', now());
    backfillLegacyMaterials(f.db);
    return item;
}

function packetOf(ids: string[], scope: LearningScope = 'all') {
    const result = createLearningPractice({ itemIds: ids }, scope);
    expect(result.ok, result.ok ? '' : result.message).toBe(true);
    if (!result.ok)
        throw new Error(result.message);
    return result.detail.id;
}

async function settled(id: string, scope: LearningScope = 'all') {
    for (let i = 0; i < 400; i++) {
        const result = getPrintStatus(id, scope);
        if (result.httpStatus === 200 && result.body.status !== 'preparing')
            return result.body;
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error('print timeout');
}

function snapshot(body: Record<string, unknown>) {
    expect(body.status, JSON.stringify(body)).toBe('ready');
    return body.snapshot as PrintSnapshot;
}

function rawSnapshot(id: string) {
    return (getDb().prepare('SELECT snapshot_json FROM v2_print_snapshot WHERE packet_id=?').get(id) as { snapshot_json: string }).snapshot_json;
}

function frozen(id: string) {
    return (getDb().prepare('SELECT manifest_json FROM v2_print_basis WHERE packet_id=?').get(id) as { manifest_json: string }).manifest_json;
}

function releaseReadyPacket(id: string) {
    for (const packet of getDb().prepare("SELECT p.id FROM review_packet p JOIN review_packet_item i ON i.packet_id=p.id WHERE i.item_id=? AND p.generated_at IS NOT NULL").all(id) as { id: string }[])
        submitLearningReturns(packet.id, { results: [{ itemId: id, completion: 'independent', correct: true, performedOn: localDayText(new Date()) }] }, 'all');
    getDb().prepare("UPDATE error_item SET status='eligible_for_review' WHERE id=?").run(id);
}

it('passes each new print packet item its own category stage to coachForPrint, including a manual override', async () => {
    const f = await materialFixture();
    const junior = await f.item('#ff0000', 'synthetic junior stem alpha', '1');
    const senior = await f.item('#0000ff', 'synthetic senior stem beta', '2');
    expect(readItemCategory(f.db, f.owner, junior)?.grade).toBe('初中');
    expect(editItemCategory(f.db, f.owner, senior, { grade: '高中', subject: '数学', chapter: '导数' })).toBeNull();
    expect(readItemCategory(f.db, f.owner, senior)).toMatchObject({ grade: '高中', subject: '数学', chapter: '导数' });

    const calls: CoachCall[] = [];
    const spy = coachSpy(calls, text => text.includes('junior') ? 'A' : 'B');
    const packetId = packetOf([junior, senior], 'all');
    expect(requestPrint(packetId, spy, 'all').httpStatus).toBe(202);
    const ready = snapshot(await settled(packetId, 'all'));

    expect(calls).toHaveLength(2);
    const stageByText = new Map(calls.map(call => [call.text, call.stage]));
    expect(stageByText.get('synthetic junior stem alpha')).toBe('初中');
    expect(stageByText.get('synthetic senior stem beta')).toBe('高中');
    expect(ready.items.map(item => item.itemId)).toEqual([junior, senior]);
    expect(ready.answerSheet).toMatchObject([
        { hint1: 'hint-1-A', hint2: 'hint-2-A', answer: { text: 'AI answer A', source: 'ai' } },
        { hint1: 'hint-1-B', hint2: 'hint-2-B', answer: { text: 'AI answer B', source: 'ai' } },
    ]);
});

it('keeps an existing ready packet frozen while a new packet uses updated category stages', async () => {
    const f = await materialFixture();
    const first = await f.item('#ff0000', 'synthetic junior stem alpha', '1');
    const second = await f.item('#0000ff', 'synthetic senior stem beta', '2');
    expect(readItemCategory(f.db, f.owner, first)?.grade).toBe('初中');
    expect(editItemCategory(f.db, f.owner, second, { grade: '高中', subject: '数学', chapter: '导数' })).toBeNull();

    const firstCalls: CoachCall[] = [];
    const firstPacket = packetOf([first, second], 'all');
    expect(requestPrint(firstPacket, coachSpy(firstCalls, text => text.includes('junior') ? 'A' : 'B'), 'all').httpStatus).toBe(202);
    const firstSnapshot = snapshot(await settled(firstPacket, 'all'));
    expect(new Map(firstCalls.map(call => [call.text, call.stage])).get('synthetic junior stem alpha')).toBe('初中');
    expect(new Map(firstCalls.map(call => [call.text, call.stage])).get('synthetic senior stem beta')).toBe('高中');
    const snapshotBefore = rawSnapshot(firstPacket), basisBefore = frozen(firstPacket);

    expect(editItemCategory(f.db, f.owner, first, { grade: '高中', subject: '数学', chapter: '导数' })).toBeNull();
    expect(editItemCategory(f.db, f.owner, second, { grade: '初中', subject: '数学', chapter: '一元二次方程' })).toBeNull();

    const repeatCalls: CoachCall[] = [];
    const repeat = requestPrint(firstPacket, coachSpy(repeatCalls, () => 'unused'), 'all');
    expect(repeat.httpStatus).toBe(200);
    if (repeat.httpStatus !== 200)
        throw new Error('expected existing ready snapshot');
    expect(repeat.body.status).toBe('ready');
    expect(repeatCalls).toHaveLength(0);
    expect(JSON.stringify(repeat.body.snapshot)).toBe(JSON.stringify(firstSnapshot));
    expect(rawSnapshot(firstPacket)).toBe(snapshotBefore);
    expect(frozen(firstPacket)).toBe(basisBefore);

    releaseReadyPacket(first);
    releaseReadyPacket(second);
    const nextCalls: CoachCall[] = [];
    const nextPacket = packetOf([first, second], 'all');
    expect(requestPrint(nextPacket, coachSpy(nextCalls, text => text.includes('junior') ? 'A' : 'B'), 'all').httpStatus).toBe(202);
    const nextSnapshot = snapshot(await settled(nextPacket, 'all'));
    expect(nextCalls).toHaveLength(2);
    const nextStages = new Map(nextCalls.map(call => [call.text, call.stage]));
    expect(nextStages.get('synthetic junior stem alpha')).toBe('高中');
    expect(nextStages.get('synthetic senior stem beta')).toBe('初中');
    expect(nextSnapshot.answerSheet.map(entry => entry.hint1)).toEqual(['hint-1-A', 'hint-1-B']);
    expect(rawSnapshot(firstPacket)).toBe(snapshotBefore);
    expect(frozen(firstPacket)).toBe(basisBefore);
});

it('isolates the legacy print path and keeps paper-answer fallback authoritative', async () => {
    const f = await materialFixture();
    const materialSenior = await f.item('#ff0000', 'synthetic senior material stem', '2');
    expect(editItemCategory(f.db, f.owner, materialSenior, { grade: '高中', subject: '数学', chapter: '导数' })).toBeNull();
    const legacy = await legacyItem(f, 'synthetic legacy stem', 'legacy original answer');

    const calls: CoachCall[] = [];
    const spy = coachSpy(calls, () => 'L');
    const legacyPacket = packetOf([legacy], 'legacy');
    expect(requestPrint(legacyPacket, spy, 'legacy').httpStatus).toBe(202);
    const ready = snapshot(await settled(legacyPacket, 'legacy'));

    expect(calls).toHaveLength(1);
    expect(calls[0]!.text).toBe('synthetic legacy stem');
    expect([undefined, '初中']).toContain(calls[0]!.stage);
    expect(calls[0]!.stage).not.toBe('高中');
    expect(ready.items.map(item => item.itemId)).toEqual([legacy]);
    expect(ready.answerSheet).toMatchObject([{
        hint1: 'hint-1-L',
        hint2: 'hint-2-L',
        answer: { text: 'legacy original answer', source: 'paper', label: '原卷参考答案' },
    }]);

    const repeat = requestPrint(legacyPacket, spy, 'legacy');
    expect(repeat.httpStatus).toBe(200);
    expect(calls).toHaveLength(1);
});

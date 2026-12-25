import { assembledQuestionTexts, createPairingLookup, decisiveMarks, normalizeSubpart, pageKindOf, preferredQuestionStem, questionInPairedSet, questionSubpart, type PairingLookup } from './answerSheet.js';
import type { IntakeEvalContext } from './grading.js';
import { expectedIntakeStem, readIntakeProgress } from './intakeProgressState.js';
import { SUBJECTS, type Subject } from '../domain/types.js';
import { newId, now } from '../db/connection.js';
import { MobileRequestError } from '../mobile/service.js';
import type { MaterialStore } from './store.js';
import type { Fragment, Grade, QuestionBundle } from './contracts.js';
import { questionExcerpt } from '../text/stemBlocks.js';
import { unsupportedSubject } from './subjects.js';
import { fullMarksOf, markFragmentVerdict, teacherMarkMeansRight } from './markText.js';
import { matchPepChapter } from '../classification/pepTextbook.js';
export { canonicalMarkText, fullMarksOf, markDecidesOutcome, markOutcome, teacherMarkMeansRight, teacherMarkMeansWrong } from './markText.js';
import { assembledEffectiveStem, diagramCovers, effectiveQuestionStem, readQuestion, resolveQuestionId, type StemMemo } from './queries.js';

/** Intent is retained on original identities. Association combines choices with exclusion priority.
 * An explicit choice on the merged question updates its entire current alias family; undo then
 * retains that later student choice for each identity. Events preserve the family acted on. */
export { unsupportedSubject, UNSUPPORTED_SUBJECT_MESSAGE } from './subjects.js';
export function questionFamily(store:MaterialStore, questionId:string):string[] {
 const id=resolveQuestionId(store,questionId);
 return (store.db.prepare('SELECT id FROM material_question WHERE owner_id=?').all(store.studentId) as {id:string}[]).filter(q=>resolveQuestionId(store,q.id)===id).map(q=>q.id);
}
export function inclusionIntent(store:MaterialStore, questionId:string):boolean|null {
 const values=questionFamily(store,questionId).flatMap(id=>{
  const row=store.db.prepare('SELECT included FROM material_inclusion WHERE owner_id=? AND question_id=?').get(store.studentId,id) as {included:number}|undefined;
  return row?[row.included]:[];
 });
 return values.includes(0)?false:values.includes(1)?true:null;
}
/** inclusionIntent for every current question in one pass (read-only; same exclusion priority). */
export function inclusionIntents(store:MaterialStore):Map<string,boolean> {
 const intents=new Map<string,boolean>();
 for(const row of store.db.prepare('SELECT question_id,included FROM material_inclusion WHERE owner_id=?').all(store.studentId) as {question_id:string;included:number}[]){
  const id=resolveQuestionId(store,row.question_id);
  if(intents.get(id)===false)continue;
  intents.set(id,row.included===1);
 }
 return intents;
}
export function materialPracticeEligible(store:MaterialStore, questionId:string):boolean {
 const q=readQuestion(store,questionId); if(!q||!questionIncluded(store,q.id)) return false;
 if(q.missing.includes('stem')||q.missing.includes('diagram')||q.unresolved.length||!SUBJECTS.includes(q.subject as Subject)) return false;
 // Preserve the v2 low-confidence path. Failed/unchecked or uncertain associations cannot enter.
 return effectiveQuestionStem(store,q.id).every(f=>(f.check==='passed'||f.check==='low')&&!f.uncertainties.includes('missing_diagram'));
}
/** Printed full marks for judging a teacher mark on this question (#389). Pure: reads only the bundle and an
 * already-assembled effective stem, never the store. Only verified (`check === 'passed'` with empty
 * `uncertainties`) question fragments may supply full marks so uncertain/unpassed headers never drive
 * confirmation or preselection. When the effective stem carries no printed score, raw `q.stem` is the
 * fallback (where a paired answer-sheet header such as 「24.（14分）」 lives). A subpart mark or subpart
 * question reads only fragments matching its own normalized subpart — never a parent whole-question total
 * (even when parent and subpart share one bundle in worksheet/single-photo mode). */
export function questionFullMarks(q: QuestionBundle, effectiveStem?: readonly Fragment[], markSubpart?: string | null): number | null {
  const targetSubpart = normalizeSubpart(markSubpart) ?? questionSubpart(q);
  const of = (fragments: readonly Fragment[], matchSubpart: string | null): number | null => fullMarksOf(
    fragments
      .filter(f => f.role === 'question' && f.check === 'passed' && !f.uncertainties.length && normalizeSubpart(f.subpart) === matchSubpart && f.text.trim())
      .map(f => f.text)
      .join('\n'));
  if (targetSubpart !== null) {
    // Only this question's own fragments matching the target subpart (never parent context stems or parent headers in q.stem).
    const ownEffective = effectiveStem ? effectiveStem.filter(f => q.stem.some(s => s.fragmentId === f.fragmentId)) : [];
    return of(ownEffective, targetSubpart) ?? of(q.stem, targetSubpart);
  }
  return (effectiveStem ? of(effectiveStem, null) : null) ?? of(q.stem, null);
}
/** What intake should do with this question. A blank with no stem in the upload stays confirm. */
export function questionIntakeVerdict(store: MaterialStore, q: import('./contracts.js').QuestionBundle, context?: IntakeEvalContext): { verdict: 'wrong' | 'partial' | 'right' | 'confirm'; preselected: boolean } {
  const stem = assembledEffectiveStem(store, q, context?.allQuestions, context?.pairing, context?.stemMemo).filter(f => f.role === 'question' && f.text.trim());
  if (!stem.length) return { verdict: 'confirm', preselected: false };
  const outcomes = decisiveMarks(store, q, context?.pairing)
    .filter(f => f.check === 'passed' && !f.uncertainties.length)
    .map(f => markFragmentVerdict(f, questionFullMarks(q, stem, f.subpart)).outcome);
  if (outcomes.includes('wrong')) return { verdict: 'wrong', preselected: true };
  if (outcomes.includes('partial')) return { verdict: 'partial', preselected: true };
  if (outcomes.length > 0 && outcomes.every(outcome => outcome === 'right')) return { verdict: 'right', preselected: false };
  return { verdict: 'confirm', preselected: false };
}
/** A high-confidence teacher mark on this question. Intake grades are ignored so a later model result cannot override the mark. */
export function decisiveTeacherMark(q:import('./contracts.js').QuestionBundle):'wrong'|'right'|null {
 const certain=(f:import('./contracts.js').Fragment)=>f.check==='passed'&&!f.uncertainties.length;
 if(q.teacherMarks.some(f=>certain(f)&&markFragmentVerdict(f,questionFullMarks(q,undefined,f.subpart)).meansWrong))return 'wrong';
 if(q.teacherMarks.length&&q.teacherMarks.every(f=>certain(f)&&teacherMarkMeansRight(f.text,questionFullMarks(q,undefined,f.subpart))))return 'right';
 return null;
}
/** Every certain teacher mark is a tick, and no current workspace grade says otherwise.
 * An intake-origin grade is only a suggestion and must not pull a ticked question back into the wrong list.
 * Paired sets pass the answer-sheet marks; the default is the marks already on the question. */
export function markedRight(q:import('./contracts.js').QuestionBundle, marks:import('./contracts.js').Fragment[]=q.teacherMarks):boolean {
 if(!marks.length||q.grades.some(g=>!g.stale&&g.source!=='intake'&&g.result!=='correct'))return false;
 return marks.every(f=>f.check==='passed'&&!f.uncertainties.length&&teacherMarkMeansRight(f.text,questionFullMarks(q,undefined,f.subpart)));
}
/** A reliable answer-sheet tick, cross, or deduction. The student confirms it; it is not filed by itself. */
function sheetVerdict(store:MaterialStore,q:import('./contracts.js').QuestionBundle):boolean {
 if(!questionInPairedSet(store,q))return false;
 const preferred=preferredQuestionStem(store,q,q.stem);
 return q.teacherMarks.some(f=>pageKindOf(store,f.assetId)==='answer_sheet'&&f.check==='passed'&&!f.uncertainties.length&&markFragmentVerdict(f,questionFullMarks(q,preferred,f.subpart)).outcome!==null);
}
/** Photo material without a printed number or stem (work, marks, corrections): the model saw it on the page
 * but could not place it. It stays where it is (no inferred association) and is summarized per photo instead
 * of listed as a question. Anything with learning or result history is still listed. */
export function unplacedMaterial(q:import('./contracts.js').QuestionBundle):boolean {
 return q.number===null&&!q.itemId&&!q.answers.length&&!q.grades.length&&!q.stem.some(f=>f.role==='question')
  &&(q.stem.length>0||q.teacherMarks.length>0||q.attempts.some(a=>a.fragments.length>0));
}
const numbered=new Intl.Collator('zh-CN',{numeric:true});
/** Paper, then printed number (2 before 10, 3(1) after 3), then photo. A question without a paper is
 * placed by the photo of its stem (or its first material). Unnumbered questions follow their paper. */
export function sortQuestions<T extends import('./contracts.js').QuestionBundle>(store:MaterialStore,questions:T[]):T[] {
 const photos=new Map((store.db.prepare('SELECT id FROM material_asset WHERE owner_id=? ORDER BY created_at,rowid').all(store.studentId) as {id:string}[]).map((a,i)=>[a.id,i]));
 const anchor=(q:T)=>{const stem=q.stem.filter(f=>f.role==='question');const fragments=stem.length?stem:[...q.stem,...q.attempts.flatMap(a=>a.fragments),...q.teacherMarks];
  return Math.min(Number.MAX_SAFE_INTEGER,...fragments.map(f=>photos.get(f.assetId)??Number.MAX_SAFE_INTEGER));};
 const keys=new Map(questions.map(q=>[q.id,{photo:anchor(q),paper:q.documentId??`photo:${anchor(q)}`}]));
 const paperRank=new Map<string,number>();
 for(const {photo,paper} of keys.values())paperRank.set(paper,Math.min(paperRank.get(paper)??Number.MAX_SAFE_INTEGER,photo));
 return [...questions].sort((a,b)=>{
  const x=keys.get(a.id)!,y=keys.get(b.id)!;
  return paperRank.get(x.paper)!-paperRank.get(y.paper)!||x.paper.localeCompare(y.paper)
   ||(a.number===null?1:0)-(b.number===null?1:0)||numbered.compare(a.number??'',b.number??'')
   ||x.photo-y.photo||a.id.localeCompare(b.id);
 });
}
/** Early (preview) selections need a verified, complete source stem before they file.
 * Explicit inclusion of an already extracted low-confidence question keeps its v2 policy.
 * When `store` is supplied for a paired set, a noisy answer-sheet stem reprint does not poison a verified paper stem. */
export function verifiedMaterialStem(q:import('./contracts.js').QuestionBundle, expected:import('./contracts.js').Fragment[]=[], store?:MaterialStore, lookup?:PairingLookup):boolean {
 const stem = store ? preferredQuestionStem(store, q, q.stem, q.stem, lookup) : q.stem;
 const filteredExpected = store ? preferredQuestionStem(store, q, expected, q.stem, lookup) : expected;
 return !unsupportedSubject(q.subject)&&!q.missing.includes('stem')&&!q.missing.includes('diagram')
  &&stem.some(f=>f.role==='question'&&!!f.text.trim())
  &&stem.every(f=>f.check==='passed'&&!f.uncertainties.length)
  &&stem.filter(f=>f.role==='question'&&f.requiresDiagram).every(f=>stem.some(d=>diagramCovers(f,d)))
  &&filteredExpected.every(f=>stem.some(s=>s.fragmentId===f.fragmentId&&s.sourceHash===f.sourceHash&&s.role===f.role));
}
/** The pre-#216 automatic-filing evidence test. Kept ONLY to decide whether an item that was already
 * filed before #216 (no inclusion row) keeps its place; it never files anything by itself any more. */
function automaticMistake(store:MaterialStore,questionId:string):boolean {
 const q=readQuestion(store,questionId)!;
 if(!verifiedMaterialStem(q,expectedIntakeStem(store,q),store)) return false;
 if(sheetVerdict(store,q)) return false;
 if(q.grades.some(g=>!g.stale&&g.source!=='intake'&&(g.result==='incorrect'||g.result==='partial'||(!!g.score&&typeof g.score.total==="number"&&g.score.total>0&&g.score.earned<g.score.total)))) return true;
 const preferred=preferredQuestionStem(store,q,q.stem);
 const marks=decisiveMarks(store,q);
 return marks.some(f=>f.check==='passed'&&!f.uncertainties.length&&markFragmentVerdict(f,questionFullMarks(q,preferred,f.subpart)).meansWrong);
}
/** #216: a question enters the notebook only through an explicit student inclusion (the select endpoint /
 * inclusion intent); new material never falls back to the automatic evidence test. An item that was
 * already filed before this change (the old automatic filing left no inclusion row) keeps exactly the
 * place it had: the same evidence test decides, so existing items keep showing and an undone alias
 * merge still loses eligibility just as before. */
export function questionIncluded(store:MaterialStore,questionId:string):boolean {
 const intent=inclusionIntent(store,questionId);
 if(intent!==null) return intent;
 const q=readQuestion(store,questionId);
 if(!q?.itemId) return false;
 return automaticMistake(store,questionId);
}
/** Fragment ids the student removed from a preview before that question could be filed. */
function dismissedPreviewFragments(store:MaterialStore):Set<string> {
 const ids=new Set<string>();
 for(const progress of readIntakeProgress(store).values()) for(const id of progress.dismissed??[]) ids.add(id);
 return ids;
}
export const INTAKE_NOTE_PREFIX = 'AI 判断：';
const INTAKE_NOTE_LABEL = { incorrect: '做错', partial: '部分做错', correct: '做对', uncertain: '还不能判断对错' } as const;

function judgmentText(grade: Grade): string {
 const reason = grade.findings.map(finding => finding.text.trim()).find(Boolean);
 return reason ? `${INTAKE_NOTE_LABEL[grade.result]}\n${reason}` : INTAKE_NOTE_LABEL[grade.result];
}

function currentIntakeGrade(store: MaterialStore, question: import('./contracts.js').QuestionBundle): Grade | undefined {
 if (questionIntakeVerdict(store, question).verdict !== 'confirm') return;
 const grades = question.grades.filter(grade => !grade.stale && grade.source === 'intake');
 const decided = grades.filter(grade => grade.result !== 'uncertain');
 if (!decided.length) return grades.find(grade => grade.result === 'uncertain');
 if (decided.every(grade => grade.result === decided[0]!.result)) return decided[0];
}

interface LegacyRemark { text: string; updatedAt: string | null; studentSaved: boolean }
interface GradeVersion { key: string; judgment: string; block: string; past: boolean; predatesNote: boolean }

/** The old writer sliced the entire prefixed block at 1000 UTF-16 code units before storing it in SQLite as UTF-8. */
function legacyJudgmentBlock(judgment: string): string {
 return Buffer.from((INTAKE_NOTE_PREFIX + judgment).slice(0, 1000)).toString('utf8');
}

function matchLegacyGrade(versions: GradeVersion[], note?: LegacyRemark): GradeVersion | null {
 if (!note) return null;
 // Reasons can span lines. Prefer the longest complete block which existed when the note was saved.
 const matches = versions.filter(v => v.predatesNote && (note.text === v.block || note.text.startsWith(v.block + '\n')));
 const match = matches.sort((a, b) => b.block.length - a.block.length)[0];
 if (!match) return null;
 if (note.studentSaved && (note.text === match.block || note.text === match.block + '\n')) return null;
 return match;
}

export function intakeJudgmentView(store: MaterialStore, questionId: string, oldNote?: LegacyRemark, rememberedGrade?: string | null) {
 const question = readQuestion(store, questionId);
 if (!question) return { current: null, history: [], matched: null };
 const chosen = currentIntakeGrade(store, question);
 const current = chosen ? judgmentText(chosen) : null;
 // Read versions for this student's question, including any identities that were merged into it.
 const rows = store.db.prepare(`WITH RECURSIVE family(id) AS (
   SELECT ? UNION SELECT m.source_key FROM material_legacy_map m JOIN family f ON m.question_id=f.id
   WHERE m.owner_id=? AND m.source_kind='question_alias'
 ) SELECT g.id, g.revision, g.content_json, julianday(g.created_at) <= julianday(?) AS predates_note,
     g.stale OR EXISTS (SELECT 1 FROM material_grade n WHERE n.id=g.id AND n.owner_id=g.owner_id AND n.revision>g.revision) AS past
   FROM material_grade g JOIN material_attempt a ON a.owner_id=g.owner_id AND a.id=g.attempt_id
   WHERE g.owner_id=? AND a.question_id IN (SELECT id FROM family) AND json_extract(g.content_json,'$.source')='intake'
   ORDER BY g.created_at DESC, g.rowid DESC`)
  .all(question.id, store.studentId, oldNote?.updatedAt ?? null, store.studentId) as
    { id: string; revision: number; content_json: string; past: number; predates_note: number | null }[];
 const versions: GradeVersion[] = rows.map(row => {
  const judgment = judgmentText(JSON.parse(row.content_json) as Grade);
  return { key: `${row.id}/${row.revision}`, judgment, block: legacyJudgmentBlock(judgment),
   past: !!row.past, predatesNote: !!row.predates_note };
 });
 const matched = matchLegacyGrade(versions, oldNote);
 // Competing live grades may never have produced a judgment. Only show a past version or a documented old note.
 const history = [...new Set(versions.filter(v => v.past || v.key === matched?.key || v.key === rememberedGrade)
  .map(v => v.judgment).filter(text => text !== current))];
 return { current, history, matched };
}
/** Fast-intake chapter (#209): only a 人教版 textbook chapter (see pepTextbook.ts) is written; anything else stays empty
 * (shown as 未分类, the student can classify it). Never writes item_category. */
function fastChapterOf(subject:string|null,raw:string):string|null {
 return matchPepChapter(subject,raw)?.title??null;
}
/** Called at mutation boundaries, never by material GETs. No mastery or evidence writes. */
export function syncMaterialLearning(store:MaterialStore):void {
 store.transaction(()=>{
  // One transaction-scoped pairing lookup, one question load, one inclusion pass (#388).
  // Sync never mutates hints/fragments/capture membership, so memoized pairing stays exact.
  const pairing=createPairingLookup(store);
  const dismissed=dismissedPreviewFragments(store);
  const all=store.listQuestions(pairing);
  const intents=inclusionIntents(store);
  for(const q of all) {
   // Every migrated item retains its original learning authority, including pre-mobile records.
   if(q.itemId&&(store.db.prepare('SELECT 1 FROM mobile_item_link WHERE item_id=?').get(q.itemId)||store.db.prepare("SELECT 1 FROM material_legacy_map WHERE owner_id=? AND source_kind='error_item' AND source_key=?").get(store.studentId,q.itemId))) continue;
   const intent=intents.get(q.id)??null;
   // A preview deleted before its question row existed has no inclusion row yet. Record that
   // choice when the question appears so a later cross or grade cannot file it automatically.
   if(intent===null&&!q.itemId&&q.stem.some(f=>f.role==='question'&&dismissed.has(f.fragmentId))){
    recordInclusion(store,q.id,false,q.revision); intents.set(q.id,false); continue;
   }
   // #216: no automatic filing. Without an explicit intent only an already-filed item (pre-#216
   // automatic filing or a migrated record) keeps its learning projection; new material waits for a pick.
   const included=intent??!!q.itemId;
   const effectiveStem = assembledEffectiveStem(store, q, all, pairing).filter(f => f.role === 'question');
   if(!effectiveStem.length) {
    // Retain the learning identity/history, but remove classification whose only
    // supporting stem was moved or undone. Legacy authority was excluded above.
    if(q.itemId) store.db.prepare('UPDATE error_item SET subject=? WHERE id=?').run(q.subject,q.itemId);
    continue;
   }
   if(!included&&!q.itemId) continue;
   const stem=effectiveStem;let itemId=q.itemId;
   // Fast intake carries knowledge points on the stem fragment (#209). They only fill empty tags, on INSERT and on
   // every later sync alike, so a second sync does not wipe what the first one wrote.
   const carrier=stem.find(f=>f.chapter!=null||(f.knowledgePoints&&f.knowledgePoints.length));
   const tags=q.tags.length?q.tags:(carrier?.knowledgePoints??[]);
   if(!itemId){
    const anchor=store.db.prepare(`SELECT s.id,s.batch_id FROM material_asset a JOIN source_asset s ON s.id=a.source_asset_id WHERE a.owner_id=? AND a.id=?`).get(store.studentId,stem[0]!.assetId) as {id:string;batch_id:string};
    const index=(store.db.prepare('SELECT COALESCE(MAX(item_index),0)+1 n FROM error_item WHERE asset_id=?').get(anchor.id) as {n:number}).n;
    // Fast intake carries the chapter on the stem fragment (#209). INSERT only: an existing item's chapter is never rewritten here.
    const chapter=carrier?.chapter?fastChapterOf(q.subject,carrier.chapter):null;
    itemId=newId('itm');
    store.db.prepare(`INSERT INTO error_item(id,student_id,batch_id,asset_id,item_index,subject,knowledge_tags,status,text_excerpt,created_at,updated_at,chapter) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(itemId,store.studentId,anchor.batch_id,anchor.id,index,q.subject,JSON.stringify(tags),'ready_for_reflection',questionExcerpt(assembledQuestionTexts(store,q,all,pairing).join('\n\n')),now(),now(),chapter);
    store.db.prepare('INSERT INTO material_item_link(owner_id,question_id,item_id) VALUES (?,?,?)').run(store.studentId,q.id,itemId);
   }else{
    store.db.prepare('UPDATE error_item SET text_excerpt=?,subject=?,knowledge_tags=?,updated_at=? WHERE id=?').run(questionExcerpt(assembledQuestionTexts(store,q,all,pairing).join('\n\n')),q.subject,JSON.stringify(tags),now(),itemId);
   }
  }
 });
}
/** Persists one validated intent without the learning projection; callers sync once. */
function recordInclusion(store:MaterialStore,questionId:string,included:boolean,expectedRevision:number):string {
 const q=readQuestion(store,questionId);if(!q)throw new MobileRequestError(404,'not_found','题目不存在。');
 if(typeof included!=='boolean'||!Number.isSafeInteger(expectedRevision))throw new MobileRequestError(400,'invalid_request','收录选项不合法。');
 if(q.revision!==expectedRevision)throw new MobileRequestError(409,'revision_conflict','材料已更新，请刷新后重试。');
 const family=questionFamily(store,q.id);
 for(const id of family){
  store.db.prepare('INSERT INTO material_inclusion(owner_id,question_id,included) VALUES (?,?,?) ON CONFLICT(owner_id,question_id) DO UPDATE SET included=excluded.included').run(store.studentId,id,included?1:0);
  store.db.prepare('UPDATE material_question SET revision=revision+1 WHERE owner_id=? AND id=?').run(store.studentId,id);
 }
 store.db.prepare('INSERT INTO material_inclusion_event(id,owner_id,question_id,included,family_json) VALUES (?,?,?,?,?)').run(newId('min'),store.studentId,q.id,included?1:0,JSON.stringify(family));
 return q.id;
}
export function setQuestionIncluded(store:MaterialStore,questionId:string,included:boolean,expectedRevision:number):{itemId:string|null;revision:number} {
 return store.transaction(()=>{
  const id=recordInclusion(store,questionId,included,expectedRevision);
  syncMaterialLearning(store);const next=readQuestion(store,id)!;return {itemId:next.itemId,revision:next.revision};
 });
}

/** Questions the student can still add in one step: a readable stem, a supported subject,
 * not yet in the notebook and never explicitly removed. #216: teacher-ticked (right) questions are
 * offered too — the student decides what is filed. Grouped by the photo of their first stem, in paper
 * and question-number order. */
export function notYetIncluded(store:MaterialStore,questions=store.listQuestions(),intents=inclusionIntents(store),pairing?:PairingLookup,memo?:StemMemo):{assetId:string;questions:import('./contracts.js').QuestionBundle[]}[] {
 const groups=new Map<string,import('./contracts.js').QuestionBundle[]>();
 for(const q of sortQuestions(store,questions)){
  if(q.itemId||unsupportedSubject(q.subject)||intents.has(q.id))continue;
  const stem=assembledEffectiveStem(store,q,questions,pairing,memo).filter(f=>f.role==='question');
  if(!stem.length)continue;
  const assetId=stem[0]!.assetId;
  groups.set(assetId,[...(groups.get(assetId)??[]),q]);
 }
 return [...groups].map(([assetId,questions])=>({assetId,questions}));
}
/** Notebook-level nudge: questions still waiting to be added, failed photos, photos in progress. Read-only. */
export function materialIntakeSummary(store:MaterialStore):{pending:number;failed:number;processing:number} {
 const rows=store.db.prepare(`SELECT j.state FROM material_job j WHERE j.owner_id=? AND j.kind='extract'
  AND NOT EXISTS (SELECT 1 FROM material_job n WHERE n.owner_id=j.owner_id AND n.kind='extract' AND n.asset_id=j.asset_id AND n.rowid>j.rowid)`).all(store.studentId) as {state:string}[];
 return {pending:notYetIncluded(store).reduce((n,g)=>n+g.questions.length,0),failed:rows.filter(r=>r.state==='failed'||r.state==='interrupted').length,processing:rows.filter(r=>r.state==='queued'||r.state==='running').length};
}
/** Batch inclusion. Each pick carries the revision the student saw; a changed question is skipped, never guessed. */
export function includeQuestions(store:MaterialStore,picks:{questionId:string;revision:number}[]):{included:number;skipped:number} {
 return store.transaction(()=>{
  let skipped=0;const recorded:string[]=[];const already:string[]=[];const seen=new Set<string>();
  // Validate and persist every intent first; the learning projection then runs once for the whole batch.
  for(const pick of picks){
   const q=readQuestion(store,pick.questionId);
   if(!q||seen.has(q.id)||unsupportedSubject(q.subject)){skipped++;continue;}
   seen.add(q.id);
   if(q.itemId&&inclusionIntent(store,q.id)!==false){already.push(q.id);continue;}
   try{recorded.push(recordInclusion(store,q.id,true,pick.revision));}
   catch(error){if(error instanceof MobileRequestError&&[400,404,409].includes(error.status)){skipped++;continue;}throw error;}
  }
  if(recorded.length)syncMaterialLearning(store);
  const landed=recorded.filter(id=>readQuestion(store,id)?.itemId).length;
  return {included:already.length+landed,skipped:skipped+recorded.length-landed};
 });
}
/** Record that these candidates stay out of the notebook. Never creates an item.
 * A question that already has one is skipped; use the discard path to unfile it. */
export function excludeQuestions(store:MaterialStore,picks:{questionId:string;revision:number}[]):{excluded:string[];skipped:string[]} {
 return store.transaction(()=>{
  const excluded:string[]=[];const skipped:string[]=[];const seen=new Set<string>();let recorded=0;
  for(const pick of picks){
   const q=readQuestion(store,pick.questionId);
   if(!q||seen.has(q.id)){skipped.push(pick.questionId);continue;}
   seen.add(q.id);
   if(q.itemId){skipped.push(q.id);continue;}
   if(inclusionIntent(store,q.id)===false){excluded.push(q.id);continue;}
   try{recordInclusion(store,q.id,false,pick.revision);recorded++;excluded.push(q.id);}
   catch(error){if(error instanceof MobileRequestError&&[400,404,409].includes(error.status)){skipped.push(q.id);continue;}throw error;}
  }
  if(recorded)syncMaterialLearning(store);
  const filed=new Set(excluded.filter(id=>readQuestion(store,id)?.itemId));
  return {excluded:excluded.filter(id=>!filed.has(id)),skipped:[...skipped,...filed]};
 });
}

/** Current source-backed textual observations, including imported answer and unknown fragments.
 * Generated/manual ReferenceAnswer records remain separate; they never become photographed observations. */
export function learningObservationFragments(store:MaterialStore,questionId:string):import('./contracts.js').Fragment[] {
 const id=resolveQuestionId(store,questionId);
 const rows=store.db.prepare(`SELECT f.content_json FROM material_link_event l
 JOIN material_fragment f ON f.owner_id=l.owner_id AND f.id=l.fragment_id AND f.revision=l.fragment_revision
 WHERE l.owner_id=? AND l.question_id=? AND NOT EXISTS (
 SELECT 1 FROM material_link_event n WHERE n.owner_id=l.owner_id AND n.fragment_id=l.fragment_id AND n.revision>l.revision)`)
 .all(store.studentId,id) as {content_json:string}[];
 return rows.map(r=>JSON.parse(r.content_json) as import('./contracts.js').Fragment)
 .filter(f=>f.role!=='question'&&f.role!=='diagram')
 .sort((a,b)=>(a.page??Number.MAX_SAFE_INTEGER)-(b.page??Number.MAX_SAFE_INTEGER)||a.order-b.order||a.fragmentId.localeCompare(b.fragmentId));
}

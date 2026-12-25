import { canonicalQuestionNumber, createPairingLookup, effectivePageKindOf, normalizeSubpart, pairingForAsset, questionInPairedSet, type PairingLookup } from './answerSheet.js';
import { syncMaterialLearning } from './learning.js';
import { newId } from '../db/connection.js';
import type { CaptureHints, DocumentClues, Extraction, Fragment, QuestionBundle } from './contracts.js';
import type { MaterialStore } from './store.js';
import { answerBasis, currentLink, latestFragments, readQuestion, resolveQuestionId } from './queries.js';
import { intakeGroupKey, isRejectedQuestion } from './regionPolicy.js';

/** Paired sets keep each blank separate. A worksheet still groups a printed number together. */
function groupKey(fragment: { fragmentId: string; number: string | null; subpart: string | null; role: string; uncertainties: readonly string[] }, paired: boolean): string {
  if (!paired || isRejectedQuestion(fragment) || fragment.number === null) return intakeGroupKey(fragment);
  return `number:${canonicalQuestionNumber(fragment.number) ?? fragment.number}\0${normalizeSubpart(fragment.subpart) ?? ''}`;
}

type Asset = { id:string; document_id:string|null; hints_json:string; extraction_json:string|null };
export function materialAsset(store:MaterialStore,id:string):Asset {
  const row=store.db.prepare('SELECT * FROM material_asset WHERE owner_id=? AND id=?').get(store.studentId,id) as Asset|undefined;
  if (!row) throw new Error('asset not found'); return row;
}
function setUnresolved(store:MaterialStore,id:string,reasons:string[]):void {
  store.db.prepare('UPDATE material_question SET unresolved_json=? WHERE owner_id=? AND id=?').run(JSON.stringify([...new Set(reasons)]),store.studentId,id);
}
function documentFor(store:MaterialStore,asset:Asset,clues:DocumentClues,hints:CaptureHints):string|null {
  const explicit=asset.document_id??hints.documentId;
  if (explicit) {
    if (!store.db.prepare('SELECT 1 FROM material_document WHERE owner_id=? AND id=?').get(store.studentId,explicit)) throw new Error('document not found');
    return explicit;
  }
  // The student grouped these pages as one submission (试卷 + 答题卡). That is the document,
  // even when the pages have no shared printed code.
  if (hints.captureMode === 'multi') {
    const capture = store.db.prepare('SELECT capture_id FROM material_asset WHERE owner_id=? AND id=?').get(store.studentId, asset.id) as { capture_id: string } | undefined;
    if (!capture) throw new Error('asset not found');
    const id = `set_${capture.capture_id}`;
    store.db.prepare('INSERT OR IGNORE INTO material_document(id,owner_id,clues_json) VALUES (?,?,?)').run(id, store.studentId, JSON.stringify({ ...clues, setCaptureId: capture.capture_id }));
    return id;
  }
  // A title, label, timestamp, batch, or model confidence never proves document identity.
  const code=clues.printedCode?.trim(); if (!code) return null;
  const matches=(store.db.prepare('SELECT id,clues_json FROM material_document WHERE owner_id=?').all(store.studentId) as {id:string;clues_json:string}[])
    .filter(row=>JSON.parse(row.clues_json).printedCode?.trim()===code);
  if (matches.length>1) return null;
  if (matches.length===1) {
    const known=JSON.parse(matches[0]!.clues_json) as DocumentClues;
    if (known.subject && clues.subject && known.subject!==clues.subject || known.date && clues.date && known.date!==clues.date) return null;
    return matches[0]!.id;
  }
  const id=newId('mdoc'); store.db.prepare('INSERT INTO material_document(id,owner_id,clues_json) VALUES (?,?,?)').run(id,store.studentId,JSON.stringify(clues)); return id;
}
function allFragments(store:MaterialStore,q:QuestionBundle):Fragment[] {
  const rows=store.db.prepare(`SELECT f.content_json FROM material_link_event l JOIN material_fragment f ON f.owner_id=l.owner_id AND f.id=l.fragment_id AND f.revision=l.fragment_revision
    WHERE l.owner_id=? AND l.question_id=? AND NOT EXISTS (SELECT 1 FROM material_link_event n WHERE n.owner_id=l.owner_id AND n.fragment_id=l.fragment_id AND n.revision>l.revision)`).all(store.studentId,q.id) as {content_json:string}[];
  return rows.map(r=>JSON.parse(r.content_json) as Fragment);
}
function compatible(store:MaterialStore,q:QuestionBundle,fragments:Fragment[],explicitAttempt?:string,paired=false,lookup?:PairingLookup):boolean {
  const existing=allFragments(store,q).filter(f=>!fragments.some(n=>n.fragmentId===f.fragmentId));
  // Stem scope is authoritative. Before a stem arrives, use the substantive
  // provisional material; an unrelated unscoped annotation cannot widen it.
  const stems=existing.filter(f=>f.role==='question');
  const work=existing.filter(f=>f.role==='student_work'||f.role==='correction');
  const scopeEvidence=stems.length?stems:work.length?work:existing.filter(f=>f.role==='diagram'||f.role==='reference_answer'||f.role==='teacher_mark');
  const sameSide=(aAsset:string,bAsset:string):boolean=>{
    if (!paired) return true;
    const aKind=effectivePageKindOf(store,aAsset,lookup), bKind=effectivePageKindOf(store,bAsset,lookup);
    return !((aKind==='answer_sheet'&&bKind==='paper')||(aKind==='paper'&&bKind==='answer_sheet'));
  };
  for (const f of fragments) {
    if (existing.some(e=>e.role==='question'&&f.role==='question'&&normalizeSubpart(e.subpart)===normalizeSubpart(f.subpart)&&e.text.trim()!==f.text.trim()&&sameSide(e.assetId,f.assetId))) return false;
    if ((f.role==='student_work'||f.role==='correction')&&!explicitAttempt&&existing.some(e=>e.role==='student_work'&&e.assetId!==f.assetId&&sameSide(e.assetId,f.assetId))) return false;
    // Null never covers a named scope (or vice versa). An explicit selected
    // attempt can carry a user-authorized continuation across subparts.
    const scopedMaterial=f.role!=='teacher_mark'&&f.role!=='unknown'||f.subpart!==null;
    if (!explicitAttempt&&existing.length&&scopedMaterial&&!scopeEvidence.some(e=>normalizeSubpart(e.subpart)===normalizeSubpart(f.subpart))) return false;
  }
  return true;
}
/** Only an unadopted projection of the currently attached photo references may change question ownership.
 * Independently authored/imported text, AI results, grading, learning and explicit adoption stay protected.
 */
function photoReferenceProvisional(store:MaterialStore,q:QuestionBundle):boolean {
  const fragments=allFragments(store,q);
  if (q.itemId||q.attempts.length||q.grades.length||!fragments.length||fragments.some(f=>f.role!=='reference_answer')) return false;
  if (store.db.prepare('SELECT 1 FROM material_answer_selection WHERE owner_id=? AND question_id=?').get(store.studentId,q.id)) return false;
  const history=store.db.prepare('SELECT source,dependencies_json,content_json FROM material_answer WHERE owner_id=? AND question_id=?').all(store.studentId,q.id) as {source:string;dependencies_json:string;content_json:string}[];
  return history.every(row=>{
    const dependency=JSON.parse(row.dependencies_json) as {version?:number;kind?:string;fragmentId?:string};
    const answer=JSON.parse(row.content_json) as {fragmentIds?:string[]};
    return row.source==='imported'&&dependency.version===2&&dependency.kind==='imported'&&
      answer.fragmentIds?.length===1&&answer.fragmentIds[0]===dependency.fragmentId&&fragments.some(f=>f.fragmentId===dependency.fragmentId);
  });
}
/** A first stem may supplement an answer card, but can never take ownership of its history. */
function pureStemSupplement(store:MaterialStore,q:QuestionBundle):boolean {
  const fragments=allFragments(store,q);
  return !q.itemId&&!q.attempts.length&&!q.answers.length&&!q.grades.length&&fragments.some(f=>f.role==='question')&&
    fragments.every(f=>f.role==='question'||f.role==='diagram')&&
    !store.db.prepare('SELECT 1 FROM material_answer WHERE owner_id=? AND question_id=?').get(store.studentId,q.id)&&
    !store.db.prepare('SELECT 1 FROM material_answer_selection WHERE owner_id=? AND question_id=?').get(store.studentId,q.id);
}
function neverHadStem(store:MaterialStore,q:QuestionBundle):boolean {
  return q.attempts.some(a=>a.fragments.some(f=>f.role==='student_work'))&&!q.stem.length&&!store.db.prepare(`SELECT 1 FROM material_link_event l JOIN material_fragment f ON f.owner_id=l.owner_id AND f.id=l.fragment_id AND f.revision=l.fragment_revision
    WHERE l.owner_id=? AND l.question_id=? AND json_extract(f.content_json,'$.role') IN ('question','diagram')`).get(store.studentId,q.id);
}
/** Freeze eligible authored answers before linking, bind after the entire operation's final link event.
 * No history is rewritten: the empty-stem version remains stale, with a separately recorded completion version. */
function prepareFirstStemCompletion(store:MaterialStore,q:QuestionBundle):()=>void {
  if(!neverHadStem(store,q))return ()=>{};
  const winner=q.id;
  const pendingManual=store.db.prepare("SELECT * FROM material_answer a WHERE owner_id=? AND question_id=? AND source='manual' AND stale=0 AND json_extract(dependencies_json,'$.version')=1 AND json_array_length(dependencies_json,'$.fragments')=0 AND NOT EXISTS (SELECT 1 FROM material_answer n WHERE n.owner_id=a.owner_id AND n.id=a.id AND n.revision>a.revision)").all(store.studentId,winner) as {id:string;revision:number;basis_key:string;content_json:string}[];
  return ()=>{if(!readQuestion(store,winner)?.stem.some(f=>f.role==='question'))return;for(const row of pendingManual){
    const basis=answerBasis(store,winner);const answer={...JSON.parse(row.content_json),revision:row.revision+1,basisKey:basis.basisKey,stale:false};
    const dependencies={...basis.dependencies,firstCompletion:{answerId:row.id,revision:row.revision,basisKey:row.basis_key}};
    store.db.prepare('INSERT INTO material_answer(id,revision,owner_id,question_id,source,basis_key,dependencies_json,content_json) VALUES (?,?,?,?,?,?,?,?)').run(row.id,answer.revision,store.studentId,winner,'manual',basis.basisKey,JSON.stringify(dependencies),JSON.stringify(answer));
    const selection=store.db.prepare('SELECT answers_json FROM material_answer_selection WHERE owner_id=? AND question_id=?').get(store.studentId,winner) as {answers_json:string}|undefined;
    if(selection){const saved=JSON.parse(selection.answers_json) as {id:string;revision:number}[];store.db.prepare('UPDATE material_answer_selection SET answers_json=? WHERE owner_id=? AND question_id=?').run(JSON.stringify(saved.map(a=>a.id===row.id&&a.revision===row.revision?{...a,revision:answer.revision}:a)),store.studentId,winner);}
  }};
}
/** Merge only records whose evidence is compatible. Original rows/events/attempts remain available for undo/history. */
export function mergeQuestions(store:MaterialStore,one:string,two:string,afterLinks:(()=>void)[],options?:{deferLearningSync?:boolean;pairing?:PairingLookup}):string|null {
  const pairing=options?.pairing??createPairingLookup(store);
  one=resolveQuestionId(store,one); two=resolveQuestionId(store,two); if (one===two) return one;
  const a=readQuestion(store,one,pairing)!; const b=readQuestion(store,two,pairing)!;
  if (a.itemId&&b.itemId&&a.itemId!==b.itemId) { setUnresolved(store,a.id,[...a.unresolved,'learning_conflict']); setUnresolved(store,b.id,[...b.unresolved,'learning_conflict']); return null; }
  const photoLoser=photoReferenceProvisional(store,a)&&b.stem.some(f=>f.role==='question')?a.id:photoReferenceProvisional(store,b)&&a.stem.some(f=>f.role==='question')?b.id:null;
  const stemLoser=pureStemSupplement(store,a)&&neverHadStem(store,b)?a.id:pureStemSupplement(store,b)&&neverHadStem(store,a)?b.id:null;
  if (!photoLoser&&!stemLoser&&(a.answers.length||b.answers.length||a.grades.length||b.grades.length)) {
    setUnresolved(store,a.id,[...a.unresolved,'result_history_conflict']); setUnresolved(store,b.id,[...b.unresolved,'result_history_conflict']); return null;
  }
  const paired = questionInPairedSet(store, a, pairing) || questionInPairedSet(store, b, pairing);
  if (!compatible(store,a,allFragments(store,b),undefined,paired,pairing)) return null;
  // A photo-only supplement retains the stem identity and any existing learning/history.
  // Other history-free merges retain the existing learning link, then the earlier identity.
  const order=store.db.prepare('SELECT id FROM material_question WHERE owner_id=? AND id IN (?,?) ORDER BY rowid').all(store.studentId,one,two) as {id:string}[];
  const winner=stemLoser?(stemLoser===a.id?b.id:a.id):photoLoser?(photoLoser===a.id?b.id:a.id):a.itemId?a.id:b.itemId?b.id:order[0]!.id; const loser=winner===one?two:one;
  const loserQ=readQuestion(store,loser,pairing)!; const winnerQ=readQuestion(store,winner,pairing)!;
  const complete=stemLoser?prepareFirstStemCompletion(store,winnerQ):()=>{};
  const attempts=new Map<string,string>();
  for (const fragment of allFragments(store,loserQ)) {
    const link=currentLink(store,fragment.fragmentId)!;
    let attemptId:string|null=null;
    if (link.attempt_id) {
      if (!attempts.has(link.attempt_id)) attempts.set(link.attempt_id,store.createAttempt(winner).id);
      attemptId=attempts.get(link.attempt_id)!;
    }
    store.linkFragment(fragment.fragmentId,fragment.revision,{questionId:winner,attemptId},link.revision,{reason:'merge',from:loser},{deferLearningSync:true,pairing});
  }
  // One sync after the whole move (#388), at the same boundary the last per-link sync used to run.
  if (!options?.deferLearningSync) syncMaterialLearning(store);
  store.db.prepare("INSERT INTO material_legacy_map(owner_id,source_kind,source_key,question_id,details_json) VALUES (?,'question_alias',?,?,?)").run(store.studentId,loser,winner,JSON.stringify({reason:'compatible_document'}));
  store.db.prepare('UPDATE material_question SET document_id=?,revision=revision+1 WHERE owner_id=? AND id=?').run(winnerQ.documentId??loserQ.documentId,store.studentId,winner);
  setUnresolved(store,winner,[...winnerQ.unresolved,...loserQ.unresolved].filter(r=>r!=='document'&&r!=='association'&&r!=='result_history_conflict'));
  afterLinks.push(complete);
  return winner;
}

/** Strong document evidence plus a unique compatible candidate; ambiguous fragments retain local provisional IDs. */
export function reconcileAsset(store:MaterialStore,assetId:string,options?:{deferLearningSync?:boolean;pairing?:PairingLookup}):{linked:number;pending:string[]} {
  return store.transaction(()=>{
    const asset=materialAsset(store,assetId); const hints=JSON.parse(asset.hints_json) as CaptureHints;
    const extraction=asset.extraction_json?JSON.parse(asset.extraction_json) as Extraction:null;
    const fragments=latestFragments(store,assetId); if (!extraction||!fragments.length) return {linked:0,pending:[]};
    // Transaction-scoped pairing memoization (#388): reconcile never mutates hints_json or fragment rows,
    // so every memoized pairing value equals a fresh uncached query for the whole transaction.
    const pairing=options?.pairing??createPairingLookup(store);
    const documentId=documentFor(store,asset,extraction.document,hints);
    if (documentId!==asset.document_id) store.db.prepare('UPDATE material_asset SET document_id=? WHERE owner_id=? AND id=?').run(documentId,store.studentId,assetId);
    let linked=0; const pending=new Set<string>();
    const completions:(()=>void)[]=[];
    const paired = pairingForAsset(store, assetId, pairing) === 'paired';
    const groups=new Map<string,Fragment[]>();
    for (const fragment of fragments) {
      const key=groupKey(fragment, paired);
      groups.set(key,[...(groups.get(key)??[]),fragment]);
    }
    for (const group of groups.values()) {
      // A heading the verifier rejected stays in the extraction and is not a question.
      if (group.every(isRejectedQuestion)) continue;
      if (group.every(f=>currentLink(store,f.fragmentId))) {
        for (const f of group) {
          const old=currentLink(store,f.fragmentId)!;
          if (old.fragment_revision!==f.revision) { store.linkFragment(f.fragmentId,f.revision,old.question_id?{questionId:old.question_id,attemptId:old.attempt_id}:null,old.revision,{reason:'extraction_revision'},{deferLearningSync:true,pairing}); linked++; }
          if (old.question_id && readQuestion(store,old.question_id,pairing)!.unresolved.length) pending.add(resolveQuestionId(store,old.question_id));
        }
        continue;
      }
      const first=group[0]!; const existingIds=[...new Set(group.map(f=>currentLink(store,f.fragmentId)?.question_id).filter((id):id is string=>!!id).map(id=>resolveQuestionId(store,id)))];
      let questionId=existingIds.length===1?existingIds[0]:undefined;
      let reason:string|null=null;
      let selectedAttempt: string | undefined;
      if (hints.questionId) {
        const explicit=readQuestion(store,hints.questionId,pairing); if (!explicit) throw new Error('question not found');
        const firstNum = canonicalQuestionNumber(first.number);
        const explicitNum = canonicalQuestionNumber(explicit.number);
        if (first.number!==null&&explicit.number!==null&&(firstNum===null||explicitNum===null?first.number!==explicit.number:firstNum!==explicitNum)) reason='number_conflict';
        else if (documentId&&explicit.documentId&&explicit.documentId!==documentId) reason='document_conflict';
        else { questionId=explicit.id; selectedAttempt=hints.attemptId; }
      }
      if (!questionId && !reason && documentId && first.number!==null) {
        const wantedNumber = canonicalQuestionNumber(first.number);
        const wanted = normalizeSubpart(first.subpart);
        const candidates=wantedNumber===null ? [] : store.listQuestionsByDocument(documentId,pairing).filter(q=>{
          if (q.documentId!==documentId||canonicalQuestionNumber(q.number)!==wantedNumber) return false;
          if (!paired) return true;
          const stem = q.stem.find(fragment => fragment.role==='question') ?? q.stem[0] ?? q.teacherMarks[0] ?? q.attempts.flatMap(attempt => attempt.fragments)[0];
          return normalizeSubpart(stem?.subpart ?? null) === wanted;
        });
        // Content filtering must never turn two competing same-number candidates into a fake unique match.
        if (candidates.length===1&&compatible(store,candidates[0]!,group,selectedAttempt,paired,pairing)) questionId=candidates[0]!.id;
        else if (candidates.length) reason='association';
      }
      if (questionId && selectedAttempt) {
        const attempt=readQuestion(store,questionId,pairing)!.attempts.find(a=>a.id===selectedAttempt); if (!attempt) throw new Error('attempt not found');
      }
      if (questionId && !compatible(store,readQuestion(store,questionId,pairing)!,group,selectedAttempt,paired,pairing)) { questionId=undefined; selectedAttempt=undefined; reason='association'; }
      if (!questionId) questionId=store.createQuestion({documentId,number:first.number,subject:extraction.document.subject,unresolved:reason?[reason]:documentId?[]:['document']}).id;
      if (reason || !documentId && !hints.questionId) { pending.add(questionId); setUnresolved(store,questionId,[...(readQuestion(store,questionId,pairing)!.unresolved),reason??'document']); }
      if(group.some(f=>f.role==='question'))completions.push(prepareFirstStemCompletion(store,readQuestion(store,questionId,pairing)!));
      let attemptId=selectedAttempt??null;
      // Local co-occurrence can join fragments from one image. Cross-image continuation requires explicit attempt context.
      if (!attemptId) {
        const local=group.map(f=>currentLink(store,f.fragmentId)).find(l=>l?.question_id===questionId&&l.attempt_id);
        attemptId=local?.attempt_id??null;
        if (!attemptId&&group.some(f=>f.role==='student_work'||f.role==='correction')) attemptId=store.createAttempt(questionId).id;
      }
      for (const f of group) {
        const old=currentLink(store,f.fragmentId);
        // Extraction retries update evidence versions but never undo a manual decision.
        if (old) {
          if (old.fragment_revision!==f.revision) { store.linkFragment(f.fragmentId,f.revision,old.question_id?{questionId:old.question_id,attemptId:old.attempt_id}:null,old.revision,{reason:'extraction_revision'},{deferLearningSync:true,pairing}); linked++; }
          continue;
        }
        store.linkFragment(f.fragmentId,f.revision,{questionId,attemptId:f.role==='student_work'||f.role==='correction'?attemptId:null},0,{reason:reason?'provisional':documentId?'document':'cooccurrence',documentId},{deferLearningSync:true,pairing}); linked++;
      }
    }
    // A locally anchored question needs no document choice. Unknown-document work on
    // another image still has no local stem and remains pending; manual splits are respected.
    const localTargets=new Map<string,Fragment[]>();
    for (const fragment of fragments) {
      const target=currentLink(store,fragment.fragmentId)?.question_id; if (!target) continue;
      const id=resolveQuestionId(store,target); localTargets.set(id,[...(localTargets.get(id)??[]),fragment]);
    }
    for (const [id,local] of localTargets) {
      const question=readQuestion(store,id,pairing)!;
      const unresolved=local.some(fragment=>fragment.role==='question')?question.unresolved.filter(reason=>reason!=='document'):question.unresolved;
      if (unresolved.length!==question.unresolved.length) setUnresolved(store,id,unresolved);
      if (unresolved.length) pending.add(id); else pending.delete(id);
    }
    for(const complete of completions)complete();
    if (!options?.deferLearningSync) syncMaterialLearning(store);
    return {linked,pending:[...pending]};
  });
}

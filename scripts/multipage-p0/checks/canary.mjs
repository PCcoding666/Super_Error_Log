// These probes test the evaluator. Keep their outcomes separate from any measured app results.
import { score } from '../lib/score.mjs';
import { cells, checkIds, createCheckCase } from './fixtures.mjs';
export { checkIds, createCheckCase };

function forget(view, id) {
  for (const slot of ['stem', 'work', 'marks', 'figures']) {
    view[slot] = view[slot].filter((ref) => ref !== id);
  }
  if ('workCount' in view) view.workCount = view.work.length;
  if ('markCount' in view) view.markCount = view.marks.length;
}

// Each mutation starts with a fresh projection. Helpers edit the observed links only.
// Named fragments make the intended source explicit even when the question number is corrupted.
function edit(x, n) {
  const card = x.cards.find((c) => c.n === n),
    row = card.rows[0];
  const detail = row.detail,
    item = x.items.find((i) => i.n === n);
  const find = (id) => {
    const f = x.fragments.find((t) => t.id === id);
    if (!f) throw Error('Unknown synthetic fragment ' + id);
    return f;
  };
  const detach = (id) => {
    const f = find(id);
    f.owners = [];
    for (const r of x.cards.flatMap((c) => c.rows)) {
      r.refs = r.refs.filter((ref) => ref !== id);
      r.direct = r.direct.filter((ref) => ref !== id);
      forget(r.detail, id);
    }
    for (const record of x.items) forget(record, id);
    return f;
  };
  const cut = (id) => {
    const f = detach(id);
    x.fragments.splice(x.fragments.indexOf(f), 1);
  };
  const attach = (f, slot) => {
    f.owners = [row.id];
    row.refs.push(f.id);
    row.direct.push(f.id);
    detail[slot].push(f.id);
    item[slot].push(f.id);
    detail.workCount = detail.work.length;
    detail.markCount = detail.marks.length;
  };
  const add = (id, changes, slot = 'work') => {
    const copy = { ...structuredClone(find(id)), id: 'extra-' + id, number: n, ...changes };
    x.fragments.push(copy);
    attach(copy, slot);
  };
  const verdict = (value) => {
    row.verdict = detail.verdict = value;
    row.preselected = detail.preselected = value === 'wrong';
  };
  return { x, card, row, detail, item, find, cut, detach, attach, add, verdict };
}

export const probes = [];
const target =
  (id, n = 1) =>
  (name, expected, inject) => {
    probes.push({ id, n, name, expected, mutate: (projection) => inject(edit(projection, n)) });
  };
const shape = target('geometry'),
  arithmetic = target('geometry', 2);
const choice = target('choices'),
  clean = target('unmarked');
const continued = target('continued'),
  missing = target('missing-sheet'),
  split = target('split-answer');

// Source identity and preservation from list through detail to filed item.
shape('试卷题干完全丢失', 'no_source_stem', ({ cut }) => cut('rectangle'));
shape('以答题纸作为原题来源', 'incorrect_primary_source', ({ detail }) => {
  detail.origin = 's1';
});
shape('列表摘录未经核实', 'unverified_excerpt', ({ row }) => {
  row.list.excerptVerified = false;
});
shape('详情全文未经核实', 'detail_stem_unverified', ({ detail }) => {
  detail.stemVerified = false;
});
shape('入库题干未经核实', 'item_stem_unverified', ({ item }) => {
  item.stemVerified = false;
});
shape('入库只保存列表摘要', 'item_excerpt_only', ({ item }) => {
  item.fallbackExcerpt = true;
});
shape('详情引用答题纸重印题干', 'reprinted_stem', ({ add }) => add('rectangle', { page: 's1' }, 'stem'));
shape('丢弃原题方格图', 'incomplete_figure', ({ cut }) => cut('grid'));
shape('漏掉答题区底图', 'incomplete_template', ({ cut }) => cut('outline'));
shape('底图被当成手绘答案', 'drawing_crop_only', ({ cut }) => cut('diagonal'));
shape('入库时丢弃手绘线段', 'incomplete_drawing', ({ item }) => forget(item, 'diagonal'));
shape('入库时丢弃蓝笔订正', 'incomplete_correction', ({ item }) => forget(item, 'revision'));
shape('题框正确但题干换成其他文字', 'content_mismatch', ({ find }) => {
  find('rectangle').text = '用文字描述正方形';
});
shape('数值只匹配前缀', 'content_mismatch', ({ find }) => {
  find('length').text = '周长=100';
});
choice('只有批改与订正仍算正式作答', 'legacy_without_work', ({ cut }) => cut('days'));
shape('保留试卷演算却丢掉全部正式作答', 'draft_only', ({ cut }) => {
  for (const id of ['length', 'area', 'diagonal']) cut(id);
});

// Geometry, ownership, split content, hidden fragments and conflicting observations.
shape('同一行解答重复识别', 'duplicate_ink', ({ add }) => add('length', {}));
shape('同一行有两种矛盾读法', 'conflicting_ink', ({ add }) => add('length', { text: '周长=6' }));
split('分段解答的后半段未保存', 'lost_segment', ({ item }) => forget(item, 'tail'));
split('分段解答的前半段未展示', 'lost_segment', ({ detail }) => forget(detail, 'remaining'));
split('分段文字位置颠倒后仍拼接', 'content_mismatch', ({ find }) => {
  [find('remaining').box, find('tail').box] = [find('tail').box, find('remaining').box];
});
arithmetic('邻题答案改写题号后串题', 'wrong_owner', ({ detach, attach }) => {
  const f = detach('length');
  f.number = 2;
  attach(f, 'work');
});
shape('无题号的答案留在隐藏层', 'orphan_unnumbered_work', ({ detach }) => {
  detach('area').number = null;
});
shape('教师评分留在隐藏层', 'hidden_mark', ({ detach }) => detach('points'));
shape('两小问答案对调', 'wrong_subpart', ({ find }) => {
  find('length').part = '2';
  find('area').part = '1';
});
shape('漏掉小问编号', 'missing_subpart_link', ({ find }) => {
  find('area').part = '';
});
shape('作答框等量覆盖两个小问', 'ambiguous', ({ find }) => {
  find('length').box = cells(0, 0, 4, 2);
});
shape('作答框跨界并入另一小问', 'merged_parts', ({ find }) => {
  find('length').box = cells(0, 0, 4, 1.7);
});
shape('一个框覆盖整张答题纸', 'incomplete_work', ({ find }) => {
  find('length').box = [0, 0, 1000, 1000];
});
shape('作答只剩一个小角', 'incomplete_work', ({ find }) => {
  find('area').box = cells(0, 1, 1);
});
shape('答案框同时覆盖相邻两题', 'merged_questions', ({ find }) => {
  find('area').box = cells(0, 1, 4, 6);
});
arithmetic('订正越界混入下一题作答', 'correction_in_answer', ({ find }) => {
  find('sum').box = [...find('revision').box];
  find('sum').text = find('revision').text;
});
choice('红色订正误作教师加分', 'correction_as_grade', ({ detach, attach }) => {
  const f = detach('revisionB');
  f.role = 'teacher_mark';
  f.text = '+1';
  attach(f, 'marks');
});
choice('把身份填涂区认作答案', 'attached_identity', ({ find }) => {
  find('days').box = cells(0, 0, 4);
});
choice('卷面总分挂到一道题', 'attached_aggregate', ({ add }) => {
  add('cross', { text: '20分', box: cells(8, 0, 2) }, 'marks');
});

// Multiple choice must use the marked bubble, not a nearby letter or the correction.
choice('用订正选项覆盖原答', 'choice_mismatch', ({ find }) => {
  find('days').text = 'B';
});
choice('否定语句中的字母被算作选中', 'choice_mismatch', ({ find }) => {
  find('days').text = '未选D';
});
choice('单选题出现两个可能选项', 'choice_mismatch', ({ find }) => {
  find('days').text = 'D或A';
});
choice('空选项标签被当作答案', 'choice_mismatch', ({ find }) => {
  find('days').text = '[A][B][C][D]';
});
choice('两个涂卡格合成一个答案', 'choice_block', ({ find }) => {
  find('days').box = cells(0, 3, 6);
});
choice('合并的涂卡格藏在后台', 'hidden_choice_block', ({ detach }) => {
  detach('days').box = cells(0, 3, 6);
});
choice('同一选项被内外两框计入', 'duplicate_choice', ({ add }) => add('days', { box: cells(2, 3), text: 'D' }));
choice('同一涂卡格存在不同选择', 'choice_conflict', ({ add }) => add('days', { box: cells(1, 3), text: 'A' }));

// Mark semantics, verification, and independent score evidence.
clean('无批改题目凭空出现教师勾号', 'invented_mark', ({ add }) => {
  add('remaining', { role: 'teacher_mark', text: '✓' }, 'marks');
});
shape('分数片段低置信', 'unverified_score', ({ find }) => {
  find('points').check = 'low';
});
shape('实得分抄错', 'mark_value_mismatch', ({ find }) => {
  find('points').text = '2分';
});
arithmetic('对勾读成叉号', 'mark_value_mismatch', ({ find }) => {
  find('tick').text = '✗';
});
arithmetic('对勾读成扣分', 'mark_value_mismatch', ({ find }) => {
  find('tick').text = '扣2分';
});
shape('同一处得分有两种读数', 'conflicting_marks', ({ add }) => add('points', { text: '1分' }, 'marks'));
shape('同一个批注重复入账', 'duplicate_mark', ({ add }) => add('points', {}, 'marks'));
shape('未经检查的解答进入题库', 'unverified_in_item', ({ find }) => {
  find('length').check = 'unchecked';
});
shape('字迹不清却没有提示', 'illegible_without_warning', ({ find }) => {
  Object.assign(find('length'), { uncertain: true, illegible: true, text: '?' });
});
shape('以题头满分冒充实得分', 'wrong_score', ({ detail }) => {
  detail.score.earned = detail.score.total;
});
shape('只根据局部扣分推算实得分', 'wrong_score', ({ detail }) => {
  detail.score.earned = detail.score.total - 1;
});
shape('缺少题头分值依据', 'score_evidence_missing', ({ row }) => {
  row.header = null;
});
shape('有评分证据却未显示分数', 'score_not_exposed', ({ detail }) => {
  detail.score = null;
});
clean('凭空给出结构化得分', 'unsubstantiated_score', ({ detail }) => {
  detail.score = { earned: 1, total: 1 };
});

// Change only one source at a time. A correct structured result must not mask bad ink,
// and the denominator transcribed from the mark cannot stand in for a printed header.
const fraction = target('score-fraction');
fraction('实得分相符但批注分母错误', 'mark_value_mismatch', ({ find }) => {
  find('points').text = '3/6';
});
fraction('满分相符但批注分子错误', 'mark_value_mismatch', ({ find }) => {
  find('points').text = '2/5';
});
target('score-fullwidth')('全角批注中的满分不符', 'mark_value_mismatch', ({ find }) => {
  find('points').text = '３／６';
});
target('score-subpart')('拿整题满分替换小问满分', 'mark_value_mismatch', ({ find }) => {
  find('part-points').text = '2/5';
});
target('score-subpart')('小问满分相符但实得分错误', 'mark_value_mismatch', ({ find }) => {
  find('part-points').text = '1/3';
});
fraction('用批注分母替代缺失的题头满分', 'score_evidence_missing', ({ row }) => {
  row.header = null;
});
fraction('批注正确但题头满分不符', 'score_evidence_missing', ({ row }) => {
  row.header = 6;
});
fraction('实得分片段丢失后只剩小问扣分', 'score_evidence_missing', ({ cut }) => cut('points'));
target('deduction-only')('用单处扣分给出整题实得分', 'unsubstantiated_score', ({ detail }) => {
  detail.score = { earned: 4, total: 5 };
});
target('inferred-only')('把推算分数当作明确给分', 'unsubstantiated_score', ({ detail }) => {
  detail.score = { earned: 4, total: 5 };
});

// Grading, subpart state and provenance must survive the whole journey.
shape('列表和详情结论相反', 'list_detail_disagreement', ({ detail }) => {
  detail.verdict = 'correct';
});
shape('详情混排草稿和正式作答', 'draft_formal_mixed', ({ detail }) => {
  detail.labelled = false;
});
shape('入库混排草稿和正式作答', 'item_mixed_work', ({ item }) => {
  item.labelled = false;
});
shape('作答一半的小问被判空', 'false_blank', ({ detail }) => {
  detail.partStates['2'] = 'unanswered';
});
shape('空白小问误报作答完成', 'state_mismatch', ({ detail }) => {
  detail.partStates['4'] = 'answered';
});
shape('空白小问捏造作答笔迹', 'invented_work', ({ add }) => add('length', { part: '4', box: cells(0, 4, 4) }));
shape('待核实作图被判空', 'false_blank', ({ detail }) => {
  detail.partStates['3'] = 'unanswered';
});
shape('不再显示小问状态', 'state_not_exposed', ({ detail }) => {
  delete detail.partStates['2'];
});
shape('凭空多出一个小问', 'unexpected_part', ({ detail }) => {
  detail.partStates['5'] = 'answered';
});
shape('错题被漏判', 'missed_wrong', ({ verdict }) => verdict('confirm'));
arithmetic('正确题被误判为错', 'false_wrong', ({ verdict }) => verdict('wrong'));
arithmetic('正确题未确认结论', 'right_unconfirmed', ({ verdict }) => verdict('confirm'));
shape('只判大题却漏报其中一个错问', 'missed_wrong_part', ({ detail }) => {
  detail.wrongParts.pop();
});
shape('错问凭空多出下级编号', 'unexpected_wrong_part', ({ detail }) => {
  detail.wrongParts.push('3.9');
});

// Card identity, detail links and persistence.
shape('一道题写入两份记录', 'multiple_records', ({ x, item }) => {
  x.items.push({ ...structuredClone(item), id: 'extra-record' });
  x.selected.after++;
});
shape('同一卡片重复候选', 'multiple_candidates', ({ x, card, row }) => {
  card.rows.push({ ...structuredClone(row), id: 'extra-row' });
  x.visibleCandidates++;
  x.selected.requested++;
});
shape('题组退回单张照片', 'photo_instead_of_group', ({ card }) => {
  card.kind = 'photo';
});
shape('详情题号错误', 'wrong_title', ({ detail }) => {
  detail.labelOk = false;
});
shape('两题入库去向对调', 'wrong_record_link', ({ x, row }) => {
  const other = x.cards[1].rows[0];
  [row.filed, other.filed] = [other.filed, row.filed];
});
shape('有记录却断开候选关联', 'broken_record_link', ({ row }) => {
  row.filed = null;
});
shape('详情重复引用同一答案', 'repeated_detail_reference', ({ detail }) => {
  detail.work.push('length');
});
shape('错题记录重复引用同一答案', 'repeated_item_reference', ({ item }) => {
  item.work.push('area');
});
shape('保留入库文字却丢失图片', 'no_item_source', ({ item }) => {
  item.textOnly = true;
});
shape('错题来源只剩试卷一侧', 'fragmented_or_missing_pages', ({ item }) => {
  item.pages = ['p1'];
});
shape('相似文字来源无法区分', 'ambiguous_origin', ({ detail }) => {
  detail.ambiguity = [{ kind: 'work', ids: ['area', 'length'] }];
});
shape('详情展示未关联的邻题答案', 'unrelated_detail', ({ detail }) => {
  detail.work.push('sum');
});
shape('入库时混入另一题答案', 'wrong_item_owner', ({ item }) => {
  item.work.push('sum');
});
shape('候选关联存在未解冲突', 'association_conflict', ({ row }) => {
  row.unresolved.push('association');
});
shape('题卡整张消失', 'missing_question', ({ x, row, cut }) => {
  for (const id of [...row.refs]) cut(id);
  x.cards = x.cards.filter((c) => c.n !== row.n);
  x.visibleCandidates--;
  x.groups--;
  x.selected.requested--;
});

// Continued material, absent pages and page classification.
continued('跨页题干只保留前半段', 'incomplete_stem', ({ cut }) => cut('second'));
continued('跨页作答只保留前半段', 'incomplete_work', ({ cut }) => cut('left'));
continued('跨页作答末页找错小问', 'wrong_subpart', ({ find }) => {
  find('left').part = '1.1';
});
continued('答题纸被识别为试卷', 'wrong_page_side', ({ x }) => {
  x.pages.find((p) => p.page === 's2').side = 'paper';
});
continued('尾页提取失败却继续入库', 'extraction_failed', ({ x }) => {
  x.pages.find((p) => p.page === 's2').failed = true;
});
continued('全页齐备却提示缺页', 'spurious_missing_material', ({ detail }) => {
  detail.state = 'missing_material';
});
missing('缺少答题页却把首问判空', 'absent_as_blank', ({ detail }) => {
  detail.partStates['1.1'] = 'unanswered';
});
missing('缺页位置提示错误', 'incorrect_missing_page', ({ detail }) => {
  detail.missingPages = ['p1'];
});
missing('缺页小问仍被标为已完成', 'wrong_missing_state', ({ detail }) => {
  detail.partStates['1.1'] = 'answered';
});
target('missing-paper')('缺少续页题干未提示', 'missing_not_reported', ({ detail }) => {
  detail.state = null;
  detail.missingPages = [];
});

// Expose independent inputs for external mutation tests without sharing mutable fixtures.
export function createProbe(probe) {
  const sample = createCheckCase(probe.id);
  probe.mutate(sample.projection);
  return sample;
}

export function runChecks(evaluate = score) {
  if (new Set(probes.map((p) => p.name)).size !== probes.length) throw Error('Duplicate synthetic check name');
  const positives = checkIds.map((id) => {
    const { gold, projection } = createCheckCase(id);
    const report = evaluate(gold, projection);
    const pass =
      report.pass === true &&
      gold.questions.every((q) => {
        const result = report.questions.find((t) => t.n === q.n);
        if (result?.pass !== true) return false;
        if (q.score?.basis === 'written') return result.score?.verified === true && result.score.correct === true;
        return result.score?.verified !== true;
      });
    return { id, pass };
  });
  const negatives = probes.map((probe) => {
    const { id, n, name, expected } = probe;
    const { gold, projection } = createProbe(probe);
    const report = evaluate(gold, projection);
    const target = report.questions.find((q) => q.n === n);
    const invalidEvidence = ['unsubstantiated_score', 'score_evidence_missing', 'mark_value_mismatch'].includes(
      expected,
    );
    const pass =
      report.pass === false &&
      target?.pass === false &&
      target.flags.includes(expected) &&
      (!invalidEvidence || target.score?.verified !== true);
    return { id, n, name, expected, pass };
  });
  return { positives, negatives, pass: [...positives, ...negatives].every((check) => check.pass) };
}

import { check, hash, uniq, validBox } from './common.mjs';

function stringList(value, tag) {
  if (value === undefined) return [];
  check(
    Array.isArray(value) && value.length <= 128 && value.every((v) => typeof v === 'string' && v.length <= 1000),
    tag,
  );
  return [...value];
}

// Keep the model-side observation separate from the ground truth. The app adapter
// receives only this normalized list, with fresh anonymous asset and fragment IDs.
export function observations(doc) {
  check(
    doc?.schema === 1 && typeof doc.subject === 'string' && doc.subject.trim() && doc.subject.length <= 32,
    'invalid_schema_or_subject',
  );
  check(Array.isArray(doc.pages) && doc.pages.length >= 2 && doc.pages.length <= 15, 'expected_2_to_15_pages');
  check(uniq(doc.pages.map((p) => p.id)).length === doc.pages.length, 'duplicate_page_id');
  check(
    doc.pages.some((p) => p.side === 'paper') && doc.pages.some((p) => p.side === 'answer_sheet'),
    'expected_paper_and_sheet',
  );
  return doc.pages.map((p, index) => {
    const tag = 'pages[' + index + ']';
    check(
      typeof p.id === 'string' &&
        /^[ps][1-9]\d?$/.test(p.id) &&
        p.side === (p.id.startsWith('p') ? 'paper' : 'answer_sheet'),
      tag + '.id_or_side',
    );
    const page = p.printedPage ?? null;
    check(page === null || (Number.isSafeInteger(page) && page > 0), tag + '.printedPage');
    check(p.failed === undefined || typeof p.failed === 'boolean', tag + '.failed');
    check(
      Array.isArray(p.fragments) && p.fragments.length <= 128 && (!p.failed || !p.fragments.length),
      tag + '.fragments',
    );
    const assetId = 'asset_' + p.id;
    const sourceHash =
      typeof p.image?.sha256 === 'string' && /^[a-f0-9]{64}$/.test(p.image.sha256)
        ? p.image.sha256
        : hash('unavailable:' + p.id);
    const fragments = p.fragments.map((f, j) => {
      const key = tag + '.fragments[' + j + ']';
      check(
        ['student_work', 'teacher_mark', 'question', 'diagram', 'correction', 'reference_answer', 'unknown'].includes(
          f.role,
        ),
        key + '.role',
      );
      check(typeof f.text === 'string' && f.text.length <= 16000, key + '.text');
      check(validBox(f.box), key + '.box');
      const [l, t, r, b] = f.box;
      check(
        f.number == null ||
          Number.isSafeInteger(f.number) ||
          (typeof f.number === 'string' && f.number.trim() && f.number.length <= 64 && !/[\r\n]/.test(f.number)),
        key + '.number',
      );
      check(
        f.part == null || (typeof f.part === 'string' && f.part.length <= 64 && !/[\r\n]/.test(f.part)),
        key + '.part',
      );
      check(['passed', 'low', 'failed', 'unchecked'].includes(f.check), key + '.check');
      check(f.requiresDiagram === undefined || typeof f.requiresDiagram === 'boolean', key + '.requiresDiagram');
      check(f.uncertain === undefined, key + '.use_uncertainties');
      // The application treats role_mismatch and missing_diagram differently.
      // A boolean here would change which stem and page the item displays.
      const uncertainties = stringList(f.uncertainties, key + '.uncertainties');
      return {
        assetId,
        fragmentId: 'mfr_' + p.id + '_' + j,
        sourceHash,
        revision: 1,
        order: j,
        page,
        role: f.role,
        number: f.number == null ? null : String(f.number),
        subpart: f.part || null,
        check: f.check,
        uncertainties,
        requiresDiagram: !!f.requiresDiagram,
        text: f.text,
        box: { x: l / 1000, y: t / 1000, width: (r - l) / 1000, height: (b - t) / 1000 },
      };
    });
    return {
      page: p.id,
      pageKind: p.side,
      assetId,
      revision: 1,
      sourceHash,
      extraction: p.failed
        ? null
        : {
            assetId,
            revision: 1,
            document: { title: null, subject: doc.subject, date: null, printedCode: null, page },
            fragments,
            warnings: stringList(p.warnings, tag + '.warnings'),
            runs: [],
          },
    };
  });
}

import { check, cleanN, cleanPart, uniq } from './common.mjs';

const fromSheet = (p) => p.pageKind === 'answer_sheet';
const isWork = (f) => f.role === 'student_work';

// Determine which interventions are possible from the observed fragments alone.
// Never consult the expected answer or repair an observed number from the gold.
export function variants(pages) {
  const sheet = pages.filter(fromSheet);
  const fs = sheet.flatMap((p) => p.extraction?.fragments ?? []);
  const work = fs.filter((f) => isWork(f) && cleanN(f.number) !== null);
  const numbers = uniq(work.map((f) => cleanN(f.number)));
  const parts = (n) =>
    uniq(
      work
        .filter((f) => cleanN(f.number) === n)
        .map((f) => cleanPart(f.subpart))
        .filter((p) => p && p !== '?'),
    );
  const target = numbers.find((n) => parts(n).length > 1) ?? numbers[0];
  const other = numbers.find((n) => n !== target);
  const scopes = parts(target);
  const chosen = (f) => isWork(f) && cleanN(f.number) === target;
  const definitions = new Map();
  function add(name, change) {
    definitions.set(name, () => {
      const x = {
        caseId: 'local',
        name,
        pages: structuredClone(pages),
        removed: [],
        dup: null,
        changed: 0,
        illegible: new Set(),
      };
      for (const p of x.pages) p.tag = p.pageKind;
      change(x, x.pages.filter(fromSheet).at(-1));
      x.pages.forEach((p, i) => {
        p.pageIndex = i + 1;
      });
      return x;
    });
  }
  add('tagged_all', () => {});
  add('untagged_all', (x) => {
    for (const p of x.pages) p.tag = null;
  });
  add('missing_first_paper_tag', (x) => {
    x.pages.find((p) => !fromSheet(p)).tag = null;
  });
  add('missing_last_sheet_tag', (_, last) => {
    last.tag = null;
  });
  const reverse = fromSheet(pages[0]);
  add(reverse ? 'paper_first_order' : 'sheet_first_order', (x) => {
    x.pages.sort((a, b) => (Number(fromSheet(b)) - Number(fromSheet(a))) * (reverse ? -1 : 1));
  });
  function shuffle(x, seed) {
    for (let i = x.pages.length - 1; i > 0; i--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const j = Math.floor((seed / 2 ** 32) * (i + 1));
      [x.pages[i], x.pages[j]] = [x.pages[j], x.pages[i]];
    }
    if (x.pages.every((p, i) => p.page === pages[i].page)) x.pages.reverse();
  }
  add('shuffle_17', (x) => shuffle(x, 17));
  add('shuffle_73_untagged', (x) => {
    shuffle(x, 73);
    for (const p of x.pages) p.tag = null;
  });
  const drop = (x, p) => {
    x.pages = x.pages.filter((t) => t !== p);
    x.removed = [p.page];
  };
  add('drop_last_sheet', drop);
  add('drop_first_paper', (x) =>
    drop(
      x,
      x.pages.find((p) => !fromSheet(p)),
    ),
  );
  if (pages.length < 15)
    add('duplicate_sheet', (x, last) => {
      const p = structuredClone(last);
      x.dup = p.page;
      p.assetId += '_copy';
      if (p.extraction) {
        p.extraction.assetId = p.assetId;
        for (const f of p.extraction.fragments) {
          f.assetId = p.assetId;
          f.fragmentId += '_copy';
        }
      }
      x.pages.push(p);
    });
  if (sheet.at(-1).extraction)
    add('failed_sheet', (_, p) => {
      p.extraction = null;
    });
  function perturb(name, matches, edit) {
    add(name, (x) => {
      for (const p of x.pages.filter(fromSheet)) {
        if (!p.extraction) continue;
        p.extraction.fragments = p.extraction.fragments.filter((f) => {
          if (!matches(f)) return true;
          x.changed++;
          return edit(f, x) !== false;
        });
      }
      check(x.changed > 0, 'empty_intervention_' + name);
    });
  }
  if (numbers.length) {
    perturb('mask_work', chosen, (f) => {
      f.number = null;
    });
    perturb('remove_work', chosen, () => false);
    perturb('ambiguous_work', chosen, (f, x) => {
      x.illegible.add(f.fragmentId);
      f.number = null;
      f.subpart = null;
      f.text = '?';
      f.check = 'low';
      f.uncertainties = ['ambiguous_content'];
    });
  }
  if (other !== undefined) {
    perturb('wrong_work', chosen, (f) => {
      f.number = String(other);
    });
    perturb(
      'swap_work',
      (f) => chosen(f) || (isWork(f) && cleanN(f.number) === other),
      (f) => {
        f.number = String(chosen(f) ? other : target);
      },
    );
  }
  if (scopes.length > 1) {
    perturb(
      'missing_part',
      (f) => chosen(f) && cleanPart(f.subpart) === scopes[1],
      () => false,
    );
    perturb(
      'swap_parts',
      (f) => chosen(f) && scopes.slice(0, 2).includes(cleanPart(f.subpart)),
      (f) => {
        f.subpart = scopes[cleanPart(f.subpart) === scopes[0] ? 1 : 0];
      },
    );
  }
  if (fs.some((f) => f.role === 'teacher_mark'))
    perturb(
      'no_marks',
      (f) => f.role === 'teacher_mark',
      () => false,
    );
  return definitions;
}

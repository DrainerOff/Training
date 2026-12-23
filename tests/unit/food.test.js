// The food diary (lib/food.js): entry values with modifiers, a size and «съел %», presets, a day of
// the diary → the nutrition record and its conflicts, auto-final by the accounting day, search,
// «Частое» and «Ещё из места», the catalog CSV and its import plan, the ChatGPT inbox rules.
// Synthetic dishes and places only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  KINDS, UNITS, CSV_COLUMNS, NO_PLACE, INBOX_ACTION,
  normText, parseNum, tagsOf, validateOptions, normalizeItem, parseCsv, parseCatalogCsv, catalogToCsv, itemDiff, planCatalogImport, withKeptPresets,
  defaultChoice, presetOf, choiceOf, checkChoice, needsConfig, entryValues, oneTapQty, quickAmounts, fmtQty, optsSummary,
  makeEntry, editEntry, optionsChanged, recalcEntry, scaleEntry, daySum, diarySig, diaryRecord, takeDiary, daysToClose, liveItems, rowsOf, places, searchItems,
  frequent, morePlace, lastQty, manualId, normalizeFoodInbox, applyFoodInbox, inboxId, parseFoodBlock, planFoodPaste,
  resolveParts, partsValues, setsFromLog, savedSets, pickSets, searchSets, setTitle, makeSet, afterGym, gymBoost, topUp,
} from '../../app/js/lib/food.js';
import { accountingDate, fnv1a, targets } from '../../app/js/lib/nutrition.js';

const TODAY = '2026-12-16';
const H = 3600000;
const DAY = 24 * H;
const at = (d, h, m = 0) => new Date(2026, 11, d, h, m).getTime();

function item(x) {
  const n = normalizeItem({ kind: 'dish', ...x });
  assert.ok(n.ok, JSON.stringify(n.errors));
  return { ...n.item, updatedAt: 1, deleted: false };
}

// The contract's check: a sub for 15 cm, «30 см» doubles everything.
const SUB_OPTIONS = {
  groups: [
    { id: 'size', name: 'Размер', type: 'one', scale: true, options: [{ id: 's15', name: '15 см', factor: 1, default: true }, { id: 's30', name: '30 см', factor: 2 }] },
    { id: 'bread', name: 'Хлеб', type: 'one', options: [{ id: 'white', name: 'Белый', default: true }, { id: 'parm', name: 'Пармезан', kcal: 20, protein: 1, fat: 1, carbs: 1 }] },
    {
      id: 'sauce', name: 'Соусы', type: 'many', max: 3, options: [
        { id: 'ranch', name: 'Чесночный ранч', kcal: 58, protein: 1, fat: 5.9, carbs: 0.7, eaten: true },
        { id: 'mustard', name: 'Горчичный', kcal: 29, protein: 0.3, fat: 1.9, carbs: 2.7, eaten: true },
        { id: 'chili', name: 'Чили', kcal: 30, protein: 0, fat: 0, carbs: 7, eaten: true },
        { id: 'bbq', name: 'Барбекю', kcal: 40, protein: 0, fat: 0, carbs: 10, eaten: true },
      ],
    },
    { id: 'extra', name: 'Добавки', type: 'many', options: [{ id: 'onion', name: 'Жареный лук', kcal: 41, protein: 0.4, fat: 3.0, carbs: 2.9 }] },
  ],
  presets: [{ id: 'my', name: 'Мой', choice: { size: 's30', sauce: ['ranch', 'mustard'], extra: ['onion'] } }],
};
const SUB = item({ id: 'kt_sub', name: 'Саб с индейкой', place: 'Кафе Тест', kcal: 382, protein: 21.1, fat: 10.4, carbs: 49.2, options: SUB_OPTIONS, source: 'chain', confidence: 'high' });
const MY = { size: 's30', bread: 'white', sauce: ['ranch', 'mustard'], extra: ['onion'] };

test('entry values: the contract check — 30 cm, two sauces and onion = 1020 kcal; the ranch half eaten = 962', () => {
  assert.deepEqual(choiceOf(SUB, 'my'), MY);
  assert.deepEqual(entryValues(SUB, { opts: { choice: MY } }), { kcal: 1020, protein: 45.6, fat: 42.4, carbs: 111.0 });
  assert.equal(entryValues(SUB, { opts: { choice: MY, eaten: { ranch: 50 } } }).kcal, 962);
  assert.deepEqual(entryValues(SUB), { kcal: 382, protein: 21.1, fat: 10.4, carbs: 49.2 }, 'no opts → the defaults (15 cm, white bread)');
  assert.equal(entryValues(SUB, { qty: 0.5, opts: { choice: MY } }).kcal, 510);
  assert.equal(entryValues(SUB, { qty: 2, opts: { choice: MY } }).kcal, 2040);
  assert.equal(entryValues(SUB, { opts: { choice: MY, pct: 50 } }).kcal, 510, '«съел 50%» of the whole thing');
  assert.equal(entryValues(SUB, { opts: { choice: { size: null, sauce: [] } } }).kcal, 382, 'no size chosen → ×1');
  // Onion has no «eaten»: a half in the eaten map changes nothing.
  assert.equal(entryValues(SUB, { opts: { choice: { extra: ['onion'] }, eaten: { onion: 50 } } }).kcal, 423);
});

test('entry values: per 100 ml / 100 g, unknown macros stay unknown unless an option knows them', () => {
  const drink = item({ id: 'kt_mors', name: 'Морс тестовый', unit: 'ml', per: '100', kcal: 45, protein: 0, fat: 0, carbs: 11.2, defaultQty: 330 });
  assert.deepEqual(entryValues(drink, { qty: 500 }), { kcal: 225, protein: 0, fat: 0, carbs: 56 });
  const powder = item({ id: 'kt_powder', name: 'Протеин тест', unit: 'g', per: '100', kcal: 380, protein: 75, fat: 6, carbs: 8 });
  assert.deepEqual(entryValues(powder, { qty: 50 }), { kcal: 190, protein: 37.5, fat: 3, carbs: 4 });
  const pie = item({
    id: 'kt_pie', name: 'Пирог тест', kcal: 300, options: { groups: [{ id: 'top', name: 'Сверху', type: 'many', options: [{ id: 'cream', name: 'Сливки', kcal: 50, fat: 5 }] }] },
  });
  assert.deepEqual(entryValues(pie), { kcal: 300, protein: null, fat: null, carbs: null });
  assert.deepEqual(entryValues(pie, { opts: { choice: { top: ['cream'] } } }), { kcal: 350, protein: null, fat: 5, carbs: null });
  assert.equal(oneTapQty(drink), 330);
  assert.equal(oneTapQty({ ...drink, defaultQty: null, portion: 250 }), 250);
  assert.equal(oneTapQty({ ...drink, defaultQty: null, portion: null }), 100);
  assert.equal(oneTapQty(SUB), 1);
});

test('entry values: an option may be a negative delta («без сыра»), the sum never goes below zero', () => {
  const salad = item({
    id: 'kt_salad', name: 'Салат с сыром тест', kcal: 400, protein: 20, fat: 30, carbs: 10, options: {
      groups: [{ id: 'mod', name: 'Изменить', type: 'many', options: [
        { id: 'nocheese', name: 'Без сыра', kcal: -60, protein: -4, fat: -5, carbs: 0 },
        { id: 'absurd', name: 'Ошибка', kcal: -500, protein: -50, fat: -50, carbs: -50 },
      ] }],
    },
  });
  assert.deepEqual(entryValues(salad, { opts: { choice: { mod: ['nocheese'] } } }), { kcal: 340, protein: 16, fat: 25, carbs: 10 });
  assert.deepEqual(entryValues(salad, { opts: { choice: { mod: ['absurd'] } } }), { kcal: 0, protein: 0, fat: 0, carbs: 0 });
  assert.deepEqual(validateOptions({ groups: [{ id: 'b', name: 'Хлеб', options: [{ id: 'x', name: 'Тёмный', kcal: -6000 }] }] }).errors, ['Опции: «Хлеб» → «Тёмный»: калории: нужно число от −5000 до 5000']);
});

test('presets, defaults and the rules of a choice: min/max, a preset naming only some groups', () => {
  assert.deepEqual(defaultChoice(SUB), { size: 's15', bread: 'white', sauce: [], extra: [] });
  assert.equal(presetOf(SUB, 'my').name, 'Мой');
  assert.equal(presetOf(SUB, 'nope'), null);
  // The preset does not name the bread → its default.
  assert.equal(choiceOf(SUB, 'my').bread, 'white');
  assert.deepEqual(choiceOf(SUB, 'nope'), defaultChoice(SUB));
  assert.deepEqual(checkChoice(SUB, MY), []);
  assert.deepEqual(checkChoice(SUB, { sauce: ['ranch', 'mustard', 'chili', 'bbq'] }), ['Соусы: не больше 3']);
  assert.deepEqual(checkChoice(SUB, { bread: 'rye' }), ['Хлеб: нет варианта «rye»']);
  const bare = item({
    id: 'kt_sub2', name: 'Саб без умолчаний', kcal: 300, options: {
      groups: [{ id: 'bread', name: 'Хлеб', type: 'one', min: 1, options: [{ id: 'a', name: 'Белый' }, { id: 'b', name: 'Чёрный' }] }],
    },
  });
  assert.equal(needsConfig(bare), true);
  assert.deepEqual(checkChoice(bare, {}), ['Хлеб: выберите 1']);
  assert.deepEqual(checkChoice(bare, { bread: 'b' }), []);
  assert.equal(needsConfig(SUB), false);
  assert.equal(needsConfig(item({ id: 'kt_plain', name: 'Просто суп', kcal: 200 })), false);
  const many = { options: { groups: [{ id: 's', name: 'Соусы', type: 'many', min: 2, max: null, options: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] }] } };
  assert.deepEqual(checkChoice(many, { s: ['a'] }), ['Соусы: выберите хотя бы 2']);
});

test('an entry is a snapshot: name with the preset, local time, opts kept; recalculation by the catalog shows before/after', () => {
  const e = makeEntry(SUB, { presetId: 'my', opts: { eaten: { ranch: 50 } }, date: TODAY, at: at(16, 13, 5), id: 'fl_t1' });
  assert.deepEqual(
    [e.id, e.date, e.time, e.itemId, e.name, e.place, e.unit, e.qty, e.kcal, e.protein],
    ['fl_t1', TODAY, '13:05', 'kt_sub', 'Саб с индейкой · Мой', 'Кафе Тест', 'portion', 1, 962, 44.6],
  );
  assert.deepEqual(e.opts, { eaten: { ranch: 50 }, choice: MY, preset: 'my' });
  assert.equal(optsSummary(SUB, e.opts), 'Чесночный ранч 50%', 'the preset choice itself is in the name');
  const plain = makeEntry(SUB, { date: TODAY, at: at(16, 9, 0), id: 'fl_t2' });
  assert.deepEqual([plain.opts, plain.kcal, plain.time], [null, 382, '09:00']);
  const half = makeEntry(SUB, { qty: 1, opts: { choice: { size: 's30', bread: 'parm' }, pct: 50, eaten: { ranch: 100 } }, date: TODAY, at: at(16, 10), id: 'fl_t3' });
  assert.deepEqual(half.opts, { choice: { size: 's30', bread: 'parm' }, pct: 50 });
  assert.equal(optsSummary(SUB, half.opts), '30 см, Пармезан, съел 50%');
  assert.equal(optsSummary(null, half.opts), 'съел 50%');
  assert.equal(optsSummary(SUB, null), '');
  // The catalog changes: the entry keeps its numbers until recalculated.
  const newer = { ...SUB, kcal: 400 };
  assert.deepEqual(recalcEntry(e, newer), {
    before: { kcal: 962, protein: 44.6, fat: 36.5, carbs: 110.3 },
    after: { kcal: 998, protein: 44.6, fat: 36.5, carbs: 110.3 },
    changed: true,
  });
  assert.equal(recalcEntry(e, SUB).changed, false);
  assert.equal(recalcEntry(e, null), null);
  assert.equal(recalcEntry(e, { ...SUB, deleted: true }), null);
});

test('an entry whose catalog item is gone: the snapshot scaled by amount × «съел %», name and choice kept', () => {
  const e = makeEntry(SUB, { presetId: 'my', opts: { eaten: { ranch: 50 } }, date: TODAY, at: at(16, 13, 5), id: 'fl_t1' });
  const twice = scaleEntry(e, { qty: 2 });
  assert.deepEqual([twice.qty, twice.kcal, twice.protein, twice.fat, twice.carbs], [2, 1924, 89.2, 73, 220.6]);
  assert.deepEqual([twice.name, twice.opts], [e.name, e.opts]);
  const half = scaleEntry(e, { pct: 50 });
  assert.deepEqual([half.qty, half.kcal, half.protein, half.opts.pct, half.opts.choice], [1, 481, 22.3, 50, MY]);
  // Back to 100 %: «pct» drops out of the opts, the values are the first ones again (to rounding).
  const back = scaleEntry(half, { qty: 1, pct: 100 });
  assert.deepEqual([back.kcal, back.opts], [962, e.opts]);
  assert.equal(scaleEntry(half, { qty: 3 }).kcal, 1443, 'pct left out = as it was');
  const unknown = scaleEntry({ ...e, protein: null, fat: undefined }, { qty: 0.5 });
  assert.deepEqual([unknown.kcal, unknown.protein, unknown.fat], [481, null, null]);
  assert.equal(scaleEntry({ ...e, opts: null }, { qty: 1, pct: 100 }).opts, null);
});

// Fix: an edit of an eaten entry re-priced it by the current catalog (and took the catalog's name)
// even when only the amount or «съел %» changed.
test('an eaten entry edited (editEntry): amount and «съел %» scale the snapshot, other options use the current catalog; name, place, date and time stay', () => {
  const e = makeEntry(SUB, { presetId: 'my', opts: { eaten: { ranch: 50 } }, date: TODAY, at: at(16, 13, 5), id: 'fl_t1' });
  assert.equal(e.kcal, 962);
  const newer = { ...SUB, name: 'Саб NEW', place: 'Другое кафе', kcal: 400 };
  // What the amount sheet sends: the same options, twice the amount.
  const sheet = { choice: e.opts.choice, eaten: { ranch: 50 }, pct: 100, preset: 'my' };
  assert.equal(optionsChanged(newer, e, sheet), false);
  const two = editEntry(e, newer, { qty: 2, opts: sheet });
  assert.deepEqual(
    [two.id, two.date, two.time, two.at, two.itemId, two.name, two.place, two.unit, two.qty, two.kcal, two.protein, two.fat, two.carbs],
    ['fl_t1', TODAY, '13:05', at(16, 13, 5), 'kt_sub', 'Саб с индейкой · Мой', 'Кафе Тест', 'portion', 2, 1924, 89.2, 73, 220.6],
  );
  assert.deepEqual(two.opts, e.opts);
  // Nothing given = as it was; «съел 50%» halves the snapshot.
  assert.deepEqual([editEntry(e, newer).kcal, editEntry(e, newer).opts], [962, e.opts]);
  assert.deepEqual([editEntry(e, newer, { opts: { ...sheet, pct: 50 } }).kcal, editEntry(e, newer, { opts: { ...sheet, pct: 50 } }).opts.pct], [481, 50]);
  // The ranch eaten whole now: another option → the current element (base 400), the entry's name.
  const whole = { ...sheet, eaten: {} };
  assert.equal(optionsChanged(newer, e, whole), true);
  const re = editEntry(e, newer, { opts: whole });
  assert.deepEqual([re.name, re.place, re.qty, re.kcal, re.opts], ['Саб с индейкой · Мой', 'Кафе Тест', 1, 1056, { choice: MY, preset: 'my' }]);
  assert.equal(optionsChanged(newer, e, { ...sheet, choice: { ...MY, bread: 'parm' } }), true);
  // Not a change: sauces in another order, «съел %» of an option not chosen, the preset's choice left to the preset.
  assert.equal(optionsChanged(newer, e, { ...sheet, choice: { ...MY, sauce: ['mustard', 'ranch'] }, eaten: { ranch: 50, chili: 25 } }), false);
  assert.equal(optionsChanged(newer, e, { preset: 'my', eaten: { ranch: 50 } }), false);
  // A dish without options: the opts of the sheet say nothing.
  const soup = item({ id: 'kt_soup', name: 'Суп тестовый', place: 'Кафе Тест', kcal: 200, protein: 10 });
  const s = makeEntry(soup, { date: TODAY, at: at(16, 12), id: 'fl_s' });
  const half = editEntry(s, { ...soup, name: 'Суп NEW', kcal: 300 }, { qty: 0.5, opts: { choice: {}, eaten: {}, pct: 100 } });
  assert.deepEqual([half.name, half.kcal, half.protein, half.opts], ['Суп тестовый', 100, 5, null]);
  // Without the element (gone from the catalog): only the amount and «съел %»; the choice stays.
  const gone = editEntry(e, null, { qty: 2, opts: { ...sheet, choice: { bread: 'parm' }, pct: 50 } });
  assert.deepEqual([gone.kcal, gone.opts.choice, gone.opts.pct, gone.name], [962, MY, 50, e.name]);
  assert.equal(editEntry(e, { ...SUB, deleted: true }, { qty: 2 }).kcal, 1924);
});

test('amounts in words and quick amounts', () => {
  const portion = { unit: 'portion', per: 'portion' };
  assert.deepEqual([0.5, 1, 1.5, 2, 0.7, 5].map((q) => fmtQty(portion, q)), ['½ порции', '1 порция', '1½ порции', '2 порции', '0,7 порции', '5 порций']);
  assert.equal(fmtQty({ unit: 'ml', per: '100' }, 500), '500 мл');
  assert.equal(fmtQty({ unit: 'g', per: '100' }, 50), '50 г');
  assert.equal(fmtQty({ unit: 'pcs', per: 'portion', portion: 6 }, 1), '6 шт');
  assert.equal(fmtQty({ unit: 'ml' }, 330), '330 мл', 'an entry has no per: 330 of ml is an amount');
  assert.deepEqual(quickAmounts({ unit: 'ml', per: '100' }, 250).map((a) => a.label), ['330 мл', '500 мл', '1000 мл', '1500 мл', '250 мл']);
  assert.equal(quickAmounts({ unit: 'ml', per: '100' }, 250)[4].last, true);
  assert.equal(quickAmounts({ unit: 'ml', per: '100' }, 500).length, 4, 'the last amount already in the list');
  assert.deepEqual(quickAmounts({ unit: 'g', per: '100' }).map((a) => a.qty), [25, 50, 75, 100]);
  assert.deepEqual(quickAmounts(SUB, 3).map((a) => a.label), ['½', '1', '1½', '2', '3']);
});

const fe = (id, date, kcal, p, f, c, extra = {}) => ({ id, date, at: 1, itemId: 'x', name: 'x', place: '', unit: 'portion', qty: 1, opts: null, kcal, protein: p, fat: f, carbs: c, deleted: false, ...extra });

test('the diary day: a sum of live entries; a field unknown everywhere stays unknown', () => {
  const s = daySum([fe('a', TODAY, 500, 20.15, null, 50), fe('b', TODAY, 301, 10.1, null, 0.2), fe('c', TODAY, 999, 99, 99, 99, { deleted: true })]);
  assert.deepEqual(s, { kcal: 801, protein: 30.3, fat: null, carbs: 50.2, count: 2 });
  assert.equal(diarySig(s), '801|30.3||50.2');
  assert.deepEqual(daySum([]), { kcal: null, protein: null, fat: null, carbs: null, count: 0 });
});

test('the diary day → its nutrition record: create, update keeping the status, same, conflict, delete, none', () => {
  const entries = [fe('a', TODAY, 500, 20, 10, 50), fe('b', TODAY, 300, 10, 5, 40), fe('z', '2026-12-15', 9999, 1, 1, 1)];
  let r = diaryRecord(null, entries, { date: TODAY, today: TODAY, at: 1000 });
  assert.equal(r.action, 'create');
  assert.deepEqual(r.rec, {
    id: `n:${TODAY}`, date: TODAY, kcal: 800, protein: 30, fat: 15, carbs: 90, ranges: null, approx: false,
    status: 'draft', source: 'diary', comment: '', extRev: null, prev: null, updatedAt: 1000, deleted: false,
  });
  const draft = r.rec;
  // A past day is final at once.
  assert.equal(diaryRecord(null, [fe('p', '2026-12-10', 100, 1, 1, 1)], { date: '2026-12-10', today: TODAY, at: 1000 }).rec.status, 'final');
  // A deleted record of that day: its extRev stays, the time moves forward.
  r = diaryRecord({ ...draft, source: 'chatgpt', extRev: 'r123', deleted: true, updatedAt: 5000 }, entries, { date: TODAY, today: TODAY, at: 1000 });
  assert.deepEqual([r.action, r.rec.extRev, r.rec.updatedAt, r.rec.source], ['create', 'r123', 5001, 'diary']);
  // Same sum → nothing to write; a new entry → update, the status (here closed by hand) is kept.
  assert.equal(diaryRecord(draft, entries, { date: TODAY, today: TODAY, at: 2000 }).action, 'same');
  const closed = { ...draft, status: 'final' };
  r = diaryRecord(closed, [...entries, fe('c', TODAY, 200, 5, 5, 20)], { date: TODAY, today: TODAY, at: 2000 });
  assert.deepEqual([r.action, r.rec.kcal, r.rec.protein, r.rec.status, r.rec.updatedAt], ['update', 1000, 35, 'final', 2000]);
  // All entries removed → the diary record goes; nothing at all → none.
  const gone = entries.map((e) => ({ ...e, deleted: true }));
  r = diaryRecord(draft, gone, { date: TODAY, today: TODAY, at: 3000 });
  assert.deepEqual([r.action, r.rec.deleted, r.rec.updatedAt], ['delete', true, 3000]);
  assert.equal(diaryRecord(null, gone, { date: TODAY, today: TODAY, at: 3000 }).action, 'none');
  assert.equal(diaryRecord({ ...draft, deleted: true }, [], { date: TODAY, today: TODAY, at: 3000 }).action, 'none');
  // Another source is never overwritten: same values → same, different → conflict, no entries → none.
  const manual = { ...draft, source: 'manual', kcal: 2500, protein: 150, fat: 80, carbs: 300 };
  r = diaryRecord(manual, entries, { date: TODAY, today: TODAY, at: 4000 });
  assert.deepEqual([r.action, r.rec, r.sum.kcal], ['conflict', null, 800]);
  assert.equal(diaryRecord({ ...manual, kcal: 800, protein: 30, fat: 15, carbs: 90 }, entries, { date: TODAY, today: TODAY, at: 4000 }).action, 'same');
  assert.equal(diaryRecord({ ...manual, source: 'chatgpt' }, entries, { date: TODAY, today: TODAY, at: 4000 }).action, 'conflict');
  assert.equal(diaryRecord(manual, [], { date: TODAY, today: TODAY, at: 4000 }).action, 'none');
});

test('«Взять из дневника»: hand values go to prev, ChatGPT values do not; today it is a draft', () => {
  const entries = [fe('a', TODAY, 800, 30, 15, 90)];
  const manual = { id: `n:${TODAY}`, date: TODAY, kcal: 2500, protein: 150, fat: 80, carbs: 300, ranges: null, approx: true, status: 'final', source: 'manual', comment: 'на глаз', extRev: null, prev: null, updatedAt: 7000, deleted: false };
  const r = takeDiary(manual, entries, { date: TODAY, today: TODAY, at: 5000 });
  assert.deepEqual([r.source, r.kcal, r.status, r.updatedAt, r.comment, r.approx], ['diary', 800, 'draft', 7001, '', false]);
  assert.deepEqual(r.prev, { kcal: 2500, protein: 150, fat: 80, carbs: 300, ranges: null, approx: true, status: 'final', comment: 'на глаз', source: 'manual', updatedAt: 7000 });
  const old = { kcal: 2000, source: 'manual' };
  const gpt = { ...manual, source: 'chatgpt', extRev: 'r9', status: 'draft', prev: old };
  const g = takeDiary(gpt, entries, { date: TODAY, today: TODAY, at: 9000 });
  assert.deepEqual([g.prev, g.extRev, g.status, g.updatedAt], [old, 'r9', 'draft', 9000]);
  assert.equal(takeDiary({ ...gpt, prev: null }, entries, { date: TODAY, today: TODAY, at: 9000 }).prev, null);
});

// Fix: «Взять из дневника» kept the status of the record it replaced, so ChatGPT's interim draft of a
// past day stayed a diary draft for good (the auto-final had already passed that date).
test('«Взять из дневника»: a past day (a finished accounting day with entries) is final, today is a draft', () => {
  const D = '2026-12-15';
  const gpt = { id: `n:${D}`, date: D, kcal: 1500, protein: 80, fat: null, carbs: null, ranges: null, approx: false, status: 'draft', source: 'chatgpt', comment: '', extRev: 'r1', prev: null, updatedAt: 100, deleted: false };
  const past = takeDiary(gpt, [fe('a', D, 812, 56.1, 48, 20.4)], { date: D, today: TODAY, at: 5000 });
  assert.deepEqual([past.source, past.status, past.kcal, past.extRev], ['diary', 'final', 812, 'r1']);
  const finalToday = { ...gpt, id: `n:${TODAY}`, date: TODAY, source: 'manual', status: 'final' };
  assert.equal(takeDiary(finalToday, [fe('b', TODAY, 512, 25.1, 30, 18.4)], { date: TODAY, today: TODAY, at: 5000 }).status, 'draft');
  assert.equal(takeDiary(null, [fe('c', D, 100, 1, 1, 1)], { date: D, today: TODAY, at: 5000 }).status, 'final');
});

// Fix: deleting the day's last diary entry after «Взять из дневника» deleted the record and the hand
// values kept in its `prev` with it.
test('the last diary entry gone after «Взять из дневника»: the hand values come back (restore), a later entry meets them as a conflict', () => {
  const entries = [fe('a', TODAY, 800, 30, 15, 90)];
  const manual = { id: `n:${TODAY}`, date: TODAY, kcal: 2500, protein: 150, fat: 80, carbs: 300, ranges: { protein: [140, 160] }, approx: true, status: 'final', source: 'manual', comment: 'на глаз', extRev: 'r7', prev: null, updatedAt: 7000, deleted: false };
  const took = takeDiary(manual, entries, { date: TODAY, today: TODAY, at: 8000 });
  assert.equal(took.prev.kcal, 2500);
  const gone = entries.map((e) => ({ ...e, deleted: true }));
  const r = diaryRecord(took, gone, { date: TODAY, today: TODAY, at: 9000 });
  assert.equal(r.action, 'restore');
  assert.deepEqual(r.rec, {
    id: `n:${TODAY}`, date: TODAY, kcal: 2500, protein: 150, fat: 80, carbs: 300, ranges: { protein: [140, 160] }, approx: true,
    status: 'final', source: 'manual', comment: 'на глаз', extRev: 'r7', prev: null, updatedAt: 9000, deleted: false,
  });
  // The entry back («Вернуть»): the hand-entered day is not replaced, both sums are shown.
  const again = diaryRecord(r.rec, entries, { date: TODAY, today: TODAY, at: 9500 });
  assert.deepEqual([again.action, again.rec, again.sum.kcal], ['conflict', null, 800]);
  // Over ChatGPT's day (its prev = the hand values it replaced): the hand values come back too.
  const gpt = { ...manual, source: 'chatgpt', kcal: 2200, prev: { kcal: 2000, protein: 120, fat: 70, carbs: 250, ranges: null, approx: false, status: 'draft', comment: '', source: 'manual', updatedAt: 6000 } };
  const r2 = diaryRecord(takeDiary(gpt, entries, { date: TODAY, today: TODAY, at: 8000 }), gone, { date: TODAY, today: TODAY, at: 9000 });
  assert.deepEqual([r2.action, r2.rec.source, r2.rec.kcal, r2.rec.status, r2.rec.ranges, r2.rec.prev], ['restore', 'manual', 2000, 'draft', null, null]);
  // A diary day without hand values behind it is deleted as before.
  assert.equal(diaryRecord(takeDiary({ ...gpt, prev: null }, entries, { date: TODAY, today: TODAY, at: 8000 }), gone, { date: TODAY, today: TODAY, at: 9000 }).action, 'delete');
});

test('auto-final: past diary drafts after the last handled day; the accounting day decides what is past', () => {
  const rec = (date, extra = {}) => ({ id: `n:${date}`, date, source: 'diary', status: 'draft', deleted: false, ...extra });
  const records = [rec('2026-12-16'), rec('2026-12-15'), rec('2026-12-14'), rec('2026-12-13', { status: 'final' }), rec('2026-12-12', { source: 'manual' }), rec('2026-12-11', { deleted: true })];
  assert.deepEqual(daysToClose(records, { today: '2026-12-17' }).map((r) => r.date), ['2026-12-14', '2026-12-15', '2026-12-16']);
  assert.deepEqual(daysToClose(records, { today: '2026-12-17', through: '2026-12-15' }).map((r) => r.date), ['2026-12-16']);
  // The owner reopened the 15th after it was handled: it stays open.
  const close = (now, start) => daysToClose(records, { today: accountingDate(new Date(now), start), through: '2026-12-15' }).map((r) => r.date);
  assert.deepEqual(close(at(17, 6, 59), 7), [], 'at 06:59 the 16th is still today');
  assert.deepEqual(close(at(17, 7, 0), 7), ['2026-12-16']);
  assert.deepEqual(close(at(17, 4, 59), 5), []);
  assert.deepEqual(close(at(17, 5, 0), 5), ['2026-12-16']);
});

const KIEV = item({ id: 'ld_kiev', name: 'Котлета по-киевски', place: 'Лавровый двор', kcal: 512, protein: 25, fat: 30, carbs: 18 });
const PASTA = item({ id: 'ld_pasta', name: 'Паста с котлетами', place: 'Лавровый двор', kcal: 650 });
const HEDGEHOG = item({ id: 'h_yozhik', name: 'Ёжик мясной', place: '', kind: 'home', kcal: 300 });
const BERRY = item({ id: 'kt_berry', name: 'Ежевика с йогуртом', place: 'Кафе Тест', kcal: 150 });
const OLD = item({ id: 'ld_old', name: 'Котлета старая', place: 'Лавровый двор', kcal: 400, archived: 'да' });
const SET = item({ id: 'set_lunch', name: 'Котлетный набор', kind: 'set', kcal: 900, options: { items: [{ itemId: 'ld_kiev', qty: 1 }] } });
const CATALOG = [KIEV, PASTA, HEDGEHOG, BERRY, OLD, SET, SUB];

test('search: case, «ё» = «е», a part of a word, words across name and place; archived and sets hidden; presets by name', () => {
  const names = (q, o) => searchItems(CATALOG, q, o).map((r) => (r.presetId ? `${r.item.name} · ${r.presetId}` : r.item.name));
  assert.equal(normText('  «Котлета»  по-КИЕВСКИ! Ёж '), 'котлета по киевски еж');
  assert.deepEqual(names('кие'), ['Котлета по-киевски']);
  assert.deepEqual(names('КИЕВ лавр'), ['Котлета по-киевски']);
  assert.deepEqual(names('ежик'), ['Ёжик мясной']);
  assert.deepEqual(names('ёжевика'), ['Ежевика с йогуртом']);
  assert.deepEqual(names('кот'), ['Котлета по-киевски', 'Паста с котлетами'], 'archived and set items are not found');
  // The name starting with the word goes first, whatever the counts; then the counts.
  assert.deepEqual(names('кот', { counts: new Map([['ld_pasta', 10]]) }), ['Котлета по-киевски', 'Паста с котлетами']);
  assert.deepEqual(names('лавр', { counts: new Map([['ld_pasta', 10]]) }), ['Паста с котлетами', 'Котлета по-киевски']);
  assert.deepEqual(names('саб'), ['Саб с индейкой', 'Саб с индейкой · my']);
  assert.deepEqual(names('мой'), ['Саб с индейкой · my']);
  assert.deepEqual(names('  '), []);
  assert.deepEqual(liveItems(new Map(CATALOG.map((i) => [i.id, i]))).map((i) => i.id), ['ld_kiev', 'ld_pasta', 'h_yozhik', 'kt_berry', 'kt_sub']);
  assert.deepEqual(rowsOf(SUB).map((r) => r.presetId), [null, 'my']);
  assert.deepEqual(places(CATALOG), [{ place: 'Кафе Тест', count: 2 }, { place: 'Лавровый двор', count: 2 }, { place: '', count: 1 }]);
  assert.equal(NO_PLACE, 'Без места');
});

const logEntry = (itemId, when, extra = {}) => ({ id: `fl_${itemId}_${when}`, itemId, at: when, qty: 1, opts: null, deleted: false, place: CATALOG.find((i) => i.id === itemId)?.place || '', ...extra });

test('«Частое»: 30 days, deleted entries ignored, the time of day counts, presets apart, boost and limit', () => {
  const kasha = item({ id: 'kt_kasha', name: 'Каша тест', kcal: 300 });
  const kefir = item({ id: 'kt_kefir', name: 'Кефир тест', kcal: 120 });
  const items = [...CATALOG, kasha, kefir];
  const log = [
    ...[1, 2, 3].map((d) => logEntry('kt_kasha', at(16, 8) - d * DAY)),
    ...[1, 2].map((d) => logEntry('kt_kefir', at(16, 20) - d * DAY)),
    logEntry('kt_kefir', at(16, 20) - 3 * DAY, { deleted: true }),
    logEntry('ld_old', at(16, 20) - DAY),
    logEntry('ld_kiev', at(16, 20) - 31 * DAY),
    logEntry('kt_sub', at(16, 12) - DAY, { opts: { preset: 'my' } }),
    logEntry('kt_sub', at(16, 12) - 2 * DAY, { opts: { preset: 'gone' } }),
  ];
  const evening = frequent(log, items, { now: at(16, 20) });
  assert.deepEqual(evening.map((r) => [r.item.id, r.presetId, r.count]), [['kt_kefir', null, 2], ['kt_kasha', null, 3], ['kt_sub', 'my', 1], ['kt_sub', null, 1]]);
  assert.deepEqual(evening.map((r) => r.score), [6, 3, 1, 1]);
  const morning = frequent(log, items, { now: at(16, 8, 0) + 1 });
  assert.equal(morning[0].item.id, 'kt_kasha');
  assert.equal(frequent(log, items, { now: at(16, 20), boost: (i) => (i.id === 'kt_kasha' ? 3 : 1) })[0].item.id, 'kt_kasha');
  // 30 days back exactly is still in.
  assert.equal(frequent([logEntry('ld_kiev', at(16, 20) - 30 * DAY)], items, { now: at(16, 20) }).length, 1);
  const many = Array.from({ length: 10 }, (_, i) => item({ id: `kt_n${i}`, name: `Блюдо ${i}`, kcal: 100 }));
  assert.equal(frequent(many.map((x) => logEntry(x.id, at(16, 12))), many, { now: at(16, 13) }).length, 8);
  assert.equal(lastQty([logEntry('kt_kefir', 1, { qty: 250 }), logEntry('kt_kefir', 3, { qty: 500 }), logEntry('kt_kefir', 5, { qty: 900, deleted: true })], 'kt_kefir'), 500);
  assert.equal(lastQty([], 'kt_kefir'), null);
});

test('«Ещё из места»: something from a place in the last 90 minutes → that place, the most eaten first', () => {
  const now = at(16, 13);
  const history = [logEntry('ld_pasta', now - 2 * DAY), logEntry('ld_pasta', now - 3 * DAY), logEntry('ld_kiev', now - 40 * DAY), logEntry('ld_kiev', now - 4 * DAY, { deleted: true })];
  const more = morePlace([...history, logEntry('ld_kiev', now - 90 * 60000)], CATALOG, { now });
  assert.equal(more.place, 'Лавровый двор');
  assert.deepEqual(more.rows.map((r) => [r.item.id, r.count]), [['ld_pasta', 2], ['ld_kiev', 1]], 'archived items of the place are not offered');
  assert.equal(morePlace([...history, logEntry('ld_kiev', now - 91 * 60000)], CATALOG, { now }), null);
  assert.equal(morePlace([logEntry('h_yozhik', now - 10 * 60000)], CATALOG, { now }), null, 'no place');
});

test('CSV: BOM, quotes with commas and "" in the options JSON, a line break in a note, CRLF; line numbers', () => {
  const opts = JSON.stringify({ groups: [{ id: 'sauce', name: 'Соус, на выбор', type: 'many', options: [{ id: 'a', name: 'Ранч "тест"', kcal: 50 }] }] });
  const csv = '﻿ID,Name,place,kind,unit,portion,per,kcal,protein_g,fat_g,carbs_g,default_qty,options,note,extra\r\n'
    + `ld_kiev,Котлета по-киевски,Лавровый двор,блюдо,порция,250,,512,"25,1",30,18.4,,"${opts.replace(/"/g, '""')}","две строки\r\nзаметки",x\r\n`
    + 'kt_mors,Морс тестовый,Кафе Тест,напиток,мл,330,на 100,45,0,0,11.2,500,,,\r\n'
    + 'kt_bad,Плохая строка,,,,,,много,,,,,,,\r\n'
    + 'ld_kiev,Повтор,,,,,,100,,,,,,,\r\n';
  const p = parseCatalogCsv(csv);
  assert.deepEqual(p.rows.map((r) => [r.line, r.item.id]), [[2, 'ld_kiev'], [4, 'kt_mors']]);
  const kiev = p.rows[0].item;
  assert.deepEqual([kiev.protein, kiev.portion, kiev.per, kiev.kind, kiev.unit, kiev.note], [25.1, 250, 'portion', 'dish', 'portion', 'две строки\nзаметки']);
  assert.equal(kiev.options.groups[0].options[0].name, 'Ранч "тест"');
  assert.equal(kiev.options.groups[0].name, 'Соус, на выбор');
  assert.deepEqual([p.rows[1].item.per, p.rows[1].item.unit, p.rows[1].item.defaultQty, p.rows[1].item.kind], ['100', 'ml', 500, 'drink']);
  assert.deepEqual(p.errors, [{ line: 5, errors: ['калории: нужно число 0–5000'] }, { line: 6, errors: ['id ld_kiev уже есть выше в файле'] }]);
  // «;» between cells, a decimal comma.
  const semi = parseCatalogCsv('id;name;kcal;protein;default qty\nkt_a;Сырник тест;210,5;12,5;\n\n');
  assert.deepEqual(semi.errors, []);
  assert.deepEqual([semi.rows[0].item.kcal, semi.rows[0].item.protein], [210.5, 12.5]);
  assert.deepEqual(parseCatalogCsv('name,kcal\nСуп,100').errors, [{ line: 1, errors: ['в первой строке нет столбцов: id'] }]);
  assert.deepEqual(parseCatalogCsv('').errors, [{ line: 1, errors: ['файл пустой'] }]);
  assert.deepEqual(parseCsv('a\tb\n1\t"x\ty"').rows, [{ line: 1, cells: ['a', 'b'] }, { line: 2, cells: ['1', 'x\ty'] }]);
});

test('CSV: the catalog out and back in is the same; the import plan says new / the same / changed with fields', () => {
  const items = [KIEV, SUB, OLD, item({ id: 'kt_note', name: 'Чай, "крепкий"', place: 'Кафе Тест', unit: 'ml', per: '100', kcal: 1, note: 'строка 1\nстрока 2', tags: 'утро; без сахара' })];
  const csv = catalogToCsv([...items, { ...PASTA, deleted: true }]);
  assert.ok(csv.startsWith('﻿' + CSV_COLUMNS.join(',')));
  const back = parseCatalogCsv(csv);
  assert.deepEqual(back.errors, []);
  assert.deepEqual(back.rows.map((r) => r.item), items.map(({ updatedAt, deleted, ...rest }) => rest));
  assert.deepEqual(tagsOf(items[3]), ['утро', 'без сахара']);
  const existing = new Map([
    ['ld_kiev', KIEV],
    ['kt_sub', SUB],
    ['ld_old', { ...OLD, kcal: 450, note: 'старое' }],
    ['kt_note', { ...items[3], deleted: true }],
  ]);
  const plan = planCatalogImport(back, existing);
  assert.deepEqual(plan.add.map((r) => r.item.id), ['kt_note']);
  assert.deepEqual(plan.same.map((r) => r.item.id), ['ld_kiev', 'kt_sub']);
  assert.deepEqual(plan.changed.map((c) => [c.item.id, c.fields, c.current.kcal]), [['ld_old', ['kcal', 'note'], 450]]);
  // Presets are made in the app: the same CSV without them is still «the same» (they are kept,
  // withKeptPresets); other presets are a change.
  const noPresets = { ...SUB, options: { groups: SUB.options.groups, presets: [] } };
  const sub = new Map([['kt_sub', SUB]]);
  for (const x of [noPresets, { ...SUB, options: { groups: SUB.options.groups } }]) {
    assert.deepEqual(withKeptPresets(SUB, x).options, SUB.options);
    assert.deepEqual(planCatalogImport({ rows: [{ line: 2, item: x }] }, sub).same.length, 1);
  }
  assert.deepEqual(itemDiff(SUB, noPresets), ['options'], 'the fields themselves differ');
  assert.equal(withKeptPresets({ ...SUB, deleted: true }, noPresets), noPresets, 'a deleted element keeps nothing');
  assert.equal(withKeptPresets(SUB, KIEV), KIEV, 'no groups: as it is');
  assert.deepEqual(itemDiff(SUB, { ...SUB, options: { ...SUB.options, presets: [{ id: 'x', name: 'Другой', choice: {} }] } }), ['options']);
  assert.deepEqual(itemDiff(KIEV, { ...KIEV, name: ' Котлета по-киевски ', protein: '25', archived: '' }), []);
  assert.deepEqual(itemDiff(KIEV, { ...KIEV, protein: null, archived: true }), ['protein', 'archived']);
});

// Fix: a file whose sandwich HAS presets (the format of the spec and of the fixture's «Мой саб»), read
// again after a preset was made in the app, was «отличаются: options» and dropped the app's preset.
test('a re-import of a file with presets keeps the presets made in the app: the same file is «the same», a changed one carries both', () => {
  const { updatedAt, deleted, ...fromFile } = SUB;
  const mine = { id: 'test', name: 'Тестовый', choice: { bread: 'parm', sauce: ['ranch'] } };
  const inApp = { ...SUB, options: { ...SUB.options, presets: [...SUB.options.presets, mine] } };
  const catalog = new Map([[SUB.id, inApp]]);
  let plan = planCatalogImport({ rows: [{ line: 2, item: fromFile }] }, catalog);
  assert.deepEqual([plan.add.length, plan.same.length, plan.changed.length], [0, 1, 0]);
  // The sandwich changed in the file: only its kcal differs, and what would be written keeps both presets.
  plan = planCatalogImport({ rows: [{ line: 2, item: { ...fromFile, kcal: 390 } }] }, catalog);
  assert.deepEqual(plan.changed.map((c) => [c.item.id, c.fields]), [['kt_sub', ['kcal']]]);
  assert.deepEqual(plan.changed[0].item.options.presets.map((p) => p.name), ['Мой', 'Тестовый']);
  // A preset of the file with the id of the app's one: the file's wins (a change of options).
  const renamed = { ...fromFile, options: { ...fromFile.options, presets: [...fromFile.options.presets, { ...mine, name: 'Из файла' }] } };
  plan = planCatalogImport({ rows: [{ line: 2, item: renamed }] }, catalog);
  assert.deepEqual(plan.changed.map((c) => [c.fields, c.item.options.presets.map((p) => p.name)]), [[['options'], ['Мой', 'Из файла']]]);
  // The app's preset no longer fits the groups of the file (no «Пармезан»): it goes.
  const groups = SUB.options.groups.map((g) => (g.id === 'bread' ? { ...g, options: g.options.filter((o) => o.id !== 'parm') } : g));
  plan = planCatalogImport({ rows: [{ line: 2, item: { ...fromFile, options: { groups, presets: fromFile.options.presets } } }] }, catalog);
  assert.deepEqual(plan.changed.map((c) => [c.fields, c.item.options.presets.map((p) => p.name)]), [[['options'], ['Мой']]]);
});

test('one item: defaults, Russian words, and errors per field', () => {
  const ok = normalizeItem({ id: 'kt_x', name: '  Квас тест ', unit: 'МЛ', per: '100 мл', kcal: '27', kind: 'Напиток', source: 'этикетка', confidence: 'Низкая', archived: 'да', tags: 'лето' });
  assert.deepEqual(ok.item, {
    id: 'kt_x', name: 'Квас тест', place: '', kind: 'drink', unit: 'ml', portion: null, per: '100', kcal: 27, protein: null, fat: null, carbs: null,
    defaultQty: null, options: null, source: 'label', confidence: 'low', note: '', tags: 'лето', archived: true,
  });
  const d = normalizeItem({ id: 'kt_y', name: 'Суп тест', kcal: 100 }).item;
  assert.deepEqual([d.kind, d.unit, d.per, d.source, d.confidence, d.archived], ['dish', 'portion', 'portion', 'manual', 'medium', false]);
  assert.equal(normalizeItem({ name: 'Без id', kcal: 1 }, { requireId: false }).ok, true);
  const e = (x) => normalizeItem({ id: 'kt_z', name: 'Тест', kcal: 100, ...x }).errors;
  assert.deepEqual(normalizeItem({ name: 'Без id', kcal: 1 }).errors, ['id: латиница, цифры, «_», «:» или «-», до 80 знаков']);
  assert.deepEqual(e({ unit: 'литр' }), ['единица: portion, ml, g или pcs']);
  assert.deepEqual(e({ per: '100' }), ['на 100: только для единиц ml или g']);
  assert.deepEqual(e({ kcal: 6000 }), ['калории: нужно число 0–5000']);
  assert.deepEqual(e({ kcal: '' }), ['калории: нет значения']);
  assert.deepEqual(e({ protein: '-1', name: '' }), ['название: обязательно', 'белки: нужно число 0–500']);
  assert.deepEqual(e({ kind: 'еда' }), [`тип: ${KINDS.join(', ')}`]);
  assert.deepEqual(e({ options: { groups: [{ id: 'size', name: 'Размер', scale: true, options: [{ id: 'big', name: 'Большой' }] }] } }), ['Опции: «Размер» → «Большой»: множитель (factor) больше 0 и не больше 10']);
  assert.deepEqual(e({ options: { groups: SUB_OPTIONS.groups, presets: [{ id: 'p', name: 'Мой', choice: { sauce: ['ketchup'] } }] } }), ['Опции: пресет «Мой»: в группе «Соусы» нет варианта «ketchup»']);
  assert.deepEqual(e({ kind: 'set' }), ['Набор: нет блюд (items)']);
  assert.deepEqual(UNITS, ['portion', 'ml', 'g', 'pcs']);
});

test('options: normalized with defaults filled; errors name the group, the option or the preset', () => {
  assert.deepEqual(validateOptions(''), { ok: true, options: null });
  assert.deepEqual(validateOptions(null), { ok: true, options: null });
  assert.deepEqual(validateOptions('{"groups":[]}'), { ok: true, options: null });
  assert.deepEqual(validateOptions('{oops'), { ok: false, errors: ['Опции: не JSON'] });
  const v = validateOptions(JSON.stringify({ groups: [{ id: 'b', name: 'Хлеб', options: [{ id: 'w', name: 'Белый', default: true }] }, { id: 's', name: 'Соусы', type: 'many', options: [{ id: 'r', name: 'Ранч', kcal: '58,5', eaten: true }] }] }));
  assert.deepEqual(v.options.groups.map((g) => [g.type, g.min, g.max, g.scale]), [['one', 0, 1, false], ['many', 0, null, false]]);
  assert.deepEqual(v.options.groups[1].options[0], { id: 'r', name: 'Ранч', kcal: 58.5, protein: null, fat: null, carbs: null, default: false, eaten: true });
  assert.deepEqual(v.options.presets, []);
  const err = (o) => validateOptions(o).errors;
  assert.deepEqual(err({ groups: [{ id: 'b', name: 'Хлеб', options: [] }] }), ['Опции: группа «Хлеб» без вариантов']);
  assert.deepEqual(err({ groups: [{ id: 'b', name: 'Хлеб', type: 'one', max: 2, options: [{ id: 'a', name: 'A' }] }] }), ['Опции: группа «Хлеб»: для типа one max не больше 1']);
  assert.deepEqual(err({ groups: [{ id: 's', name: 'Соусы', type: 'many', min: 3, max: 2, options: [{ id: 'a', name: 'A' }] }] }), ['Опции: группа «Соусы»: min и max — целые, 0 ≤ min ≤ max']);
  assert.deepEqual(err({ groups: [{ id: 's', name: 'Соусы', type: 'many', scale: true, options: [{ id: 'a', name: 'A', factor: 2 }] }] }), ['Опции: группа «Соусы»: размер (scale) — только с типом one']);
  assert.deepEqual(err({ groups: [{ id: 'b', name: 'Хлеб', options: [{ id: 'a', name: 'A' }] }, { id: 'b', name: 'Хлеб 2', options: [{ id: 'a', name: 'A' }] }] }), ['Опции: две группы с id «b»']);
  assert.deepEqual(err({ groups: [{ id: 'b', name: 'Хлеб', options: [{ id: 'a', name: 'A', default: true }, { id: 'c', name: 'C', default: true }] }] }), ['Опции: группа «Хлеб»: по умолчанию выбрано больше 1']);
  assert.deepEqual(err({ groups: SUB_OPTIONS.groups, presets: [{ id: 'p', name: 'Мой', choice: { cheese: 'x' } }] }), ['Опции: пресет «Мой»: нет группы «cheese»']);
  assert.deepEqual(err({ groups: SUB_OPTIONS.groups, presets: [{ id: 'p', name: 'Мой', choice: { sauce: ['ranch', 'mustard', 'chili', 'bbq'] } }] }), ['Опции: пресет «Мой»: Соусы: не больше 3']);
  // A saved combo (v1.10): a list of items.
  assert.deepEqual(validateOptions({ items: [{ itemId: 'ld_kiev', qty: '1,5' }] }, { kind: 'set' }), { ok: true, options: { items: [{ itemId: 'ld_kiev', qty: 1.5, opts: null }] } });
  assert.deepEqual(validateOptions({ items: [{ itemId: 'плохой id', qty: 0 }] }, { kind: 'set' }).errors, ['Набор: позиция 1: нет id блюда', 'Набор: позиция 1: количество — число больше 0']);
});

test('numbers and ids', () => {
  assert.deepEqual(['12,5', ' 12.5 ', 7, '', '-', null, 'abc', '1 200'].map(parseNum), [12.5, 12.5, 7, null, null, null, NaN, 1200]);
  assert.equal(manualId('Котлета по-киевски'), 'u_kotleta_po_kievski');
  assert.equal(manualId('Котлета по-киевски', new Set(['u_kotleta_po_kievski', 'u_kotleta_po_kievski_2'])), 'u_kotleta_po_kievski_3');
  assert.ok(manualId('Очень длинное название блюда из тестового кафе с картошкой').length <= 42);
});

const inbox = (x = {}) => ({ name: 'Сырники Тёплые', place: '', unit: '', portion: '200', per: '', kcal: '420', protein_g: '24', fat_g: '18', carbs_g: '40', comment: 'оценка по фото', ...x });

test('ChatGPT inbox: a new home dish, rejected rows with reasons, kcal must agree with the macros', () => {
  const n = normalizeFoodInbox(inbox());
  assert.deepEqual(n, { ok: true, entry: { name: 'Сырники Тёплые', place: 'Дом', unit: 'portion', portion: 200, per: 'portion', kcal: 420, protein: 24, fat: 18, carbs: 40, note: 'оценка по фото' } });
  const r = applyFoodInbox(new Map(), n.entry, { at: 1000 });
  assert.equal(r.action, 'create');
  assert.equal(INBOX_ACTION[r.action], 'создан');
  assert.match(r.item.id, /^h_syrniki_teplye_[0-9a-f]{6}$/);
  assert.equal(r.item.id, `h_syrniki_teplye_${fnv1a('сырники теплые|дом').slice(0, 6)}`);
  assert.deepEqual([r.item.kind, r.item.source, r.item.confidence, r.item.tags, r.item.defaultQty, r.item.options, r.item.archived, r.item.updatedAt], ['home', 'chatgpt', 'low', '', null, null, false, undefined]);
  assert.equal(normalizeItem(r.item).ok, true, 'a created item is a valid catalog item');
  // Rejected.
  assert.deepEqual(normalizeFoodInbox(inbox({ protein_g: '' })).errors, ['белки: нет значения']);
  assert.deepEqual(normalizeFoodInbox(inbox({ kcal: '6000' })).errors, ['калории: вне диапазона 0–5000']);
  assert.deepEqual(normalizeFoodInbox(inbox({ kcal: '300' })).errors, ['ккал не сходятся с БЖУ (по БЖУ ≈418 ккал)']);
  assert.deepEqual(normalizeFoodInbox(inbox({ name: ' ', unit: 'литр', per: '100' })).errors, ['название: нет значения', 'единица: portion, ml, g или pcs']);
  assert.deepEqual(normalizeFoodInbox(inbox({ per: '100' })).errors, ['на 100: только для ml или g']);
  assert.equal(normalizeFoodInbox(inbox({ unit: 'мл', per: 'на 100', kcal: '0', protein_g: '0', fat_g: '0', carbs_g: '2,5' })).ok, true, 'kcal 0 with ≤ 20 by macros');
  assert.equal(normalizeFoodInbox(inbox({ kcal: '0', protein_g: '0', fat_g: '0', carbs_g: '6' })).ok, false);
  assert.equal(normalizeFoodInbox(inbox({ kcal: '480' })).ok, true, 'within 15%');
  assert.equal(normalizeFoodInbox(inbox({ comment: 'я'.repeat(400) })).entry.note.length, 300);
});

test('ChatGPT inbox: the same name and place (case, «ё») updates that item, keeping its id, kind, tags; the same row again changes nothing', () => {
  const cur = item({ id: 'u_syrniki', name: 'сырники теплые', place: 'дом', kind: 'dish', kcal: 380, protein: 20, fat: 15, carbs: 41, tags: 'завтрак', archived: true, defaultQty: null, source: 'manual' });
  const entry = normalizeFoodInbox(inbox()).entry;
  const r = applyFoodInbox([cur, PASTA], entry, { at: 2000 });
  assert.equal(r.action, 'update');
  assert.deepEqual(
    [r.item.id, r.item.kind, r.item.tags, r.item.name, r.item.place, r.item.kcal, r.item.source, r.item.confidence, r.item.archived, r.item.note, 'updatedAt' in r.item],
    ['u_syrniki', 'dish', 'завтрак', 'Сырники Тёплые', 'Дом', 420, 'chatgpt', 'low', false, 'оценка по фото', false],
  );
  const again = applyFoodInbox(new Map([[cur.id, { ...r.item, updatedAt: 2000, deleted: false }]]), entry, { at: 3000 });
  assert.equal(again.action, 'same');
  assert.equal(INBOX_ACTION.same, 'без изменений');
  // A deleted item does not count: a new one is made.
  assert.equal(applyFoodInbox([{ ...cur, deleted: true }], entry, { at: 4000 }).action, 'create');
  assert.equal(inboxId('Сырники Тёплые', 'Дом'), inboxId('сырники теплые', 'дом'));
  assert.ok(inboxId('Очень длинное название домашнего блюда для проверки', 'Дом').length <= 2 + 40 + 1 + 6);
});

// ---------------------------------------------------------------- sets, «после зала», «Чем добрать»

const MIN = 60000;
const PLACE = 'Лавровый двор';
const PURE = item({ id: 'ld_pure', name: 'Картофельное пюре', place: PLACE, kcal: 180, protein: 4, fat: 6, carbs: 27, confidence: 'high' });
const LULA = item({ id: 'ld_lula', name: 'Люля-кебаб', place: PLACE, kcal: 300, protein: 31, fat: 18, carbs: 2 });
const COLA = item({ id: 'kt_cola', name: 'Кола', place: 'Кафе Тест', kind: 'drink', unit: 'ml', per: '100', kcal: 42, protein: 0, fat: 0, carbs: 10.6, defaultQty: 500 });
const ROUGH = item({ id: 'kt_rough', name: 'Салат на глаз', place: 'Кафе Тест', kcal: 200, protein: 8, confidence: 'low' });
const MENU = [KIEV, PURE, LULA, SUB, COLA, ROUGH];
const NOON = at(16, 13);
// An entry as the store writes it: the accounting date of its time, the place of the element.
let seq = 0;
const eat = (it, when, { qty, opts, presetId, ...extra } = {}) => ({ ...makeEntry(it, { qty, opts, presetId, at: when, id: `fl_s${seq++}` }), deleted: false, updatedAt: when, ...extra });
const setNames = (list) => list.map((s) => s.parts.map((p) => p.itemId).join('+'));
const savedSet = (id, x, items = MENU, over = {}) => item({ id, ...makeSet(x, items), ...over });

test('parts of a set: resolved by the current catalog; archived fits, deleted, a set and a choice that no longer fits are missing', () => {
  const items = [KIEV, { ...PURE, archived: true }, { ...LULA, deleted: true }, SUB];
  const r = resolveParts([
    { itemId: 'ld_kiev', qty: 2, opts: null }, { itemId: 'ld_pure', qty: 1, opts: null }, { itemId: 'ld_lula', qty: 1, opts: null }, { itemId: 'nope', qty: 1, opts: null },
    { itemId: 'kt_sub', qty: 1, opts: { choice: { sauce: ['gone'] } } },
    { itemId: 'kt_sub', qty: 1, opts: { choice: MY, preset: 'my', pct: 50, eaten: { ranch: 50 } } },
    { itemId: 'kt_sub', qty: 1, opts: { choice: MY, preset: 'old' } },
  ], items);
  assert.deepEqual(r.rows.map((x) => [x.item.id, x.presetId, x.qty, x.opts]), [
    ['ld_kiev', null, 2, null], ['ld_pure', null, 1, null],
    ['kt_sub', 'my', 1, { choice: MY, preset: 'my' }], ['kt_sub', null, 1, { choice: MY }],
  ]);
  assert.deepEqual(r.missing, ['ld_lula', 'nope', 'kt_sub']);
  assert.deepEqual(resolveParts(r.rows.map((x) => ({ itemId: x.item.id, qty: x.qty, opts: x.opts })), new Map(items.map((i) => [i.id, i]))).rows, r.rows, 'a Map; the same again');
  const s = savedSet('s1', { name: 'Обед', place: PLACE, parts: [{ itemId: 'ld_kiev', qty: 1 }, { itemId: 'ld_pure', qty: 1 }] });
  assert.deepEqual(resolveParts([{ itemId: 's1', qty: 1, opts: null }], [...MENU, s]), { rows: [], missing: ['s1'] });
  assert.deepEqual(resolveParts(null, items), { rows: [], missing: [] });
});

test('values of parts: the sum of what the entries would be; low when a part is a rough estimate; the title', () => {
  const { rows } = resolveParts([{ itemId: 'ld_kiev', qty: 1 }, { itemId: 'kt_sub', qty: 1, opts: { preset: 'my' } }, { itemId: 'kt_cola', qty: 330 }], MENU);
  assert.deepEqual(partsValues(rows), { kcal: 512 + 1020 + 139, protein: 70.6, fat: 72.4, carbs: 164, count: 3, low: false });
  const low = resolveParts([{ itemId: 'ld_kiev', qty: 1 }, { itemId: 'kt_rough', qty: 1 }], MENU).rows;
  assert.deepEqual(partsValues(low), { kcal: 712, protein: 33, fat: 30, carbs: 18, count: 2, low: true });
  assert.equal(setTitle(PLACE, rows.slice(0, 2)), 'Лавровый двор: Котлета по-киевски + Саб с индейкой · Мой');
  assert.equal(setTitle('', low), 'Котлета по-киевски + Салат на глаз');
});

test('sets of the diary: the cutlet, the puree and the kebab eaten together once', () => {
  const log = [eat(LULA, NOON + 2 * MIN), eat(KIEV, NOON), eat(PURE, NOON + MIN), eat(COLA, NOON + 3 * MIN)];
  const [s, ...rest] = setsFromLog(new Map(log.map((e) => [e.id, e])), new Map(MENU.map((i) => [i.id, i])), { now: NOON + H });
  assert.equal(rest.length, 0);
  assert.equal(s.place, PLACE);
  assert.deepEqual(s.parts, [{ itemId: 'ld_kiev', qty: 1, opts: null }, { itemId: 'ld_pure', qty: 1, opts: null }, { itemId: 'ld_lula', qty: 1, opts: null }]);
  assert.deepEqual(s.rows.map((r) => [r.item.id, r.presetId, r.qty, r.opts]), [['ld_kiev', null, 1, null], ['ld_pure', null, 1, null], ['ld_lula', null, 1, null]]);
  assert.deepEqual([s.count, s.last, typeof s.key], [1, NOON + 2 * MIN, 'string']);
  assert.deepEqual(Object.keys(s).sort(), ['count', 'key', 'last', 'parts', 'place', 'rows', 'score']);
  assert.equal(partsValues(s.rows).kcal, 992);
});

test('sets of the diary: the window is 30:00 from the first entry, not a chain', () => {
  const sets = (...times) => setNames(setsFromLog([KIEV, PURE, LULA].slice(0, times.length).map((x, i) => eat(x, NOON + times[i])), MENU, { now: NOON + 3 * H }));
  assert.deepEqual(sets(0, 30 * MIN), ['ld_kiev+ld_pure']);
  assert.deepEqual(sets(0, 30 * MIN + 1000), []);
  assert.deepEqual(sets(0, 20 * MIN, 40 * MIN), ['ld_kiev+ld_pure'], '20 minutes from the second, 40 from the first');
  assert.deepEqual(sets(0, 31 * MIN, 50 * MIN), ['ld_pure+ld_lula'], 'the next entry starts a new group');
  assert.deepEqual(setNames(setsFromLog([eat(KIEV, NOON), eat(PURE, NOON + 40 * MIN)], MENU, { now: NOON + 3 * H, windowMin: 40 })), ['ld_kiev+ld_pure']);
});

test('sets of the diary: another place, no place, deleted, later than now, filled in later, the day start', () => {
  const now = NOON + H;
  const none = (...log) => assert.deepEqual(setsFromLog(log, MENU, { now }), []);
  none(eat(KIEV, NOON), eat(COLA, NOON));
  none(eat(KIEV, NOON, { place: '' }), eat(PURE, NOON, { place: '' }));
  none(eat(KIEV, NOON), eat(PURE, NOON, { deleted: true }));
  none(eat(KIEV, now), eat(PURE, now + 1));
  none(eat(KIEV, NOON, { date: '2026-12-15' }), eat(PURE, NOON, { date: '2026-12-15' }));
  // «ё», case and quotes of the place do not matter.
  assert.equal(setsFromLog([eat(KIEV, NOON, { place: 'Кафе «Ёлка»' }), eat(PURE, NOON, { place: 'кафе елка' })], MENU, { now }).length, 1);
  // 06:50 and 07:05 are two accounting days; at 05:00 as the day start, one.
  const early = [eat(KIEV, at(16, 6, 50)), eat(PURE, at(16, 7, 5))];
  assert.deepEqual(setsFromLog(early, MENU, { now }), []);
  assert.equal(setsFromLog(early.map((e) => ({ ...e, date: TODAY })), MENU, { now, dayStart: 5 }).length, 1);
  // Midnight inside one accounting day splits nothing.
  assert.equal(setsFromLog([eat(KIEV, at(16, 23, 50)), eat(PURE, at(17, 0, 10))], MENU, { now: at(17, 1) }).length, 1);
});

test('sets of the diary: the same dish twice is one part with both amounts; one dish or eleven are no set', () => {
  const now = NOON + H;
  const [s] = setsFromLog([eat(KIEV, NOON), eat(PURE, NOON + 1, { qty: 0.5 }), eat(KIEV, NOON + 2)], MENU, { now });
  assert.deepEqual(s.parts.map((p) => [p.itemId, p.qty]), [['ld_kiev', 2], ['ld_pure', 0.5]]);
  assert.deepEqual(setsFromLog([eat(KIEV, NOON), eat(KIEV, NOON + 1)], MENU, { now }), []);
  const many = Array.from({ length: 11 }, (_, i) => item({ id: `kt_n${i}`, name: `Блюдо ${i}`, place: 'Кафе Тест', kcal: 100 }));
  assert.equal(setsFromLog(many.slice(0, 10).map((x, i) => eat(x, NOON + i)), many, { now }).length, 1);
  assert.equal(setsFromLog(many.map((x, i) => eat(x, NOON + i)), many, { now }).length, 0);
});

test('a saved set with a dish archived since keeps how often it was eaten, and stays in «Чем добрать»', () => {
  const now = at(16, 19);
  const log = [KIEV, LULA].map((x, i) => eat(x, now - 6 * H + i * MIN));
  const items = [KIEV, { ...LULA, archived: true }, savedSet('s_din', { name: 'Ужин', place: PLACE, parts: [{ itemId: 'ld_kiev', qty: 1 }, { itemId: 'ld_lula', qty: 1 }] })];
  assert.deepEqual(savedSets(items, log, { now }).map((s) => [s.item.name, s.count, s.score > 0]), [['Ужин', 1, true]]);
  const p = pickSets(log, items, { now });
  assert.deepEqual([p.saved.length, p.history.length], [1, 0], 'and is not offered from the diary next to itself');
  const day = { date: TODAY, source: 'diary', status: 'draft', kcal: 1000, protein: 100, fat: 0, carbs: 0 };
  assert.deepEqual(topUp({ day, targets: targets({ kcalMin: 1000, kcalMax: 3000, proteinMin: 160 }), log, items, now }).options.map((o) => o.title), ['Ужин']);
});

test('sets of the diary: an archived or deleted dish, or a choice that no longer fits, takes the group away', () => {
  const now = NOON + H;
  const log = [eat(KIEV, NOON), eat(PURE, NOON + 1), eat(LULA, NOON + 2)];
  const change = (patch) => MENU.map((i) => (i.id === 'ld_lula' ? { ...i, ...patch } : i));
  assert.equal(setsFromLog(log, MENU, { now }).length, 1);
  assert.deepEqual(setsFromLog(log, change({ archived: true }), { now }), []);
  assert.deepEqual(setsFromLog(log, change({ deleted: true }), { now }), []);
  const sub = [eat(SUB, NOON, { presetId: 'my' }), eat(COLA, NOON + 1)];
  const noRanch = { ...SUB, options: { groups: SUB.options.groups.map((g) => (g.id === 'sauce' ? { ...g, options: g.options.filter((o) => o.id !== 'ranch') } : g)), presets: [] } };
  assert.equal(setsFromLog(sub, MENU, { now }).length, 1);
  assert.deepEqual(setsFromLog(sub, [COLA, noRanch], { now }), []);
});

test('sets of the diary: the choice and the preset are taken, «съел 50%» is not; other options are another set', () => {
  const now = NOON + 3 * H;
  const half = [eat(SUB, NOON, { presetId: 'my', opts: { pct: 50, eaten: { ranch: 25 } } }), eat(COLA, NOON + 1)];
  const [s] = setsFromLog(half, MENU, { now });
  assert.deepEqual(s.parts, [{ itemId: 'kt_sub', qty: 1, opts: { choice: MY, preset: 'my' } }, { itemId: 'kt_cola', qty: 500, opts: null }]);
  assert.equal(partsValues(s.rows).kcal, 1230);
  // The same sub twice, one half eaten: one part; a plain sub next to it is another part.
  const [two] = setsFromLog([...half, eat(SUB, NOON + 2, { presetId: 'my' }), eat(SUB, NOON + 3)], MENU, { now });
  assert.deepEqual(two.parts.map((p) => [p.itemId, p.qty, p.opts?.preset ?? null]), [['kt_sub', 2, 'my'], ['kt_cola', 500, null], ['kt_sub', 1, null]]);
  const day2 = [eat(SUB, NOON - DAY), eat(COLA, NOON - DAY)];
  assert.equal(setsFromLog([...half, ...day2], MENU, { now }).length, 2);
});

test('sets of the diary: equal meals add up whatever the amounts; the latest gives amounts and order; time of day, count and date rank them', () => {
  const now = at(16, 13);
  const lunch = [
    eat(KIEV, now - 2 * DAY), eat(PURE, now - 2 * DAY + MIN),
    eat(PURE, now - DAY, { qty: 2 }), eat(KIEV, now - DAY + MIN),
  ];
  const [s] = setsFromLog(lunch, MENU, { now });
  assert.deepEqual([s.count, s.score, s.last], [2, 6, now - DAY + MIN]);
  assert.deepEqual(s.parts.map((p) => [p.itemId, p.qty]), [['ld_pure', 2], ['ld_kiev', 1]]);
  assert.equal(setsFromLog(lunch.slice(0, 2), MENU, { now })[0].key, s.key, 'the key does not depend on the amounts and the order');
  // Three times at 20:00 (score 3) against twice at lunch (score 6).
  const dinner = [1, 2, 3].flatMap((d) => [eat(LULA, at(16, 20) - d * DAY), eat(PURE, at(16, 20) - d * DAY + 1)]);
  assert.deepEqual(setNames(setsFromLog([...dinner, ...lunch], MENU, { now })), ['ld_pure+ld_kiev', 'ld_lula+ld_pure']);
  assert.deepEqual(setNames(setsFromLog([...dinner, ...lunch], MENU, { now: at(16, 20) })), ['ld_lula+ld_pure', 'ld_pure+ld_kiev']);
  assert.equal(setsFromLog([...dinner, ...lunch], MENU, { now, limit: 1 }).length, 1);
  // Equal scores and counts: the latest first.
  const apart = [eat(LULA, now - 3 * DAY), eat(PURE, now - 3 * DAY), eat(KIEV, now - 2 * DAY), eat(PURE, now - 2 * DAY)];
  assert.deepEqual(setNames(setsFromLog(apart, MENU, { now })), ['ld_kiev+ld_pure', 'ld_lula+ld_pure']);
});

test('sets of the diary: 60 days; a meal across the edge is left out whole', () => {
  const now = at(16, 13);
  const edge = now - 60 * DAY;
  const n = (...log) => setNames(setsFromLog(log, MENU, { now }));
  assert.deepEqual(n(eat(KIEV, edge), eat(PURE, edge + MIN)), ['ld_kiev+ld_pure']);
  assert.deepEqual(n(eat(KIEV, edge - 1), eat(PURE, edge + MIN), eat(LULA, edge + MIN)), []);
  assert.equal(setsFromLog([eat(KIEV, edge - DAY), eat(PURE, edge - DAY)], MENU, { now, days: 90 }).length, 1);
});

test('saved sets: values and missing parts by the current catalog, ranked by the diary; the same set of the diary is not offered twice', () => {
  const now = at(16, 14);
  const parts = (...ids) => ids.map((itemId) => ({ itemId, qty: 1, opts: null }));
  const lunch = savedSet('s_lunch', { name: 'Обед', place: 'Где угодно', parts: parts('ld_pure', 'ld_kiev') });
  const other = savedSet('s_other', { name: 'Аперитив', place: '', parts: parts('kt_cola', 'kt_rough') });
  const meat = savedSet('s_meat', { name: 'Мясное', place: PLACE, parts: parts('ld_kiev', 'ld_lula', 'ld_pure') });
  const items = [...MENU, lunch, other, meat, { ...lunch, id: 's_arch', archived: true }, { ...lunch, id: 's_del', deleted: true }];
  const log = [eat(KIEV, NOON - DAY), eat(PURE, NOON - DAY), eat(KIEV, NOON), eat(PURE, NOON, { qty: 2 }), eat(LULA, NOON - 2 * DAY), eat(PURE, NOON - 2 * DAY)];
  const list = savedSets(items, log, { now });
  assert.deepEqual(list.map((s) => [s.item.id, s.count, s.missing.length, s.rows.length]), [['s_lunch', 2, 0, 2], ['s_other', 0, 0, 2], ['s_meat', 0, 0, 3]]);
  assert.deepEqual(Object.keys(list[0]).sort(), ['count', 'item', 'missing', 'rows', 'score']);
  assert.ok(Math.abs(list[0].score - 2 * (1 + 2 * (2 / 3))) < 1e-9);
  const pick = pickSets(log, items, { now, limit: 1 });
  assert.deepEqual(pick.saved, list);
  assert.deepEqual(setNames(pick.history), ['ld_lula+ld_pure'], 'filtered before the limit');
  assert.deepEqual(setNames(pickSets(log, MENU, { now }).history), ['ld_kiev+ld_pure', 'ld_lula+ld_pure']);
  // The current values, not the saved ones.
  const dearer = items.map((i) => (i.id === 'ld_pure' ? { ...i, kcal: 200 } : i));
  assert.deepEqual([lunch.kcal, partsValues(savedSets(dearer, log, { now })[0].rows).kcal], [692, 712]);
  // The kebab is gone: what is left of «Мясное» is not «Обед» — it neither counts nor hides that meal.
  const gone = [...MENU.map((i) => (i.id === 'ld_lula' ? { ...i, deleted: true } : i)), meat];
  const p = pickSets(log, gone, { now });
  assert.deepEqual(p.saved.map((s) => [s.missing, s.count]), [[['ld_lula'], 0]]);
  assert.deepEqual(setNames(p.history), ['ld_kiev+ld_pure']);
  assert.deepEqual(liveItems(items).map((i) => i.id), MENU.map((i) => i.id), 'the lists of dishes have no sets');
});

test('search of saved sets: every word in the name and place', () => {
  const s = savedSet('s_lunch', { name: 'Обед «Ёжик»', place: PLACE, parts: [{ itemId: 'ld_kiev', qty: 1 }, { itemId: 'ld_pure', qty: 1 }] });
  const items = [...MENU, s, { ...s, id: 's_arch', archived: true }];
  const ids = (q) => searchSets(items, q).map((x) => x.item.id);
  assert.deepEqual(ids('ежик лавр'), ['s_lunch']);
  assert.deepEqual(ids('обед кафе'), []);
  assert.deepEqual(ids('киев'), [], 'not by the dishes');
  assert.deepEqual(ids(' '), []);
  assert.deepEqual(searchSets(items, 'обед')[0].rows.map((r) => r.item.id), ['ld_kiev', 'ld_pure']);
});

test('makeSet: a catalog element with the sum of its parts, clean options; CSV out and in is the same', () => {
  const x = makeSet({ name: 'Саб и кола', place: 'Кафе Тест', parts: [{ itemId: 'kt_sub', qty: 1, opts: { preset: 'my', pct: 50, eaten: { ranch: 50 } } }, { itemId: 'kt_cola', qty: 500, opts: { pct: 30 } }] }, MENU);
  assert.deepEqual(x, {
    name: 'Саб и кола', place: 'Кафе Тест', kind: 'set', unit: 'portion', per: 'portion', kcal: 1230, protein: 45.6, fat: 42.4, carbs: 164,
    options: { items: [{ itemId: 'kt_sub', qty: 1, opts: { choice: MY, preset: 'my' } }, { itemId: 'kt_cola', qty: 500, opts: null }] }, source: 'manual', confidence: 'medium',
  });
  assert.equal(makeSet({ name: 'Т', parts: [{ itemId: 'kt_rough', qty: 1 }, { itemId: 'ld_kiev', qty: 1 }] }, MENU).confidence, 'low');
  const s = item({ id: 's_sub', ...x });
  const back = parseCatalogCsv(catalogToCsv([...MENU, s]));
  assert.deepEqual(back.errors, []);
  const { updatedAt, deleted, ...bare } = s;
  assert.deepEqual(back.rows.at(-1).item, bare);
  assert.equal(planCatalogImport(back, new Map([...MENU, s].map((i) => [i.id, i]))).same.length, MENU.length + 1);
});

test('after the gym: 3 hours from the end, the same accounting day, a finished live workout, not an imported old one', () => {
  const end = at(16, 19);
  const s = { id: 'ss1', date: TODAY, status: 'done', startedAt: end - H, finishedAt: end, deleted: false };
  const gym = (patch, now, o = {}) => afterGym([{ ...s, ...patch }], { now, ...o });
  assert.equal(gym({}, end), true);
  assert.equal(gym({}, end - 1), false);
  assert.equal(gym({}, end + 3 * H), true);
  assert.equal(gym({}, end + 3 * H + 1), false);
  assert.equal(gym({}, end + H + 1, { hours: 1 }), false);
  assert.equal(gym({ status: 'active', finishedAt: null }, end), false);
  assert.equal(gym({ deleted: true }, end), false);
  // «Импортировать» gives an old workout the moment of the import.
  assert.equal(gym({ date: '2026-12-10', startedAt: end, finishedAt: end }, end + MIN), false);
  // Over midnight: dated by its start or by its end; the accounting day goes on till the morning.
  const night = { startedAt: at(16, 23, 30), finishedAt: at(17, 0, 30) };
  assert.equal(gym({ ...night, date: '2026-12-16' }, at(17, 1)), true);
  assert.equal(gym({ ...night, date: '2026-12-17' }, at(17, 1)), true);
  assert.equal(gym({ ...night, date: '2026-12-15' }, at(17, 1)), false);
  // The day start between the end and now.
  const dawn = { date: '2026-12-16', startedAt: at(16, 5), finishedAt: at(16, 6) };
  assert.equal(gym(dawn, at(16, 7) - 1), true);
  assert.equal(gym(dawn, at(16, 7)), false);
  assert.equal(gym(dawn, at(16, 7), { dayStart: 5 }), true);
  assert.equal(afterGym(new Map([['ss1', s]]), { now: end }), true);
  assert.equal(afterGym([], { now: end }), false);
});

test('«после зала»: tagged elements go first in «Частое», in their usual order; no boost without a workout', () => {
  const end = at(16, 19);
  const s = { id: 'ss1', date: TODAY, status: 'done', startedAt: end - H, finishedAt: end };
  const a = item({ id: 'kt_a', name: 'Коктейль', kcal: 100, tags: 'напиток; После  зала' });
  const b = item({ id: 'kt_b', name: 'Бургер', kcal: 500, tags: 'после зала' });
  const water = item({ id: 'kt_w', name: 'Морс', kcal: 40, tags: 'не после зала' });
  assert.equal(gymBoost([s], { now: end + 4 * H }), null);
  const boost = gymBoost([s], { now: end });
  assert.deepEqual([a, b, water].map(boost), [100, 100, 1]);
  // The drink: 60 times at this hour (score 180); the burger once at another hour (score 1 × 100).
  const log = [
    ...Array.from({ length: 60 }, (_, i) => eat(water, end - (1 + (i % 20)) * DAY)),
    eat(b, at(15, 10)), eat(a, end - DAY), eat(a, end - 2 * DAY),
  ];
  const ids = (o) => frequent(log, [a, b, water], { now: end, ...o }).map((r) => r.item.id);
  assert.deepEqual(ids({ boost }), ['kt_a', 'kt_b', 'kt_w']);
  assert.deepEqual(ids({ boost: null }), ['kt_w', 'kt_a', 'kt_b']);
});

const GOAL = targets({ kcalMin: 2400, kcalMax: 2700, proteinMin: 160 });
const DRAFT = { id: 'n:2026-12-16', date: TODAY, status: 'draft', source: 'diary', kcal: 2100, protein: 125, fat: 60, carbs: 200 };
const EVENING = at(16, 20);
const ate = (it, o) => eat(it, NOON - DAY, o);
const top = (o = {}) => topUp({ day: DRAFT, targets: GOAL, log: [ate(LULA), eat(PURE, NOON - 2 * DAY)], items: MENU, now: EVENING, ...o });

test('«Чем добрать»: 35 g of protein to 160 — the kebab closes it, the puree does not', () => {
  const r = top();
  assert.deepEqual(r.gap, { protein: 35 });
  assert.deepEqual(r.options, [{
    row: { item: LULA, presetId: null }, set: null, title: 'Люля-кебаб', place: PLACE, values: { kcal: 300, protein: 31, fat: 18, carbs: 2, count: 1, low: false }, count: 1,
  }]);
});

test('«Чем добрать»: from 18:00 to the day start, only an open day with a goal', () => {
  assert.equal(top({ now: at(16, 17, 59) }), null);
  assert.ok(top({ now: at(16, 18) }));
  assert.ok(top({ now: at(17, 0) }));
  assert.ok(top({ now: at(17, 6, 59) }));
  assert.equal(top({ now: at(17, 7) }), null);
  assert.equal(top({ now: at(17, 5), dayStart: 5 }), null);
  assert.equal(top({ day: null }), null);
  assert.equal(top({ day: { ...DRAFT, status: 'final' } }), null);
  assert.equal(top({ targets: null }), null);
  assert.equal(top({ targets: targets({ fatMin: 60, fatMax: 80 }) }), null);
});

test('«Чем добрать»: a gap is more than 20% of the lower bound; both fields are counted, protein decides', () => {
  const gap = (day, goal = {}) => top({ day: { ...DRAFT, ...day }, targets: targets({ kcalMin: 2400, kcalMax: 3400, proteinMin: 160, ...goal }) })?.gap ?? null;
  assert.equal(gap({ protein: 128 }), null, 'exactly 20%');
  assert.deepEqual(gap({ protein: 127.9 }), { protein: 32 });
  assert.equal(gap({ protein: 125.6 }, { proteinMin: 157 }), null, 'exactly 20% in fractions');
  assert.equal(gap({ protein: 160, kcal: 1920 }), null);
  assert.deepEqual(gap({ protein: 125, kcal: 1919 }), { protein: 35, kcal: 481 });
  // An approximate day: the middle of the range.
  assert.deepEqual(gap({ protein: null, ranges: { protein: [120, 130] } }), { protein: 35 });
  // Unknown protein is not 0 g: no gap is claimed, even when something could close the whole goal.
  const whey = item({ id: 'kt_whey', name: 'Протеин', kcal: 600, protein: 150 });
  const unknown = (kcal) => top({ day: { ...DRAFT, protein: null, kcal }, targets: targets({ kcalMin: 2400, kcalMax: 3400, proteinMin: 160 }), items: [whey], log: [ate(whey)] });
  assert.equal(unknown(2400), null);
  assert.deepEqual(unknown(1900).gap, { kcal: 500 });
});

test('«Чем добрать»: at least 80% of the missing protein, or of the missing kcal when protein is enough', () => {
  const prot = (protein) => item({ id: 'kt_p', name: 'Творог', kcal: 200, protein });
  const has = (it, o = {}) => top({ items: [it], log: [ate(it)], ...o }) !== null;
  assert.equal(has(prot(28)), true);
  assert.equal(has(prot(27.9)), false);
  const kcal = (v) => item({ id: 'kt_k', name: 'Паста', kcal: v, protein: 0 });
  const day = { ...DRAFT, protein: 160, kcal: 1900 };
  assert.equal(has(kcal(400), { day }), true);
  assert.equal(has(kcal(399), { day }), false);
  // Both are missing: kcal alone is not enough.
  assert.equal(has(kcal(400), { day: { ...day, protein: 100 } }), false);
});

test('«Чем добрать»: never over the upper kcal bound; without a kcal goal no bound', () => {
  assert.ok(top({ day: { ...DRAFT, kcal: 2400 } }), '2400 + 300 = 2700');
  assert.equal(top({ day: { ...DRAFT, kcal: 2401 } }), null);
  assert.ok(top({ day: { ...DRAFT, kcal: 5000 }, targets: targets({ proteinMin: 160 }) }));
});

test('«Чем добрать»: only what was eaten in 90 days and can be taken in one tap; presets apart', () => {
  assert.equal(top({ log: [] }), null, 'never eaten');
  assert.ok(top({ log: [eat(LULA, EVENING - 90 * DAY)] }));
  assert.equal(top({ log: [eat(LULA, EVENING - 90 * DAY - 1)] }), null);
  assert.equal(top({ log: [ate(LULA, { deleted: true })] }), null);
  assert.equal(top({ items: [{ ...LULA, archived: true }] }), null);
  const choose = item({ id: 'kt_ch', name: 'Боул', kcal: 400, protein: 35, options: {
    groups: [{ id: 'base', name: 'Основа', type: 'one', min: 1, options: [{ id: 'rice', name: 'Рис' }, { id: 'veg', name: 'Овощи' }] }],
    presets: [{ id: 'r', name: 'С рисом', choice: { base: 'rice' } }],
  } });
  assert.equal(top({ items: [choose], log: [ate(choose, { opts: { choice: { base: 'veg' } } })] }), null, 'needs a choice');
  const r = top({ items: [choose], log: [ate(choose, { presetId: 'r' })] });
  assert.deepEqual(r.options.map((o) => [o.title, o.row.presetId]), [['Боул · С рисом', 'r']]);
  // A drink per 100 ml: its default amount.
  const shake = item({ id: 'kt_sh', name: 'Коктейль', unit: 'ml', per: '100', kcal: 60, protein: 10, defaultQty: 330 });
  assert.equal(top({ items: [shake], log: [ate(shake, { qty: 100 })] }).options[0].values.protein, 33);
});

test('«Чем добрать»: saved sets and sets of the diary; ranked by count, then the latest, then the name; at most 3', () => {
  const day = { ...DRAFT, kcal: 1500, protein: 120 };
  const targetsWide = targets({ kcalMin: 1600, kcalMax: 3000, proteinMin: 160 });
  const eggs = item({ id: 'kt_eggs', name: 'Яйца', place: 'Кафе Тест', kcal: 200, protein: 18 });
  const curd = item({ id: 'kt_curd', name: 'Творог', place: 'Кафе Тест', kcal: 150, protein: 20 });
  const items = [...MENU, eggs, curd];
  const log = [eat(eggs, NOON - 3 * DAY), eat(curd, NOON - 3 * DAY + MIN), eat(eggs, NOON - 2 * DAY), eat(curd, NOON - 2 * DAY)];
  const ask = (o) => topUp({ day, targets: targetsWide, items, log, now: EVENING, ...o });
  const h = ask();
  assert.deepEqual(h.gap, { protein: 40 });
  assert.deepEqual(h.options.map((o) => [o.row, o.set.item, o.title, o.place, o.count, o.values.protein]), [[null, null, 'Яйца + Творог', 'Кафе Тест', 2, 38]]);
  assert.deepEqual(h.options[0].set.parts, [{ itemId: 'kt_eggs', qty: 1, opts: null }, { itemId: 'kt_curd', qty: 1, opts: null }]);
  // Saved: under its name, once; a saved set never eaten, or with a dish gone, is not offered.
  const saved = savedSet('s_br', { name: 'Завтрак', place: 'Дом', parts: h.options[0].set.parts }, items);
  const never = savedSet('s_nv', { name: 'Новое', place: 'Дом', parts: [{ itemId: 'kt_eggs', qty: 3 }, { itemId: 'ld_pure', qty: 1 }] }, items);
  const s = ask({ items: [...items, saved, never] });
  assert.deepEqual(s.options.map((o) => [o.set.item.id, o.title, o.place, o.count, o.set.parts.length]), [['s_br', 'Завтрак', 'Дом', 2, 2]]);
  assert.equal(ask({ items: [...items.filter((i) => i.id !== 'kt_curd'), saved] }), null);

  const p = (id, name) => item({ id, name, kcal: 100, protein: 40 });
  const [a, b, c, d] = [p('kt_1', 'Б'), p('kt_2', 'А'), p('kt_3', 'В'), p('kt_4', 'Г')];
  const l2 = [eat(d, NOON - 5 * DAY), eat(d, NOON - 6 * DAY), eat(c, NOON - DAY), eat(a, NOON - 2 * DAY), eat(b, NOON - 2 * DAY)];
  assert.deepEqual(ask({ items: [a, b, c, d], log: l2 }).options.map((o) => o.title), ['Г', 'В', 'А']);
  assert.equal(ask({ items: [a, b, c, d], log: l2, limit: 10 }).options.length, 4);
});

const applied = (items, r) => items.set(r.item.id, { ...r.item, updatedAt: 1, deleted: false });

test('ChatGPT inbox: a live element that holds the id keeps it — the new dish gets _2, _3; a deleted one gives its id back; a set is never matched', () => {
  const entry = normalizeFoodInbox(inbox()).entry;
  const id = inboxId(entry.name, entry.place);
  const items = new Map();
  applied(items, applyFoodInbox(items, entry));
  // Renamed, it keeps its id: the old name from ChatGPT is another dish.
  items.set(id, { ...items.get(id), name: 'Сырники большие' });
  const second = applyFoodInbox(items, entry);
  assert.deepEqual([second.action, second.item.id], ['create', `${id}_2`]);
  applied(items, second);
  items.set(`${id}_2`, { ...items.get(`${id}_2`), name: 'Сырники маленькие', archived: true });
  const third = applyFoodInbox(items, entry);
  assert.deepEqual([third.action, third.item.id], ['create', `${id}_3`], 'an archived element is live too');
  // The first deleted: its id is free again.
  items.set(id, { ...items.get(id), deleted: true });
  const again = applyFoodInbox(items, entry);
  assert.deepEqual([again.action, again.item.id], ['create', id]);
  assert.equal(items.get(`${id}_2`).name, 'Сырники маленькие');

  const lunch = { id: 'u_obed', name: 'Обед', place: 'Дом', kind: 'set', unit: 'portion', portion: null, per: 'portion', kcal: 900, options: { items: [{ itemId: 'kt_sub', qty: 1, opts: null }] }, updatedAt: 1, deleted: false };
  const r = applyFoodInbox([lunch], normalizeFoodInbox(inbox({ name: 'Обед' })).entry);
  assert.deepEqual([r.action, r.item.kind, r.item.id], ['create', 'home', inboxId('Обед', 'Дом')]);
});

const BLOCK = `Блюдо: Гречка с курицей
Место: Дом
Порция: 350 г
Ккал: 520 · Белки: 38 · Жиры: 14 · Углеводы: 58
Комментарий: 200 г гречки, 150 г грудки, 10 г масла`;
const parseOne = (text) => {
  const list = parseFoodBlock(text);
  assert.equal(list.length, 1, text);
  return list[0].input;
};

test('a pasted dish: the documented block, the order of lines, case and synonyms, separators, markdown around it', () => {
  const input = { name: 'Гречка с курицей', place: 'Дом', unit: 'portion', portion: '350', per: 'portion', kcal: '520', protein_g: '38', fat_g: '14', carbs_g: '58', comment: '200 г гречки, 150 г грудки, 10 г масла' };
  assert.deepEqual(parseFoodBlock(BLOCK), [{ line: 1, name: 'Гречка с курицей', input }]);
  assert.deepEqual(parseOne(BLOCK.split('\n').reverse().join('\r\n')), input, 'any order, CRLF');
  for (const line of ['б: 38; Ж: 14 | у: 58, калории: 520', 'КАЛОРИИ = 520 ккал, Белки, г: 38 г, Жиры (г): 14 г., УГЛЕВОДЫ:58 гр', 'Ккал: 520 · Клетчатка: 5 · Белки: 38 · Жиры: 14 · Вода: 100 г · Углеводы: 58']) {
    assert.deepEqual(parseOne(BLOCK.replace(/Ккал.*/, line)), input, line);
  }
  const md = '```\n\n### **Название:** Гречка с курицей\n\n- **место**: Дом\n* Порция: **350 г**\n1. **Ккал:** 520 · **Белки:** 38 · **Жиры:** 14 · **Углеводы:** 58\n\n**Комментарий: 200 г гречки, 150 г грудки, 10 г масла**\n```\nПо БЖУ 510 ккал, сходится.';
  assert.deepEqual(parseOne(md), input);
  assert.deepEqual(parseOne('Блюдо: Суп; соус · соль, перец: много · Место: Кафе «Тест»').name, 'Суп; соус · соль, перец: много', 'only a known key ends a name');
  assert.equal(parseOne(`${BLOCK}, соус: 5 г · Белки: 99; Место: Кафе`).comment, '200 г гречки, 150 г грудки, 10 г масла, соус: 5 г · Белки: 99; Место: Кафе', 'a comment is taken whole');
  assert.equal(parseOne(`${BLOCK}\nБлюд: 2\nКкал: 999`).kcal, '520', 'the first value counts');
  assert.deepEqual(parseFoodBlock(''), []);
  assert.deepEqual(parseFoodBlock('Ккал: 520 · Белки: 38'), []);
});

test('a pasted dish: the portion and «На: 100…» give the unit; only units are cut off the numbers', () => {
  const unit = (lines) => {
    const x = parseOne(`Блюдо: Тест\n${lines}`);
    return [x.unit, x.portion, x.per];
  };
  assert.deepEqual(unit('Порция: 330 мл'), ['ml', '330', 'portion']);
  assert.deepEqual(unit('Порция: 350'), ['portion', '350', 'portion']);
  assert.deepEqual(unit('Порция: 6 шт.'), ['pcs', '6', 'portion']);
  assert.deepEqual(unit('Место: Дом'), ['portion', '', 'portion']);
  assert.deepEqual(unit('На: порцию\nПорция: 350 грамм'), ['portion', '350', 'portion']);
  assert.deepEqual(unit('На: 100 г\nПорция: 250 г'), ['g', '250', '100']);
  assert.deepEqual(unit('Порция: 500 мл\nНа: 100мл'), ['ml', '500', '100']);
  assert.deepEqual(unit('На: на 100 г'), ['g', '', '100']);
  assert.deepEqual(unit('На: 100\nПорция: 500 мл'), ['ml', '500', '100']);
  const errors = (line, from = /Ккал.*/) => normalizeFoodInbox(parseOne(BLOCK.replace(from, line))).errors;
  const macros = '· Белки: 38 · Жиры: 14 · Углеводы: 58';
  assert.equal(normalizeFoodInbox(parseOne(BLOCK.replace(/Ккал.*/, 'Ккал: 520,5 ккал · Белки: 38,5 г · Жиры: 14 г · Углеводы: 58'))).entry.protein, 38.5);
  assert.deepEqual(errors(`Ккал: ~520 ${macros}`), ['калории: не число']);
  assert.deepEqual(errors(`Ккал: 500-550 ккал ${macros}`), ['калории: не число']);
  assert.deepEqual(errors(`Ккал: 2200 кДж ${macros}`), ['калории: не число']);
  assert.deepEqual(errors(`Ккал на 100 г: 150 ${macros}`), ['калории: нет значения'], 'values for another amount are not taken as the portion’s');
  assert.deepEqual(errors('Порция: 0,35 кг', /Порция.*/), ['порция: не число']);
  assert.deepEqual(errors('Порция: 6 шт\nНа: 100 г', /Порция.*/), ['порция: не число'], 'six pieces are not six grams');
  assert.deepEqual(errors('На: 100', /Порция.*/), ['на 100: только для ml или g']);
  assert.deepEqual(errors('На: 350 г', /Порция.*/), ['на: portion или 100']);
});

test('a pasted dish: values under «На 100 г:» and «На порцию:» are told apart, never 100 g taken for the portion', () => {
  const lines = (kcal, p, f, c) => `Ккал: ${kcal} · Белки: ${p} · Жиры: ${f} · Углеводы: ${c}`;
  const per100 = lines(150, 8, 6, 16);
  const whole = lines(525, 28, 21, 56);
  const got = (text) => {
    const x = parseOne(`Блюдо: Плов\nПорция: 350 г\n${text}`);
    return [x.per, x.unit, x.portion, x.kcal, x.protein_g, x.fat_g, x.carbs_g];
  };
  const PORTION = ['portion', 'portion', '350', '525', '28', '21', '56'];
  const HUNDRED = ['100', 'g', '350', '150', '8', '6', '16'];
  assert.deepEqual(got(`На 100 г:\n${per100}\n\nНа порцию (350 г):\n${whole}`), PORTION);
  assert.deepEqual(got(`**На порцию:**\n${whole}\n**На 100 г:**\n${per100}`), PORTION);
  assert.deepEqual(got(`${whole}\nНа 100 г:\n${per100}`), PORTION, 'the first values are of the portion');
  for (const head of ['На 100 г:', 'КБЖУ на 100 г:', '**КБЖУ (на 100 грамм)**', '- Пищевая ценность на 100г', 'Порция 350 г, значения на 100 г']) assert.deepEqual(got(`${head}\n${per100}`), HUNDRED, head);
  assert.deepEqual(got(`На 100 г: ${per100}`), HUNDRED, 'in one line');
  assert.deepEqual(got(`На 100 г: ${per100}\nНа порцию: ${whole}`), PORTION);
  const two = parseFoodBlock(`Блюдо: Морс\nНа 100 мл:\n${lines(45, 0, 0, 11)}\n\nБлюдо: Плов\n${whole}`);
  assert.deepEqual(two.map((b) => [b.input.per, b.input.unit, b.input.kcal]), [['100', 'ml', '45'], ['portion', 'portion', '525']], 'the next dish starts anew');
  assert.equal(parseOne(`${BLOCK}, рис на 100 г воды`).per, 'portion', 'a comment says nothing about the values');
});

test('a pasted dish: a comment written as a list under «Комментарий:» is kept', () => {
  const note = (text) => parseOne(`${BLOCK.replace(/\nКомментарий.*/, '')}\n${text}`).comment;
  assert.equal(note('Комментарий:\n- рис 200 г\n- масло: 10 г\n* соус на порцию 20 г\n\nЕсли нужно, пересчитаю.'), 'рис 200 г, масло: 10 г, соус на порцию 20 г');
  assert.equal(note('**Комментарий:**\n\n1. рис 200 г\n2) масло 10 г'), 'рис 200 г, масло 10 г');
  assert.equal(note('Комментарий:'), '');
  const list = parseFoodBlock('Блюдо: Плов\nКомментарий:\n- рис\nПорция: 300 г\nКкал: 100\nБлюдо: Суп\nКкал: 50');
  assert.deepEqual(list.map((b) => [b.name, b.input.comment, b.input.portion, b.input.kcal]), [['Плов', 'рис', '300', '100'], ['Суп', '', '', '50']]);
});

test('several pasted dishes: each starts at «Блюдо»; «Место» above the dish belongs to it', () => {
  const list = parseFoodBlock(`${BLOCK}\n\n---\nБлюдо: Морс\nНа: 100 мл\nКкал: 45 · Б: 0 · Ж: 0 · У: 11`);
  assert.deepEqual(list.map((b) => [b.line, b.name, b.input.place, b.input.unit, b.input.comment]), [[1, 'Гречка с курицей', 'Дом', 'portion', '200 г гречки, 150 г грудки, 10 г масла'], [8, 'Морс', '', 'ml', '']]);
  const above = parseFoodBlock('Место: Кафе А\nБлюдо: Суп\nКкал: 100\n\nМесто: Кафе Б\nБлюдо: Рагу\nПорция: 300 г\nКкал: 200');
  assert.deepEqual(above.map((b) => [b.name, b.input.place, b.input.portion, b.input.kcal]), [['Суп', 'Кафе А', '', '100'], ['Рагу', 'Кафе Б', '300', '200']]);
  const two = (t) => parseFoodBlock(t).map((b) => [b.name, b.input.place, b.input.kcal]);
  assert.deepEqual(two('Блюдо: Суп\nКкал: 100\n\nМесто: Кафе Б\nБлюдо: Рагу\nКкал: 200'), [['Суп', '', '100'], ['Рагу', 'Кафе Б', '200']], 'the first dish has no place of its own');
  assert.deepEqual(two('Место: Кафе А\nБлюдо: Суп\nКкал: 100\nМесто: Кафе Б\nБлюдо: Рагу\nКкал: 200'), [['Суп', 'Кафе А', '100'], ['Рагу', 'Кафе Б', '200']], 'no empty line between');
  // Empty lines inside a dish, none before the next one.
  assert.deepEqual(two('Блюдо: Суп\n\nМесто: Кафе А\n\nКкал: 100\nБлюдо: Рагу\nКкал: 200'), [['Суп', 'Кафе А', '100'], ['Рагу', '', '200']]);
  assert.deepEqual(two('Блюдо: Суп\nКкал: 100\nМесто: Кафе А\nБлюдо: Рагу\nКкал: 200'), [['Суп', 'Кафе А', '100'], ['Рагу', '', '200']], 'the last line of the first dish');
  assert.deepEqual(two('Блюдо: Суп\n\nМесто: Кафе А\nКкал: 100\n\nБлюдо: Рагу\nКкал: 200'), [['Суп', 'Кафе А', '100'], ['Рагу', '', '200']]);
  assert.deepEqual(two('Место: Кафе А\n\nБлюдо: Суп\n\nКкал: 100\n\nБлюдо: Рагу\n\nКкал: 200\n'), [['Суп', 'Кафе А', '100'], ['Рагу', '', '200']]);
});

test('the plan of a paste: created, updated with what it was, the same, refused; the same dish twice; no «Блюдо»', () => {
  const cur = item({ id: 'u_syrniki', name: 'сырники теплые', place: 'дом', kind: 'dish', kcal: 380, protein: 20, fat: 15, carbs: 41 });
  const same = { ...item({ id: 'h_mors', name: 'Морс', place: 'Дом', kind: 'home', unit: 'ml', per: '100', kcal: 45, protein: 0, fat: 0, carbs: 11, source: 'chatgpt', confidence: 'low' }) };
  const items = new Map([[cur.id, cur], [same.id, same]]);
  const text = [
    BLOCK,
    'Блюдо: Сырники тёплые\nКкал: 420 · Б: 24 · Ж: 18 · У: 40',
    'Блюдо: Морс\nНа: 100 мл\nКкал: 45 · Б: 0 · Ж: 0 · У: 11',
    'Блюдо: Суп\nМесто: Кафе\nКкал: 900 · Б: 38 · Ж: 14 · У: 58',
    BLOCK.replace('Ккал: 520', 'Ккал: 530'),
    BLOCK.replace('Ккал: 520', 'Ккал: 530'),
  ].join('\n\n');
  const plan = planFoodPaste(text, items);
  assert.deepEqual(plan.rows.map((r) => [r.name, r.place, r.action, r.before?.kcal ?? null, r.item?.kcal ?? null]), [
    ['Гречка с курицей', 'Дом', 'create', null, 520],
    ['Сырники тёплые', 'Дом', 'update', 380, 420],
    ['Морс', 'Дом', 'same', 45, 45],
    ['Суп', 'Кафе', 'reject', null, null],
    ['Гречка с курицей', 'Дом', 'update', 520, 530],
    ['Гречка с курицей', 'Дом', 'same', 530, 530],
  ]);
  assert.deepEqual(plan.rows[3].errors, ['ккал не сходятся с БЖУ (по БЖУ ≈510 ккал)']);
  assert.deepEqual(plan.items.map((i) => [i.id, i.kcal]), [[inboxId('Гречка с курицей', 'Дом'), 530], ['u_syrniki', 420]]);
  assert.deepEqual([items.size, items.get('u_syrniki').kcal], [2, 380], 'the catalog itself is not touched');
  // Changed and changed back: nothing to write.
  const back = 'Блюдо: Морс\nНа: 100 мл\nКкал: 45 · Б: 0 · Ж: 0 · У: 11';
  assert.deepEqual(planFoodPaste(`${back.replace('45', '46')}\n${back}`, items).items, []);

  assert.deepEqual(planFoodPaste(' \n', items), { rows: [], items: [] });
  const none = (t) => planFoodPaste(t, items).rows.map((r) => [r.action, r.errors]);
  assert.deepEqual(none('Гречка 520 ккал'), [['reject', ['нет строки «Блюдо: …»']]]);
  assert.deepEqual(none('**Дата:** 2026-12-16\nКкал: 3250 · Белки: 160'), [['reject', ['нет строки «Блюдо: …»', 'итог дня вставляется в «Питание → Вставить из ChatGPT»']]]);
  assert.deepEqual(planFoodPaste('Блюдо:\nКкал: 100 · Б: 5 · Ж: 5 · У: 9', items).rows[0].errors, ['название: нет значения']);
});

// The food diary through the real Code.gs (API 7): catalog elements and eaten entries pushed and
// pulled (resends, newer and older versions, a second phone, big options), 570 elements in batches,
// what the sheet refuses, a day summed from the diary (source 'diary') on API 7 and on the API 6 script,
// a CSV pasted into App_FoodCatalog (onEdit stamps it with one write per column, and otherwise does
// what it did; its words read as the app's CSV import reads them), and ChatGPT's rows in
// App_FoodInbox. Invented dishes and places only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createGas } from '../helpers/fake-gas.js';
import { fnv1a } from '../../app/js/lib/nutrition.js';
import { normText, inboxId, normalizeFoodInbox, applyFoodInbox, normalizeItem, planFoodPaste, INBOX_ACTION } from '../../app/js/lib/food.js';
import { createStore } from '../../app/js/data/store.js';
import { memoryAdapter } from '../../app/js/data/db.js';
import { createSync } from '../../app/js/data/sync.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const API6 = fs.readFileSync(path.join(ROOT, 'tests/fixtures/apps-script/Code.api6.gs'), 'utf8');
const LEGACY = { Дневник: [['Дата', 'Упражнение'], ['16.10.2026', 'Жим']] };

const CATALOG_HEAD = ['id', 'name', 'place', 'kind', 'unit', 'portion', 'per', 'kcal', 'protein', 'fat', 'carbs', 'defaultQty', 'options', 'source', 'confidence', 'note', 'tags', 'archived', 'updated_at', 'deleted', '_srv'];
const LOG_HEAD = ['date', 'time', 'place', 'name', 'qty', 'unit', 'kcal', 'protein_g', 'fat_g', 'carbs_g', 'opts', 'item_id', 'at', 'id', 'updated_at', 'deleted', '_srv'];
const INBOX_HEAD = ['name', 'place', 'unit', 'portion', 'per', 'kcal', 'protein_g', 'fat_g', 'carbs_g', 'comment', 'written_at', 'result', 'processed_at'];
const T0 = Date.UTC(2026, 11, 10, 9, 0);

function setup(code) {
  const gas = createGas({ legacy: LEGACY, ...(code ? { code } : {}) });
  const token = gas.call('setup');
  return { gas, token, sync: (push = {}, since = 0) => gas.post({ action: 'sync', token, since, push }) };
}
function rows(gas, name) {
  const sh = gas.sheet(name);
  if (!sh) return [];
  const [head, ...data] = sh.rows();
  return data.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}
const byId = (list) => new Map(list.map((r) => [r.id, r]));

const OPTIONS = {
  groups: [
    { id: 'size', name: 'Размер', type: 'one', min: 1, max: 1, scale: true, options: [
      { id: '15', name: '15 см', kcal: null, protein: null, fat: null, carbs: null, default: true, eaten: false, factor: 1 },
      { id: '30', name: '30 см', kcal: null, protein: null, fat: null, carbs: null, default: false, eaten: false, factor: 2 },
    ] },
    { id: 'sauce', name: 'Соус', type: 'many', min: 0, max: 3, scale: false, options: [
      { id: 'ranch', name: 'Тестовый ранч', kcal: 58, protein: 1, fat: 5.9, carbs: 0.7, default: true, eaten: true },
      { id: 'mustard', name: 'Тестовый горчичный', kcal: 29, protein: 0.3, fat: 1.9, carbs: 2.7, default: false, eaten: true },
    ] },
  ],
  presets: [{ id: 'my', name: 'Мой', choice: { size: '30', sauce: ['ranch', 'mustard'] } }],
};
// About 10 KB of options: many synthetic toppings.
function bigOptions() {
  const extra = { id: 'extra', name: 'Добавки', type: 'many', min: 0, max: null, scale: false, options: [] };
  for (let i = 0; JSON.stringify({ ...OPTIONS, groups: [...OPTIONS.groups, extra] }).length < 10000; i++) {
    extra.options.push({ id: `x${i}`, name: `Тестовая добавка ${i}`, kcal: 10 + i, protein: 0.5, fat: 0.4, carbs: 1.1, default: false, eaten: i % 2 === 0 });
  }
  return { ...OPTIONS, groups: [...OPTIONS.groups, extra] };
}
function item(over = {}) {
  return {
    id: 'kafe_bulka_shnitsel', name: 'Шницель «Тестовый»', place: 'Кафе «Булка»', kind: 'dish', unit: 'portion', portion: 280, per: 'portion',
    kcal: 540, protein: 32.5, fat: 28, carbs: 36.4, defaultQty: null, options: null, source: 'restaurant', confidence: 'high',
    note: '', tags: 'обед; после зала', archived: false, updatedAt: T0, deleted: false, ...over,
  };
}
function entry(over = {}) {
  return {
    id: 'fl_test1', date: '2026-12-10', time: '13:05', at: T0 + 4 * 3600000, itemId: 'kafe_bulka_shnitsel', name: 'Шницель «Тестовый» · Мой',
    place: 'Кафе «Булка»', unit: 'portion', qty: 1.5, opts: { choice: { size: '30', sauce: ['ranch'] }, eaten: { ranch: 50 }, pct: 75, preset: 'my' },
    kcal: 812, protein: 48.8, fat: 42.1, carbs: 54.6, updatedAt: T0 + 4 * 3600000, deleted: false, ...over,
  };
}

test('catalog elements and diary entries: columns in the documented order, resends change nothing, newer wins, a second phone gets every field', () => {
  const { gas, sync } = setup();
  assert.deepEqual(gas.sheet('App_FoodCatalog').rows()[0], CATALOG_HEAD);
  assert.deepEqual(gas.sheet('App_FoodLog').rows()[0], LOG_HEAD);
  const a = item();
  const drink = item({ id: 'kafe_bulka_mors', name: 'Морс тестовый', kind: 'drink', unit: 'ml', portion: 500, per: '100', kcal: 41, protein: 0.1, fat: null, carbs: 10.2, defaultQty: 500, options: bigOptions(), tags: '' });
  assert.ok(JSON.stringify(drink.options).length >= 10000);
  const e = entry();
  let res = sync({ foodItems: [a, drink], foodLog: [e] });
  assert.equal(res.api, 7);
  assert.deepEqual([res.ack.foodItems, res.ack.foodLog, res.rejected], [2, 1, []]);
  assert.deepEqual(res.pull.foodItems, []); // the phone already has what it sent
  let cat = rows(gas, 'App_FoodCatalog');
  assert.equal(cat.length, 2);
  const r = byId(cat).get(a.id);
  assert.deepEqual(CATALOG_HEAD.slice(0, 18).map((h) => r[h]), ['kafe_bulka_shnitsel', 'Шницель «Тестовый»', 'Кафе «Булка»', 'dish', 'portion', 280, 'portion', 540, 32.5, 28, 36.4, '', '', 'restaurant', 'high', '', 'обед; после зала', false]);
  assert.deepEqual([r.updated_at, r.deleted, r._srv > 0], [T0, false, true]);
  const d = byId(cat).get(drink.id);
  assert.deepEqual([d.per, d.unit, d.fat, d.defaultQty], ['100', 'ml', '', 500]);
  assert.deepEqual(JSON.parse(d.options), drink.options);
  const log = rows(gas, 'App_FoodLog');
  assert.equal(log.length, 1);
  assert.deepEqual(LOG_HEAD.slice(0, 14).map((h) => log[0][h]), ['2026-12-10', '13:05', 'Кафе «Булка»', 'Шницель «Тестовый» · Мой', 1.5, 'portion', 812, 48.8, 42.1, 54.6, JSON.stringify(e.opts), 'kafe_bulka_shnitsel', e.at, 'fl_test1']);

  // The same request again (a lost answer): no new rows, nothing rewritten.
  const before = JSON.stringify([gas.sheet('App_FoodCatalog').rows(), gas.sheet('App_FoodLog').rows()]);
  res = sync({ foodItems: [a, drink], foodLog: [e] });
  assert.deepEqual([res.ack.foodItems, res.ack.foodLog, res.rejected], [2, 1, []]);
  assert.equal(JSON.stringify([gas.sheet('App_FoodCatalog').rows(), gas.sheet('App_FoodLog').rows()]), before);
  // A newer version updates the same row; an older one is ignored.
  sync({ foodItems: [{ ...a, kcal: 560, archived: true, updatedAt: T0 + 1000 }], foodLog: [{ ...e, qty: 2, kcal: 1083, updatedAt: e.updatedAt + 1000 }] });
  sync({ foodItems: [{ ...a, kcal: 999, updatedAt: T0 + 500 }], foodLog: [{ ...e, qty: 9, updatedAt: e.updatedAt + 500 }] });
  cat = rows(gas, 'App_FoodCatalog');
  assert.equal(cat.length, 2);
  assert.deepEqual([byId(cat).get(a.id).kcal, byId(cat).get(a.id).archived, byId(cat).get(a.id).updated_at], [560, true, T0 + 1000]);
  assert.deepEqual(rows(gas, 'App_FoodLog').map((x) => [x.qty, x.kcal]), [[2, 1083]]);

  // A second phone (from the start) gets every field as it was sent.
  res = sync({}, 0);
  assert.deepEqual(byId(res.pull.foodItems).get(drink.id), drink);
  assert.deepEqual(byId(res.pull.foodItems).get(a.id), { ...a, kcal: 560, archived: true, updatedAt: T0 + 1000 });
  assert.deepEqual(res.pull.foodLog, [{ ...e, qty: 2, kcal: 1083, updatedAt: e.updatedAt + 1000 }]);
  // Nothing else of the sheet moved.
  assert.deepEqual(gas.sheet('Дневник').rows(), LEGACY.Дневник);
});

test('570 catalog elements in batches of 200 (one resent): 570 rows, each id once, all of them reach a new phone', () => {
  const { gas, sync } = setup();
  const all = Array.from({ length: 570 }, (_, i) => item({
    id: `t_${String(i).padStart(3, '0')}`, name: `Тестовое блюдо ${i}`, place: `Тест-кафе ${i % 7}`, kcal: 100 + i, protein: 10, fat: 5, carbs: 20, tags: '', updatedAt: T0 + i,
  }));
  for (const batch of [all.slice(0, 200), all.slice(200, 400), all.slice(400), all.slice(150, 350)]) {
    const res = sync({ foodItems: batch });
    assert.deepEqual([res.ack.foodItems, res.rejected], [batch.length, []]);
  }
  const cat = rows(gas, 'App_FoodCatalog');
  assert.equal(cat.length, 570);
  assert.equal(new Set(cat.map((r) => r.id)).size, 570);
  assert.equal(cat[569].kcal, 669);
  const res = sync({}, 0);
  assert.equal(res.pull.foodItems.length, 570);
  assert.deepEqual(res.pull.foodItems[123], all[123]);
});

test('the sheet refuses what is not a catalog element or a diary entry; a deleted element needs no values', () => {
  const { gas, sync } = setup();
  const ok = item({ id: 'ok' });
  const huge = { groups: [{ id: 'g', name: 'Тест', type: 'many', min: 0, max: null, scale: false, options: Array.from({ length: 700 }, (_, i) => ({ id: `o${i}`, name: `Тестовый вариант номер ${i} с длинным названием`, kcal: i })) }], presets: [] };
  assert.ok(JSON.stringify(huge).length > 45000);
  const items = [
    ok,
    item({ id: 'pizza', kind: 'pizza' }),
    item({ id: 'per100', unit: 'portion', per: '100' }),
    item({ id: 'kcal6000', kcal: 6000 }),
    item({ id: 'nokcal', kcal: null }),
    item({ id: 'noname', name: '  ' }),
    item({ id: 'protein', protein: 501 }),
    item({ id: 'portion', portion: 5001 }),
    item({ id: 'source', source: 'friend' }),
    item({ id: 'conf', confidence: 'sure' }),
    item({ id: 'huge', options: huge }),
    item({ id: 'bad id!' }),
    // Deleted: only what it is matters.
    item({ id: 'gone', name: '', kcal: null, deleted: true }),
    // per 100 with grams, an array of options is no options (dropped, not refused).
    item({ id: 'grams', unit: 'g', per: 100, options: [1, 2] }),
  ];
  const e = entry({ id: 'fl_ok' });
  const log = [
    e,
    entry({ id: 'fl_nodate', date: null }),
    entry({ id: 'fl_baddate', date: '10.12.2026' }),
    entry({ id: 'fl_noat', at: null }),
    entry({ id: 'fl_noitem', itemId: '' }),
    entry({ id: 'fl_qty0', qty: 0 }),
    entry({ id: 'fl_kcal', kcal: 20001 }),
    entry({ id: 'fl_fat', fat: 2001 }),
    entry({ id: 'fl_gone', qty: 0, deleted: true }),
  ];
  const res = sync({ foodItems: items, foodLog: log });
  assert.deepEqual(res.rejected, [
    ...['pizza', 'per100', 'kcal6000', 'nokcal', 'noname', 'protein', 'portion', 'source', 'conf', 'huge', 'bad id!'].map((id) => ({ entity: 'foodItems', id })),
    ...['fl_nodate', 'fl_baddate', 'fl_noat', 'fl_noitem', 'fl_qty0', 'fl_kcal', 'fl_fat'].map((id) => ({ entity: 'foodLog', id })),
  ]);
  assert.deepEqual([res.ack.foodItems, res.ack.foodLog], [3, 2]);
  assert.deepEqual(rows(gas, 'App_FoodCatalog').map((r) => r.id), ['ok', 'gone', 'grams']);
  assert.deepEqual(rows(gas, 'App_FoodCatalog').map((r) => [r.per, r.options]), [['portion', ''], ['portion', ''], ['100', '']]);
  assert.deepEqual(rows(gas, 'App_FoodLog').map((r) => r.id), ['fl_ok', 'fl_gone']);
});

test('a day summed from the diary (source diary): API 7 takes it; the API 6 script refuses it and knows no food (the app keeps them)', () => {
  const day = { id: 'n:2026-12-10', date: '2026-12-10', kcal: 2410, protein: 151.2, fat: 80.4, carbs: 270.5, ranges: null, approx: false, status: 'draft', source: 'diary', comment: '', extRev: null, prev: null, batch: null, updatedAt: T0, deleted: false };
  const now = setup();
  let res = now.sync({ nutrition: [day], foodItems: [item()], foodLog: [entry()] });
  assert.deepEqual([res.ack.nutrition, res.rejected], [1, []]);
  assert.deepEqual(rows(now.gas, 'App_Nutrition').map((r) => [r.date, r.kcal, r.status, r.source]), [['2026-12-10', 2410, 'draft', 'diary']]);
  assert.deepEqual(now.sync({}, 0).pull.nutrition, [{ ...day, extRev: '', batch: '' }]);

  const old = setup(API6);
  res = old.sync({ nutrition: [day], foodItems: [item()], foodLog: [entry()] });
  assert.equal(res.api, 6);
  assert.deepEqual(res.rejected, [{ entity: 'nutrition', id: 'n:2026-12-10' }]);
  assert.equal(res.ack.nutrition, 0);
  assert.equal('foodItems' in res.ack || 'foodLog' in res.ack, false);
  assert.deepEqual(rows(old.gas, 'App_Nutrition'), []);
  assert.equal(old.gas.sheet('App_FoodCatalog'), null);
  // The owner updates the script: the same request goes through.
  old.gas.redeploy();
  res = old.sync({ nutrition: [day], foodItems: [item()], foodLog: [entry()] });
  assert.deepEqual([res.api, res.rejected, res.ack.nutrition, res.ack.foodItems, res.ack.foodLog], [7, [], 1, 1, 1]);
});

// A CSV of the owner pasted under the header: the 18 columns up to `archived`, cells as text.
function csvRows(n) {
  return Array.from({ length: n }, (_, i) => [
    `csv_${i}`, `Блюдо из таблицы ${i}`, i % 3 ? 'Кафе «Тест»' : '', i % 5 ? 'dish' : 'drink', i % 5 ? 'portion' : 'ml', i % 5 ? '250' : '330', i % 5 ? 'portion' : '100',
    String(200 + i), '12,5', '8.4', '20', '', i === 7 ? JSON.stringify(OPTIONS) : '', 'restaurant', 'medium', i === 3 ? '=не формула' : '', 'тест', i === 9 ? 'TRUE' : 'FALSE',
  ]);
}

test('a CSV pasted under the header of App_FoodCatalog: every row gets a version with one write per column, and reaches a phone', () => {
  const { gas, sync } = setup();
  const sh = gas.sheet('App_FoodCatalog');
  // Number cells are plain text: a pasted «18.4» would otherwise turn into a date in a Russian sheet.
  assert.deepEqual(['portion', 'kcal', 'protein', 'defaultQty', 'options', 'per'].map((h) => sh.formats.get(`2,${CATALOG_HEAD.indexOf(h) + 1}`)), ['@', '@', '@', '@', '@', '@']);
  assert.equal(sh.formats.get(`2,${CATALOG_HEAD.indexOf('updated_at') + 1}`), '0');
  const phone = sync();
  const lastSrv = Number(gas.props.get('LAST_SRV'));

  sh.getRange(2, 1, 600, 18).setValues(csvRows(600));
  const calls = [];
  const getRange = sh.getRange.bind(sh);
  sh.getRange = (...args) => {
    calls.push(args);
    return getRange(...args);
  };
  gas.ctx.onEdit({ range: getRange(2, 1, 600, 18) });
  sh.getRange = getRange;
  // The header, then one block read and written for updated_at, one block written for _srv.
  assert.ok(calls.length <= 4, JSON.stringify(calls));
  const cat = rows(gas, 'App_FoodCatalog');
  assert.equal(cat.length, 600);
  assert.ok(cat.every((r) => r.updated_at > 0));
  assert.ok(cat[0]._srv > lastSrv);
  assert.deepEqual(cat.map((r) => r._srv), Array.from({ length: 600 }, (_, i) => cat[0]._srv + i));
  assert.equal(Number(gas.props.get('LAST_SRV')), cat[0]._srv + 600);

  // The phone that synced before the paste gets all of it on its next sync.
  const res = sync({}, phone.cursor);
  assert.equal(res.pull.foodItems.length, 600);
  const got = byId(res.pull.foodItems);
  assert.deepEqual(got.get('csv_1'), { id: 'csv_1', name: 'Блюдо из таблицы 1', place: 'Кафе «Тест»', kind: 'dish', unit: 'portion', portion: 250, per: 'portion', kcal: 201, protein: 12.5, fat: 8.4, carbs: 20, defaultQty: null, options: null, source: 'restaurant', confidence: 'medium', note: '', tags: 'тест', archived: false, updatedAt: cat[1].updated_at, deleted: false });
  assert.deepEqual([got.get('csv_5').unit, got.get('csv_5').per, got.get('csv_5').portion, got.get('csv_3').place, got.get('csv_7').options, got.get('csv_9').archived], ['ml', '100', 330, '', OPTIONS, true]);
  assert.equal(got.get('csv_3').note, '=не формула');
  assert.equal(sh.formulas.length, 0);
});

// The API 6 onEdit and the current one on the same edits, with the script's clock stopped: the same cells.
test('onEdit does what it did before for every kind of edit, only in fewer writes', () => {
  const sets = Array.from({ length: 5 }, (_, i) => ({ id: `st${i}`, date: '2026-12-0' + (i + 1), cycle: 1, week: 1, day: 1, exercise: 'Тестовый жим', setNo: i + 1, weight: 50 + i, reps: 8 + i, rir: 2, drop: false, pain: false, technique: false, note: '', seriesKey: 'test-press', sessionId: 'ss1', slotId: 'sl1', createdAt: T0, updatedAt: i === 2 ? 9e12 : T0 + i, deleted: false }));
  const run = (code) => {
    const s = setup(code);
    vm.runInContext('Date.now = function () { return 1797000000000; };', s.gas.ctx);
    s.sync({ sets });
    const sh = s.gas.sheet('App_Sets');
    const head = sh.rows()[0];
    s.gas.edit('App_Sets', 2, head.indexOf('note') + 1, 'правка');
    sh.getRange(3, 1, 3, 4).setValues([['2026-12-11', 1, 1, 2], ['2026-12-12', 1, 1, 2], ['2026-12-13', 1, 1, 2]]);
    s.gas.ctx.onEdit({ range: sh.getRange(3, 1, 3, 4) }); // a block; row 4 has a version from a clock far ahead
    s.gas.edit('App_Sets', 6, head.indexOf('updated_at') + 1, 5); // the versions themselves: left alone
    s.gas.edit('App_Sets', 6, head.indexOf('_srv') + 1, 7);
    s.gas.edit('App_Sets', 1, 1, 'date'); // the header
    s.gas.edit('Дневник', 2, 2, 'Присед'); // an old tab
    s.gas.ctx.onEdit({});
    return { sheets: s.gas.spreadsheet.getSheets().filter((x) => x.getName() !== 'App_Summary').map((x) => [x.getName(), x.rows()]), lastSrv: s.gas.props.get('LAST_SRV') };
  };
  const before = run(API6);
  const now = run();
  const names = before.sheets.map((x) => x[0]);
  assert.deepEqual(now.sheets.filter((x) => names.includes(x[0])), before.sheets);
  assert.equal(now.lastSrv, before.lastSrv);
  const sets6 = Object.fromEntries(before.sheets)['App_Sets'];
  const head = sets6[0];
  assert.deepEqual(sets6.slice(1).map((r) => r[head.indexOf('updated_at')]), [1797000000000, 1797000000000, 9e12 + 1, 1797000000000, 5]);
});

// What ChatGPT does: one appended row in App_FoodInbox, cells as text.
function chatgpt(gas, row) {
  const sh = gas.sheet('App_FoodInbox');
  const r = sh.getLastRow() + 1;
  sh.getRange(r, 1, 1, INBOX_HEAD.length).setValues([INBOX_HEAD.map((h) => (row[h] == null ? '' : String(row[h])))]);
  return r;
}
const inbox = (gas) => rows(gas, 'App_FoodInbox');
const dish = (over = {}) => ({ name: 'Сырники с мёдом', place: '', unit: '', portion: '180', per: '', kcal: '410', protein_g: '22', fat_g: '18', carbs_g: '40', comment: 'оценка по фото', written_at: '2026-12-10 09:10', ...over });

test('App_FoodInbox: created, refused with the reason, the same dish in other letters updated on the same row, the same row again changes nothing', () => {
  const { gas, sync } = setup();
  assert.deepEqual(gas.sheet('App_FoodInbox').rows(), [INBOX_HEAD]);
  // A dish of the catalog, archived, with options and tags of its own.
  const borsch = item({ id: 'kafe_test_borsch', name: 'Борщ тестовый', place: 'Кафе Тест', kcal: 300, protein: 12, fat: 14, carbs: 30, options: OPTIONS, tags: 'суп', defaultQty: null, archived: true });
  const phone = sync({ foodItems: [borsch] });
  chatgpt(gas, dish());
  chatgpt(gas, dish({ name: 'Тестовый суп', protein_g: '' }));
  chatgpt(gas, dish({ name: 'Тестовый торт', kcal: '6200' }));
  chatgpt(gas, dish({ name: 'Тестовый салат', kcal: '300', protein_g: '10', fat_g: '10', carbs_g: '10' }));
  chatgpt(gas, dish({ name: 'СЫРНИКИ  с  медом', place: 'дом' }));
  chatgpt(gas, dish({ name: 'СЫРНИКИ  с  медом', place: 'дом' }));
  chatgpt(gas, dish({ name: 'Морс тестовый', unit: 'мл', per: '100 мл', portion: '', kcal: '45', protein_g: '0', fat_g: '0', carbs_g: '11', comment: '' }));
  chatgpt(gas, dish({ name: 'борщ ТЕСТОВЫЙ', place: 'кафе тест', portion: '350', kcal: '290,5', protein_g: '12', fat_g: '14', carbs_g: '30', comment: '' }));
  chatgpt(gas, dish({ name: 'Тестовый компот', unit: 'стакан', per: 'на 100', kcal: 'много' }));
  chatgpt(gas, dish({ name: '', kcal: '0', protein_g: '0', fat_g: '0', carbs_g: '0' }));
  const chatgptCells = () => gas.sheet('App_FoodInbox').rows().map((r) => r.slice(0, 11));
  const written = JSON.stringify(chatgptCells());

  const res = sync({}, phone.cursor);
  assert.deepEqual(res.foodInbox, { rows: 10, create: 2, update: 2, same: 1, rejected: 5 });
  assert.deepEqual(inbox(gas).map((r) => r.result), [
    'создан',
    'отклонён: белки: нет значения',
    'отклонён: калории: вне диапазона 0–5000',
    'отклонён: ккал не сходятся с БЖУ (по БЖУ ≈170 ккал)',
    'обновлён',
    'без изменений',
    'создан',
    'обновлён',
    'отклонён: единица: portion, ml, g или pcs; калории: не число',
    'отклонён: название: нет значения',
  ]);
  assert.ok(inbox(gas).every((r) => /^\d{4}-\d{2}-\d{2}T/.test(r.processed_at)));
  assert.equal(JSON.stringify(chatgptCells()), written, 'ChatGPT’s own cells stay as written');

  // One element per dish; the new ones by the id rule; the catalog's dish keeps what is its own.
  const cat = rows(gas, 'App_FoodCatalog');
  assert.equal(cat.length, 3);
  const id = 'h_syrniki_s_medom_' + fnv1a('сырники с медом|дом').slice(0, 6);
  const got = byId(res.pull.foodItems);
  assert.deepEqual([...got.keys()].sort(), [id, 'h_mors_testovyy_' + fnv1a('морс тестовый|дом').slice(0, 6), 'kafe_test_borsch'].sort());
  const s = got.get(id);
  assert.deepEqual(
    { ...s, updatedAt: 0 },
    { id, name: 'СЫРНИКИ  с  медом', place: 'дом', kind: 'home', unit: 'portion', portion: 180, per: 'portion', kcal: 410, protein: 22, fat: 18, carbs: 40, defaultQty: null, options: null, source: 'chatgpt', confidence: 'low', note: 'оценка по фото', tags: '', archived: false, updatedAt: 0, deleted: false },
  );
  const m = [...got.values()].find((x) => x.name === 'Морс тестовый');
  assert.deepEqual([m.place, m.unit, m.per, m.portion, m.kcal, m.fat, m.note], ['Дом', 'ml', '100', null, 45, 0, '']);
  const b = got.get('kafe_test_borsch');
  assert.deepEqual(
    [b.name, b.place, b.kind, b.portion, b.kcal, b.options, b.tags, b.archived, b.source, b.confidence, b.updatedAt > borsch.updatedAt],
    ['борщ ТЕСТОВЫЙ', 'кафе тест', 'dish', 350, 290.5, OPTIONS, 'суп', false, 'chatgpt', 'low', true],
  );

  // Taken once: the next sync finds nothing new and writes nothing.
  const after = JSON.stringify(gas.sheet('App_FoodInbox').rows());
  const again = sync({}, res.cursor);
  assert.equal(again.foodInbox, null);
  assert.deepEqual(again.pull.foodItems, []);
  assert.equal(JSON.stringify(gas.sheet('App_FoodInbox').rows()), after);
  // A row appended later is taken alone.
  chatgpt(gas, dish({ comment: 'пересчитано' }));
  const later = sync({}, res.cursor);
  assert.deepEqual(later.foodInbox, { rows: 1, create: 0, update: 1, same: 0, rejected: 0 });
  assert.equal(later.pull.foodItems[0].note, 'пересчитано');
  assert.equal(later.pull.foodItems[0].name, 'Сырники с мёдом');
  assert.equal(rows(gas, 'App_FoodCatalog').length, 3);
});

test('App_FoodInbox: a deleted element comes back under its id, a live one with that id keeps it; at most 500 rows a run', () => {
  const { gas, sync } = setup();
  const id = 'h_tvorog_testovyy_' + fnv1a('творог тестовый|дом').slice(0, 6);
  // Deleted on a phone whose clock runs ahead: the same dish from ChatGPT is a new element again,
  // under the same id, and its version is above the deletion.
  const ahead = Date.now() + 3600000;
  sync({ foodItems: [item({ id, name: 'Творог тестовый', place: 'Дом', kind: 'home', updatedAt: ahead, deleted: true })] });
  chatgpt(gas, dish({ name: 'Творог тестовый', kcal: '160', protein_g: '18', fat_g: '5', carbs_g: '9' }));
  let res = sync();
  assert.deepEqual(res.foodInbox, { rows: 1, create: 1, update: 0, same: 0, rejected: 0 });
  let r = byId(res.pull.foodItems).get(id);
  assert.deepEqual([r.deleted, r.name, r.kcal, r.updatedAt], [false, 'Творог тестовый', 160, ahead + 1]);
  // Renamed on a phone, it keeps its id; the old name from ChatGPT gets the next one.
  sync({ foodItems: [{ ...r, name: 'Творог тестовый 5%', updatedAt: r.updatedAt + 1 }] });
  chatgpt(gas, dish({ name: 'Творог тестовый', kcal: '160', protein_g: '18', fat_g: '5', carbs_g: '9' }));
  res = sync();
  assert.deepEqual(res.foodInbox, { rows: 1, create: 1, update: 0, same: 0, rejected: 0 });
  assert.equal(byId(res.pull.foodItems).get(id).name, 'Творог тестовый 5%');
  assert.equal(byId(res.pull.foodItems).get(`${id}_2`).name, 'Творог тестовый');

  // 520 rows: 500 now, the rest on the next run.
  const sh = gas.sheet('App_FoodInbox');
  const start = sh.getLastRow() + 1;
  sh.getRange(start, 1, 520, INBOX_HEAD.length).setValues(Array.from({ length: 520 }, (_, i) => INBOX_HEAD.map((h) => String(dish({ name: `Тестовая каша ${i}`, comment: '' })[h] ?? ''))));
  res = sync();
  assert.deepEqual(res.foodInbox, { rows: 500, create: 500, update: 0, same: 0, rejected: 0 });
  res = sync();
  assert.deepEqual(res.foodInbox, { rows: 20, create: 20, update: 0, same: 0, rejected: 0 });
  assert.equal(rows(gas, 'App_FoodCatalog').length, 522);
  assert.ok(inbox(gas).every((x) => x.result === 'создан'));
});

test('the menu «Принять еду из ChatGPT» takes the inbox in without a phone; the element reaches the phone', () => {
  const { gas, sync } = setup();
  const phone = sync();
  assert.equal(gas.call('processFoodInbox'), null);
  assert.match(gas.logs.at(-1), /Новых строк в App_FoodInbox нет/);
  chatgpt(gas, dish());
  chatgpt(gas, dish({ name: 'Тестовый суп', protein_g: '' }));
  const res = gas.call('processFoodInbox');
  assert.deepEqual(JSON.parse(JSON.stringify(res)), { rows: 2, create: 1, update: 0, same: 0, rejected: 1 });
  assert.equal(gas.logs.at(-1), 'Еда из ChatGPT: строк 2. Создано 1, обновлено 0, без изменений 0, отклонено 1. Подробности — в столбце result.');
  assert.deepEqual(inbox(gas).map((r) => r.result), ['создан', 'отклонён: белки: нет значения']);
  const got = sync({}, phone.cursor);
  assert.equal(got.foodInbox, null);
  assert.deepEqual(got.pull.foodItems.map((x) => [x.name, x.place, x.kind, x.source, x.confidence]), [['Сырники с мёдом', 'Дом', 'home', 'chatgpt', 'low']]);
  // The menu item is there, next to the nutrition one.
  const items = [];
  const menu = { addItem: (t, f) => (items.push([t, f]), menu), addToUi: () => {} };
  gas.ctx.SpreadsheetApp.getUi = () => ({ createMenu: () => menu });
  gas.call('onOpen');
  const at = items.findIndex((x) => x[1] === 'processNutritionInbox');
  assert.deepEqual(items[at + 1], ['Принять еду из ChatGPT', 'processFoodInbox']);
});

// Fix: rows pasted into App_FoodCatalog (the CHANGELOG offers it) reached the phones as written: «да»
// in archived was false, «напиток», «мл», «на 100» stayed words (one tap on the drink gave 42 kcal
// instead of 210) and a later archive on the phone was refused by the sheet.
test('rows pasted into App_FoodCatalog with the words the app\'s CSV import takes: the phone gets canonical values, one tap is right, its archive syncs', async () => {
  const { gas, token } = setup();
  const sh = gas.sheet('App_FoodCatalog');
  const pasted = [
    ['t_mors', 'Морс тестовый', 'Кафе Тест', 'Напиток', 'мл', '', 'на 100', '42', '0', '0', '10,6', '500', '', 'Этикетка', 'высокая', '', '', ''],
    ['t_soup', 'Суп тестовый', 'Кафе Тест', 'блюдо', 'portion', '300', 'portion', '150', '6', '5', '20', '', '', 'ChatGPT', 'низкая', '', '', 'да'],
    ['t_powder', 'Порошок тестовый', 'Магазин Тест', 'перекус', 'г', '', '100 г', '360', '0', '0', '90', '50', '', 'официальная таблица сети', 'Средняя', '', '', 'В архиве'],
    ['t_cola', 'Кола тестовая', 'Кафе Тест', 'drink', 'ml', '330', '100', '42', '0', '0', '10.6', '', '', 'chain', 'high', '', '', 'нет'],
    ['t_odd', 'Что-то тестовое', 'Кафе Тест', 'суп', 'стакан', '', '', '100', '', '', '', '', '', '', '', '', '', 'TRUE'],
  ];
  sh.getRange(2, 1, pasted.length, 18).setValues(pasted);
  gas.ctx.onEdit({ range: sh.getRange(2, 1, pasted.length, 18) });

  let clock = T0 + 3600000;
  const now = () => (clock += 17);
  const store = createStore(memoryAdapter(), { now });
  await store.load();
  await store.setKV({ sync: { url: 'https://example/exec', token } });
  const sync = createSync(store, { transport: async (_u, p) => gas.post(JSON.parse(JSON.stringify(p))), now });
  await sync.syncNow();
  assert.equal(sync.status.state, 'idle');
  const got = (id) => {
    const x = store.state.foodItems.get(id);
    return [x.kind, x.unit, x.per, x.source, x.confidence, x.archived];
  };
  assert.deepEqual(got('t_mors'), ['drink', 'ml', '100', 'label', 'high', false]);
  assert.deepEqual(got('t_soup'), ['dish', 'portion', 'portion', 'chatgpt', 'low', true]);
  assert.deepEqual(got('t_powder'), ['snack', 'g', '100', 'chain', 'medium', true]);
  assert.deepEqual(got('t_cola'), ['drink', 'ml', '100', 'chain', 'high', false]);
  // Empty cells get the app's defaults; a word the app does not know stays as written.
  assert.deepEqual(got('t_odd'), ['суп', 'стакан', 'portion', 'manual', 'medium', true]);
  assert.deepEqual([store.state.foodItems.get('t_mors').carbs, store.state.foodItems.get('t_mors').defaultQty], [10.6, 500]);

  // One tap on the drink: 500 ml.
  const { entry } = await store.addFood({ itemId: 't_mors' });
  assert.deepEqual([entry.qty, entry.unit, entry.kcal, entry.carbs], [500, 'ml', 210, 53]);
  // «В архив» on the phone: the sheet takes it, the row is now in the app's words.
  await store.archiveFoodItem('t_mors', true);
  await sync.syncNow();
  assert.deepEqual([sync.status.state, sync.status.error, store.state.outbox.size], ['idle', null, 0]);
  const row = byId(rows(gas, 'App_FoodCatalog')).get('t_mors');
  assert.deepEqual([row.kind, row.unit, row.per, row.source, row.confidence, row.archived], ['drink', 'ml', '100', 'label', 'high', true]);

  // ChatGPT writes the pasted soup again: the archived element is found and comes back from the archive.
  chatgpt(gas, dish({ name: 'Суп тестовый', place: 'Кафе Тест', unit: 'portion', portion: '300', per: 'portion', kcal: '150', protein_g: '6', fat_g: '5', carbs_g: '20', comment: '' }));
  await sync.syncNow();
  assert.deepEqual(inbox(gas).map((r) => r.result), ['обновлён']);
  assert.deepEqual(got('t_soup'), ['dish', 'portion', 'portion', 'chatgpt', 'low', false]);

  // Every word the app's CSV import takes (lib/food.js normalizeItem) reads the same in the script.
  const words = {
    kind: ['', 'dish', 'Напиток', 'ПЕРЕКУС', 'соус', 'гарнир', 'домашнее', 'side'],
    unit: ['', 'portion', 'Порция', 'порции', 'порц.', 'МЛ', 'g', 'г', 'гр.', 'шт', 'шт.', 'pc'],
    per: ['', 'portion', 'на порцию', 'порц.', '100', 'на 100', '100 г', '100мл', 'на 100 г.'],
    source: ['', 'restaurant', 'Ресторан', 'официальная таблица сети', 'этикетка', 'оценка по составу', 'ChatGPT', 'вручную', 'estimate'],
    confidence: ['', 'high', 'Высокая', 'средняя', 'НИЗКАЯ'],
    archived: ['', 'да', 'Да', 'yes', 'TRUE', 'true', '1', 'в архиве', 'Архив', 'нет', 'FALSE', 'false', '0'],
  };
  const KEYS = ['kind', 'unit', 'per', 'source', 'confidence', 'archived'];
  for (const [field, list] of Object.entries(words)) {
    for (const w of list) {
      const cells = { kind: 'dish', unit: field === 'per' ? 'ml' : 'portion', per: 'portion', source: 'manual', confidence: 'medium', archived: '', [field]: w };
      const app = normalizeItem({ id: 't_x', name: 'Тест', kcal: '100', ...cells });
      assert.ok(app.ok, `${field}: ${w}`);
      const gs = gas.ctx.foodWords_({ ...cells, archived: false }, cells.archived);
      assert.deepEqual(KEYS.map((k) => gs[k]), KEYS.map((k) => app.item[k]), `${field}: «${w}»`);
    }
  }
});

test('a saved set and what was eaten from it: the sheet takes them, a second phone gets the same set; deleted, it goes there too', async () => {
  const { gas, token } = setup();
  let clock = Date.UTC(2026, 11, 10, 9, 0);
  const now = () => (clock += 17);
  const phone = async () => {
    const store = createStore(memoryAdapter(), { now });
    await store.load();
    await store.setKV({ sync: { url: 'https://example/exec', token } });
    const sync = createSync(store, { transport: async (_u, p) => gas.post(JSON.parse(JSON.stringify(p))), now });
    return { store, sync };
  };
  const a = await phone();
  await a.store.importFoodCatalog([item({ options: OPTIONS }), item({ id: 'kafe_mors', name: 'Морс тестовый', kind: 'drink', unit: 'ml', portion: null, per: '100', kcal: 41, defaultQty: 500 })]);
  const parts = [{ itemId: 'kafe_bulka_shnitsel', qty: 1, opts: { preset: 'my' } }, { itemId: 'kafe_mors', qty: 330, opts: null }];
  const set = await a.store.saveFoodSet({ name: 'Обед тестовый', place: 'Кафе «Булка»', parts });
  const { entries } = await a.store.addFoodSet({ parts: set.options.items });
  await a.sync.syncNow();
  assert.deepEqual([a.sync.status.state, a.sync.status.error, a.store.state.outbox.size], ['idle', null, 0]);
  const row = byId(rows(gas, 'App_FoodCatalog')).get(set.id);
  assert.deepEqual([row.kind, row.kcal, JSON.parse(row.options)], ['set', set.kcal, set.options]);
  assert.deepEqual(rows(gas, 'App_FoodLog').map((r) => r.item_id), ['kafe_bulka_shnitsel', 'kafe_mors'], 'the diary has the dishes, not the set');

  const b = await phone();
  await b.sync.syncNow();
  assert.deepEqual(b.store.state.foodItems.get(set.id), set);
  assert.deepEqual(entries.map((e) => b.store.state.foodLog.get(e.id)), entries);
  await a.store.setFoodSetDeleted(set.id, true);
  await a.sync.syncNow();
  assert.equal(a.store.state.outbox.size, 0);
  await b.sync.syncNow();
  assert.equal(b.store.state.foodItems.get(set.id).deleted, true);
});

// The same rows through the app (lib/food.js, for a paste in the app) and through the script (the
// inbox): the same texts, ids, actions and catalog, so either way a dish ends up as one element.
const SAME_ROWS = [
  dish(),
  dish({ name: 'Тестовый суп', protein_g: '' }),
  dish({ name: 'Тестовый торт', kcal: '6200' }),
  dish({ name: 'Тестовый салат', kcal: '300', protein_g: '10', fat_g: '10', carbs_g: '10' }),
  dish({ name: 'СЫРНИКИ  с  медом', place: ' дом ' }),
  dish({ name: 'СЫРНИКИ  с  медом', place: ' дом ' }),
  dish({ name: 'Морс тестовый', unit: 'мл', per: '100 мл', portion: '', kcal: '45', protein_g: '0', fat_g: '0', carbs_g: '11', comment: '' }),
  dish({ name: 'борщ ТЕСТОВЫЙ', place: 'кафе тест', portion: '350', kcal: '290,5', protein_g: '12', fat_g: '14', carbs_g: '30', comment: '' }),
  dish({ name: 'Каша тестовая', kcal: '300', protein_g: '10', fat_g: '8', carbs_g: '47', portion: '', comment: '' }),
  dish({ name: 'Тестовый компот', unit: 'стакан', per: 'на 100', kcal: 'много' }),
  dish({ name: '', kcal: '0', protein_g: '0', fat_g: '0', carbs_g: '0' }),
  dish({ name: 'Т'.repeat(121) }),
  dish({ name: 'Тестовый рулет', place: 'М'.repeat(61) }),
  dish({ name: 'Тестовый хлеб', unit: 'порции', per: 'на 100 г' }),
  dish({ name: 'Тестовый сыр', unit: 'гр.', per: '100г.', portion: '30', kcal: '350', protein_g: '25', fat_g: '27', carbs_g: '1,5' }),
  dish({ name: 'Тестовые орехи', unit: 'pc', per: 'порц.', portion: '-', kcal: '+60', protein_g: '2', fat_g: '5', carbs_g: '2' }),
  dish({ name: 'Тестовый батончик', unit: 'шт.', per: 'на порцию', portion: '1', kcal: '-5', protein_g: '.5', fat_g: '2.', carbs_g: 'x' }),
  dish({ name: 'Тестовая вода', kcal: '0', protein_g: '0', fat_g: '0', carbs_g: '6' }),
  dish({ name: 'Crème brûlée «Тест»', place: 'Café-Bar №5', kcal: '330', protein_g: '5', fat_g: '24', carbs_g: '24' }),
  dish({ name: 'Тестовые 寿司', place: 'Кафе «Ёлка»', kcal: '200', protein_g: '8', fat_g: '4', carbs_g: '33' }),
  dish({ name: 'Салат тестовый', kcal: '150', protein_g: '3', fat_g: '10', carbs_g: '12' }),
  dish({ name: 'Тестовый пирог', unit: 'portion', per: '100' }),
];
const SAME_CATALOG = [
  item({ id: 'kafe_test_borsch', name: 'Борщ тестовый ', place: 'Кафе Тест', kcal: 300, protein: 12, fat: 14, carbs: 30, options: OPTIONS, tags: 'суп', archived: true }),
  item({ id: 'u_kasha_testovaya', name: 'Каша тестовая', place: 'Дом', kind: 'home', portion: null, kcal: 300, protein: 10, fat: 8, carbs: 47, source: 'chatgpt', confidence: 'low', note: '', tags: '' }),
  item({ id: 'u_salat_testovyy', name: 'Салат тестовый', place: 'Дом', kind: 'home', deleted: true }),
];
const FIELDS_OF_ITEM = ['id', 'name', 'place', 'kind', 'unit', 'portion', 'per', 'kcal', 'protein', 'fat', 'carbs', 'defaultQty', 'options', 'source', 'confidence', 'note', 'tags', 'archived', 'deleted'];
const pick = (x) => Object.fromEntries(FIELDS_OF_ITEM.map((f) => [f, x[f] ?? null]));

test('the app (lib/food.js) and the script take the same inbox rows to the same texts, ids and catalog', () => {
  const { gas, sync } = setup();
  const ctx = gas.ctx;
  for (const t of ['Ёжик «в» тумане — 2шт.', 'Crème brûlée', 'Тестовые 寿司', "Café-Bar №5 'x'", '  СЫРНИКИ  с  мёдом ']) assert.equal(ctx.normText_(t), normText(t), t);
  // Row by row: the same reasons, the same values.
  for (const row of SAME_ROWS) {
    const js = normalizeFoodInbox(row);
    const gs = JSON.parse(JSON.stringify(ctx.normalizeFoodInbox_(row)));
    assert.deepEqual(gs, JSON.parse(JSON.stringify(js)), JSON.stringify(row));
    if (js.ok) assert.equal(ctx.foodInboxId_(js.entry.name, js.entry.place), inboxId(js.entry.name, js.entry.place));
  }
  // In order, against a catalog: the app's rules on a Map, the script's on the sheet.
  const at = Date.now();
  const items = new Map(SAME_CATALOG.map((x) => [x.id, x]));
  const texts = SAME_ROWS.map((row) => {
    const norm = normalizeFoodInbox(row);
    if (!norm.ok) return `отклонён: ${norm.errors.join('; ')}`;
    const res = applyFoodInbox(items, norm.entry, { at });
    if (res.action !== 'same') items.set(res.item.id, { ...res.item, updatedAt: at, deleted: false });
    return INBOX_ACTION[res.action];
  });
  sync({ foodItems: SAME_CATALOG });
  for (const row of SAME_ROWS) chatgpt(gas, row);
  const res = sync();
  assert.deepEqual(inbox(gas).map((r) => r.result), texts);
  assert.deepEqual(texts.filter((t) => !t.startsWith('отклонён')), ['создан', 'обновлён', 'без изменений', 'создан', 'обновлён', 'без изменений', 'создан', 'создан', 'создан', 'создан', 'создан']);
  const server = res.pull.foodItems.map(pick).sort((a, b) => a.id.localeCompare(b.id));
  const app = [...items.values()].map(pick).sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(server, app);
  assert.equal(server.length, 10); // 3 of the catalog (one stays deleted) and 7 created
});

test('the same dishes through App_FoodInbox and through a paste in the app: the same outcomes, elements and ids (a taken id too)', () => {
  const { gas, sync } = setup();
  const hash = (name) => fnv1a(`${name}|дом`).slice(0, 6);
  const catalog = [
    // Renamed in the app: they keep the ids that «Творог тестовый» would get.
    item({ id: `h_tvorog_testovyy_${hash('творог тестовый')}`, name: 'Творог тестовый 5%', place: 'Дом', kind: 'home', options: null }),
    item({ id: `h_tvorog_testovyy_${hash('творог тестовый')}_2`, name: 'Творог тестовый 9%', place: 'Дом', kind: 'home', options: null, archived: true }),
    // Deleted: its id is used again.
    item({ id: `h_kasha_testovaya_${hash('каша тестовая')}`, name: 'Каша тестовая', place: 'Дом', kind: 'home', options: null, deleted: true }),
    item({ id: 'kafe_test_borsch', name: 'Борщ тестовый', place: 'Кафе Тест', kcal: 300, protein: 12, fat: 14, carbs: 30, options: OPTIONS, tags: 'суп' }),
  ];
  // [the row ChatGPT appends, the block it prints]
  const same = [
    [dish({ name: 'Творог тестовый', portion: '200' }), 'Блюдо: Творог тестовый\nПорция: 200 г\nКкал: 410 · Белки: 22 · Жиры: 18 · Углеводы: 40\nКомментарий: оценка по фото'],
    [dish({ name: 'Каша тестовая', portion: '', comment: '' }), 'Блюдо: Каша тестовая\nКкал: 410 ккал · Белки: 22 г · Жиры: 18 г · Углеводы: 40 г'],
    [dish({ name: 'борщ ТЕСТОВЫЙ', place: 'кафе тест', portion: '350', kcal: '290,5', protein_g: '12', fat_g: '14', carbs_g: '30', comment: '' }), 'Место: кафе тест\nБлюдо: борщ ТЕСТОВЫЙ\nПорция: 350\nКкал: 290,5; Б: 12; Ж: 14; У: 30'],
    [dish({ name: 'Морс тестовый', unit: 'ml', per: '100', portion: '500', kcal: '45', protein_g: '0', fat_g: '0', carbs_g: '11', comment: '' }), 'Блюдо: Морс тестовый\nНа: 100 мл\nПорция: 500 мл\nКкал: 45 · Белки: 0 · Жиры: 0 · Углеводы: 11'],
    [dish({ name: 'Тестовые пельмени', unit: 'pcs', portion: '6', comment: '' }), 'Блюдо: Тестовые пельмени\nПорция: 6 шт\nКкал: 410 · Белки: 22 · Жиры: 18 · Углеводы: 40'],
    [dish({ name: 'Тестовый суп', kcal: '~410' }), 'Блюдо: Тестовый суп\nКкал: ~410 · Белки: 22 · Жиры: 18 · Углеводы: 40'],
    [dish({ name: 'Творог тестовый', portion: '200' }), 'Блюдо: Творог тестовый\nПорция: 200 г\nКкал: 410 · Белки: 22 · Жиры: 18 · Углеводы: 40\nКомментарий: оценка по фото'],
  ];
  sync({ foodItems: catalog });
  for (const [row] of same) chatgpt(gas, row);
  const res = sync();
  const plan = planFoodPaste(same.map(([, block]) => block).join('\n\n'), new Map(catalog.map((x) => [x.id, x])));
  assert.deepEqual(plan.rows.map((r) => (r.action === 'reject' ? `отклонён: ${r.errors.join('; ')}` : INBOX_ACTION[r.action])), inbox(gas).map((r) => r.result));
  assert.deepEqual(plan.rows.map((r) => r.action), ['create', 'create', 'update', 'create', 'create', 'reject', 'same']);
  const app = new Map(catalog.map((x) => [x.id, x]));
  for (const i of plan.items) app.set(i.id, { ...i, deleted: false });
  const sorted = (list) => list.map(pick).sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(sorted([...app.values()]), sorted(res.pull.foodItems));
  assert.ok(app.has(`h_tvorog_testovyy_${hash('творог тестовый')}_3`));
  assert.equal(app.get(`h_kasha_testovaya_${hash('каша тестовая')}`).deleted, false);
});

test('the instruction for ChatGPT (a dish for the catalog): the same text in the app and in the documentation, its block is what the app reads', () => {
  const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');
  const inApp = read('app/js/ui/catalog.js').match(/CHATGPT_FOOD_INSTRUCTION = `([^`]*)`/)[1];
  const doc = read('docs/NUTRITION_CHATGPT.md');
  const section = doc.slice(doc.indexOf('### Инструкция для ChatGPT: домашнее блюдо в каталог'));
  assert.equal(section.match(/```\n([\s\S]*?)\n```/)[1], inApp);
  assert.match(inApp, /в любом случае выведи блок для вставки в приложение:\nБлюдо: …\n/);
  // The example block of the documentation is a dish the app takes.
  const example = doc.slice(doc.indexOf('### Вставка блока с блюдом')).match(/```\n([\s\S]*?)\n```/)[1];
  assert.deepEqual(planFoodPaste(example, []).rows.map((r) => [r.name, r.action, r.item.portion, r.item.kcal]), [['Гречка с курицей', 'create', 350, 520]]);
});

test('a runtime without Unicode property escapes still loads the script; names keep Latin and Cyrillic', () => {
  const code = fs.readFileSync(path.join(ROOT, 'apps-script/Code.gs'), 'utf8');
  const strict = 'RegExp = (function (R) { return function (p, f) { if (/u/.test(f || "")) throw new SyntaxError("Invalid flags"); return new R(p, f); }; })(RegExp);\n';
  const gas = createGas({ code: strict + code });
  assert.equal(gas.ctx.normText_('  СЫРНИКИ «с» мёдом, Café-Bar №5 '), 'сырники с медом caf bar 5');
  const token = gas.call('setup');
  chatgpt(gas, dish());
  const res = gas.post({ action: 'sync', token, since: 0, push: {} });
  assert.deepEqual([res.ok, res.foodInbox.create, res.pull.foodItems[0].id], [true, 1, 'h_syrniki_s_medom_' + fnv1a('сырники с медом|дом').slice(0, 6)]);
});

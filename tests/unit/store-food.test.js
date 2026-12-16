// The food diary in the store: the catalog (import with undo, elements, presets), what was eaten (one
// tap, amounts, edits, deletes) and the nutrition record of the day written with it in one
// transaction, «Пересчитать по каталогу», a day of another source (conflict, «Оставить запись»,
// «Взять из дневника», «Вернуть мои»), «Закрыть / Открыть день», the auto-final by the accounting
// day, a backup. Synthetic catalog (tests/fixtures/synthetic/food-catalog.csv) and a fake clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from '../../app/js/data/store.js';
import { memoryAdapter, idbAdapter, STORES, DB_VERSION } from '../../app/js/data/db.js';
import { parseCatalogCsv, planCatalogImport } from '../../app/js/lib/food.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CSV = fs.readFileSync(path.join(ROOT, 'tests/fixtures/synthetic/food-catalog.csv'), 'utf8');
const ITEMS = parseCatalogCsv(CSV).rows.map((r) => r.item);
const at = (d, h, m = 0) => new Date(2026, 11, d, h, m).getTime();
const TODAY = '2026-12-16';

function spyAdapter() {
  const inner = memoryAdapter();
  const a = {
    inner,
    writes: [],
    fail: false,
    getAll: (s) => inner.getAll(s),
    write(ops) {
      if (a.fail) return Promise.reject(new Error('диск занят'));
      a.writes.push(ops);
      return inner.write(ops);
    },
  };
  return a;
}

async function setup({ t0 = at(16, 13, 5), catalog = true, adapter = spyAdapter() } = {}) {
  let clock = t0;
  const store = createStore(adapter, { now: () => clock });
  await store.load();
  if (catalog) await store.importFoodCatalog(ITEMS, { file: 'food-catalog.csv' });
  return { store, adapter, set: (t) => (clock = t), tick: (ms) => (clock += ms) };
}
const day = (store, date = TODAY) => store.state.nutrition.get(`n:${date}`);
const values = (r) => [r.kcal, r.protein, r.fat, r.carbs];
const stores = (ops) => ops.map((o) => o.store).sort();
const queued = (ops) => ops.filter((o) => o.store === 'outbox').map((o) => o.value.key).sort();

test('IndexedDB version 7: two stores added, the upgrade only creates what is missing', async () => {
  assert.equal(DB_VERSION, 7);
  assert.deepEqual([STORES.foodItems, STORES.foodLog], ['id', 'id']);
  // A database of v1.8.0 (version 6): the upgrade adds foodItems and foodLog, nothing else changes.
  const v6 = ['sessions', 'sets', 'metrics', 'records', 'exercises', 'body', 'sleep', 'phases', 'nutrition', 'nutritionGoals', 'outbox', 'kv'];
  const created = [];
  const saved = globalThis.indexedDB;
  let opened = null;
  globalThis.indexedDB = {
    open(name, version) {
      opened = version;
      const req = {};
      const names = new Set(v6);
      const db = {
        objectStoreNames: { contains: (s) => names.has(s) },
        createObjectStore(s, opts) {
          created.push([s, opts.keyPath]);
          names.add(s);
        },
        close() {},
      };
      setTimeout(() => {
        req.result = db;
        req.onupgradeneeded?.({ target: { result: db } });
        req.onsuccess?.();
      }, 1);
      return req;
    },
  };
  try {
    await idbAdapter('test');
  } finally {
    globalThis.indexedDB = saved;
  }
  assert.equal(opened, 7);
  assert.deepEqual(created, [['foodItems', 'id'], ['foodLog', 'id']]);
});

test('catalog import: one write, undo per batch; presets made in the app survive a re-import without presets', async () => {
  const { store, adapter } = await setup({ catalog: false });
  const first = await store.importFoodCatalog(ITEMS, { file: 'food-catalog.csv' });
  assert.deepEqual([first.added, first.replaced], [13, 0]);
  assert.equal(adapter.writes.length, 1, 'one transaction');
  assert.equal(store.state.foodItems.size, 13);
  assert.equal([...store.state.outbox.keys()].filter((k) => k.startsWith('foodItems:')).length, 13);
  assert.deepEqual(store.state.kv.foodImports.map((e) => [e.file, e.added, e.replaced, e.undone]), [['food-catalog.csv', 13, 0, false]]);
  const kiev = store.state.foodItems.get('st_kiev');
  assert.deepEqual([kiev.name, kiev.kcal, kiev.source, kiev.deleted, kiev.archived], ['Котлета по-киевски', 512, 'restaurant', false, false]);
  assert.equal(store.state.foodItems.get('st_soup_old').archived, true);
  // The same file again: nothing to write.
  const again = await store.importFoodCatalog(ITEMS);
  assert.deepEqual([again.added, again.replaced, adapter.writes.length], [0, 0, 1]);

  // A preset made in the app; the file without presets (made before it) is «the same» and keeps it.
  await store.savePreset('sw_sub', { name: 'Сырный', choice: { bread: 'cheesy', sauce: ['ranch'] } });
  const noPresets = ITEMS.map((i) => (i.id === 'sw_sub' ? { ...i, options: { ...i.options, presets: [] } } : i));
  const plan = planCatalogImport({ rows: noPresets.map((item, k) => ({ line: k + 2, item })) }, store.state.foodItems);
  assert.equal(plan.changed.length, 0);
  assert.deepEqual(Object.values(await store.importFoodCatalog(noPresets)).slice(0, 2), [0, 0]);
  assert.deepEqual(store.state.foodItems.get('sw_sub').options.presets.map((p) => p.name), ['Мой саб', 'Сырный']);

  // A newer file: no mustard sauce, other kcal, no presets → «Мой саб» (with mustard) no longer
  // fits and goes, «Сырный» stays; a changed cutlet; a new dish.
  const sub = ITEMS.find((i) => i.id === 'sw_sub');
  const groups = sub.options.groups.map((g) => (g.id === 'sauce' ? { ...g, options: g.options.filter((o) => o.id !== 'mustard') } : g));
  const newer = { ...sub, kcal: 390, options: { groups, presets: [] } };
  const fresh = { ...ITEMS[0], id: 'st_new', name: 'Тестовая новинка' };
  const r3 = await store.importFoodCatalog([newer, { ...ITEMS[0], kcal: 520 }, fresh], { file: 'v2.csv' });
  assert.deepEqual([r3.added, r3.replaced], [1, 2]);
  const s = store.state.foodItems.get('sw_sub');
  assert.deepEqual([s.kcal, s.options.presets.map((p) => p.name)], [390, ['Сырный']]);
  assert.equal(store.state.foodItems.get('st_kiev').kcal, 520);

  // Undo: back as it was, the new one deleted, an element edited since is left alone.
  await store.saveFoodItem({ note: 'исправлено вручную' }, { id: 'st_kiev' });
  assert.equal(await store.undoFoodImport(r3.batch), 2);
  const back = store.state.foodItems.get('sw_sub');
  assert.deepEqual([back.kcal, back.options.presets.map((p) => p.name)], [382, ['Мой саб', 'Сырный']]);
  assert.equal(store.state.foodItems.get('st_new').deleted, true);
  assert.deepEqual([store.state.foodItems.get('st_kiev').kcal, store.state.foodItems.get('st_kiev').note], [520, 'исправлено вручную']);
  assert.equal(await store.undoFoodImport(r3.batch), 0, 'an import is undone once');
  assert.equal(store.state.kv.foodImports.find((e) => e.batch === r3.batch).undone, true);
  // Imported again: the deleted dish is new again.
  assert.deepEqual(Object.values(await store.importFoodCatalog([fresh])).slice(0, 2), [1, 0]);
  assert.equal(store.state.foodItems.get('st_new').deleted, false);
  // A bad element is refused with its id and nothing is written; at most 10 imports are kept.
  await assert.rejects(store.importFoodCatalog([{ ...fresh, kcal: 'много' }]), /st_new: калории/);
  for (let i = 0; i < 12; i++) await store.importFoodCatalog([{ ...fresh, kcal: 100 + i }]);
  assert.equal(store.state.kv.foodImports.length, 10);
});

test('catalog elements: a new one by hand (id from the name), an edit keeps what is not given, archive', async () => {
  const { store } = await setup();
  const mors = await store.saveFoodItem({ name: 'Морс тестовый', place: 'Дом', kind: 'drink', unit: 'мл', per: 'на 100', kcal: '45', protein: 0, fat: 0, carbs: '11,2', defaultQty: 500 });
  assert.match(mors.id, /^u_mors_testovyy$/);
  assert.deepEqual(
    [mors.unit, mors.per, mors.carbs, mors.defaultQty, mors.source, mors.confidence, mors.archived, mors.deleted],
    ['ml', '100', 11.2, 500, 'manual', 'medium', false, false],
  );
  assert.ok(store.state.outbox.has(`foodItems:${mors.id}`));
  assert.equal((await store.saveFoodItem({ name: 'Морс тестовый', kcal: 40 })).id, `${mors.id}_2`, 'the same name → another id');
  await assert.rejects(store.saveFoodItem({ name: '', kcal: 'много' }), /^Error: название: обязательно; калории: нужно число 0–5000$/);
  await assert.rejects(store.saveFoodItem({ id: 'st_kiev', name: 'Дубль', kcal: 100 }), /уже есть элемент с id st_kiev/);
  // An edit: only what is given changes; the presets stay.
  const edited = await store.saveFoodItem({ kcal: 50 }, { id: mors.id });
  assert.deepEqual([edited.kcal, edited.carbs, edited.defaultQty, edited.name, edited.place], [50, 11.2, 500, 'Морс тестовый', 'Дом']);
  assert.ok(edited.updatedAt > mors.updatedAt);
  const sub = await store.saveFoodItem({ note: 'заметка', confidence: 'low' }, { id: 'sw_sub' });
  assert.deepEqual([sub.note, sub.confidence, sub.options.presets.length, sub.options.groups.length], ['заметка', 'low', 1, 5]);
  await assert.rejects(store.saveFoodItem({ kcal: 99999 }, { id: 'sw_sub' }), /калории/);
  assert.equal(store.state.foodItems.get('sw_sub').kcal, 382, 'a refused edit changes nothing');
  await assert.rejects(store.saveFoodItem({ kcal: 1 }, { id: 'nope' }), /нет в каталоге/);
  // Archive and back; an edit of an archived element keeps it archived.
  const cola = await store.archiveFoodItem('bg_cola');
  assert.equal(cola.archived, true);
  assert.equal(await store.archiveFoodItem('bg_cola'), cola, 'twice changes nothing');
  assert.equal((await store.saveFoodItem({ kcal: 43 }, { id: 'bg_cola' })).archived, true);
  assert.equal((await store.archiveFoodItem('bg_cola', false)).archived, false);
});

test('presets: saved from the configurator with an id from the name, edited, checked, deleted', async () => {
  const { store } = await setup();
  let sub = await store.savePreset('sw_sub', { name: 'Сырный', choice: { size: '15', bread: 'cheesy', sauce: ['ranch'] } });
  const p = sub.options.presets.at(-1);
  assert.deepEqual([p.id, p.name, p.choice], ['syrnyy', 'Сырный', { size: '15', bread: 'cheesy', sauce: ['ranch'] }]);
  sub = await store.savePreset('sw_sub', { name: 'Сырный', choice: { bread: 'grain' } });
  assert.deepEqual(sub.options.presets.map((x) => x.id), ['my', 'syrnyy', 'syrnyy_2']);
  sub = await store.savePreset('sw_sub', { id: 'syrnyy', name: 'Сырный большой', choice: { size: '30', bread: 'cheesy', sauce: ['ranch'] } });
  assert.deepEqual(sub.options.presets.map((x) => x.name), ['Мой саб', 'Сырный большой', 'Сырный']);
  await assert.rejects(store.savePreset('sw_sub', { name: 'Без хлеба', choice: { sauce: [] } }), /Хлеб: выберите 1/);
  await assert.rejects(store.savePreset('sw_sub', { name: 'Много', choice: { bread: 'white', sauce: ['ranch', 'mustard', 'sweet', 'ranch2'] } }), /нет варианта «ranch2»/);
  await assert.rejects(store.savePreset('sw_sub', { id: 'nope', name: 'x', choice: { bread: 'white' } }), /Пресет не найден/);
  await assert.rejects(store.savePreset('st_kiev', { name: 'x', choice: {} }), /нет вариантов/);
  assert.equal(store.state.foodItems.get('sw_sub').options.presets.length, 3, 'refused ones change nothing');
  // A preset adds the sub in one tap.
  const { entry } = await store.addFood({ itemId: 'sw_sub', presetId: 'syrnyy' });
  assert.deepEqual([entry.name, entry.kcal], ['Сэндвич Курица терияки · Сырный большой', 950]);
  sub = await store.deletePreset('sw_sub', 'syrnyy');
  assert.deepEqual(sub.options.presets.map((x) => x.id), ['my', 'syrnyy_2']);
  assert.equal(await store.deletePreset('sw_sub', 'syrnyy'), sub, 'already gone');
  await assert.rejects(store.addFood({ itemId: 'sw_sub', presetId: 'syrnyy' }), /Пресет не найден/);
  assert.equal(store.state.foodLog.get(entry.id).name, 'Сэндвич Курица терияки · Сырный большой', 'what was eaten keeps its name');
});

test('one tap: a portion, a drink 500 ml, a powder 50 g; the day record goes in the same transaction', async () => {
  const { store, adapter } = await setup();
  const n0 = adapter.writes.length;
  const first = await store.addFood({ itemId: 'st_kiev' });
  assert.equal(first.action, 'create');
  const e = first.entry;
  assert.deepEqual(
    [e.date, e.time, e.at, e.itemId, e.name, e.place, e.unit, e.qty, e.opts, ...values(e), e.deleted],
    [TODAY, '13:05', at(16, 13, 5), 'st_kiev', 'Котлета по-киевски', 'Столовая Тест', 'portion', 1, null, 512, 25.1, 30, 18.4, false],
  );
  assert.equal(adapter.writes.length, n0 + 1, 'one write');
  const ops = adapter.writes.at(-1);
  assert.deepEqual(stores(ops), ['foodLog', 'nutrition', 'outbox', 'outbox']);
  assert.deepEqual(queued(ops), [`foodLog:${e.id}`, `nutrition:n:${TODAY}`]);
  let d = day(store);
  assert.deepEqual([d.source, d.status, ...values(d), d.comment, d.prev], ['diary', 'draft', 512, 25.1, 30, 18.4, '', null]);

  const cola = (await store.addFood({ itemId: 'bg_cola' })).entry;
  assert.deepEqual([cola.qty, cola.unit, ...values(cola)], [500, 'ml', 210, 0, 0, 53]);
  const amylo = await store.addFood({ itemId: 'mg_amylo' });
  assert.deepEqual([amylo.action, amylo.entry.qty, ...values(amylo.entry)], ['update', 50, 180, 0, 0, 45]);
  d = day(store);
  assert.deepEqual([d.status, ...values(d)], ['draft', 902, 25.1, 30, 116.4]);
  assert.equal(adapter.writes.at(-1).filter((o) => o.store === 'nutrition').length, 1);
  // Amounts from the sheet: half a portion, «съел 50%», 1000 ml.
  assert.equal((await store.addFood({ itemId: 'st_pure', qty: 0.5 })).entry.kcal, 90);
  assert.equal((await store.addFood({ itemId: 'st_pure', opts: { pct: 50 } })).entry.kcal, 90);
  assert.equal((await store.addFood({ itemId: 'bg_cola', qty: 1000 })).entry.kcal, 420);
  // The sub needs a choice: one tap refused; with its preset and the ranch half eaten.
  await assert.rejects(store.addFood({ itemId: 'sw_sub' }), /Хлеб: выберите 1/);
  const sub = (await store.addFood({ itemId: 'sw_sub', presetId: 'my', opts: { eaten: { ranch: 50 } } })).entry;
  assert.deepEqual([sub.name, sub.kcal, sub.opts.preset, sub.opts.eaten], ['Сэндвич Курица терияки · Мой саб', 962, 'my', { ranch: 50 }]);
  // An archived element can still be eaten; a missing one, a bad amount or date cannot.
  assert.equal((await store.addFood({ itemId: 'st_soup_old' })).entry.kcal, 150);
  await assert.rejects(store.addFood({ itemId: 'nope' }), /нет в каталоге/);
  await assert.rejects(store.addFood({ itemId: 'st_kiev', qty: 0 }), /Количество/);
  await assert.rejects(store.addFood({ itemId: 'st_kiev', date: '16.13.2026' }), /Неверная дата/);
  assert.equal(store.foodEntries(TODAY).length, 8);
  assert.deepEqual(store.foodEntries('2026-12-15'), []);

  // A past day: its record is created final at once, in the same write.
  const past = await store.addFood({ itemId: 'st_lula', date: '2026-12-14' });
  assert.deepEqual([past.action, past.entry.date, past.entry.time], ['create', '2026-12-14', '13:05']);
  assert.deepEqual(stores(adapter.writes.at(-1)), ['foodLog', 'nutrition', 'outbox', 'outbox']);
  assert.deepEqual([day(store, '2026-12-14').status, day(store, '2026-12-14').kcal], ['final', 300]);
});

test('the accounting day: before the day start an entry belongs to yesterday (nutritionDayStart 7, then 5)', async () => {
  const { store, set } = await setup({ t0: at(17, 6, 59) });
  assert.deepEqual([store.dayStart(), store.foodToday()], [7, TODAY]);
  assert.equal((await store.addFood({ itemId: 'st_kiev' })).entry.date, TODAY);
  set(at(17, 7, 0));
  assert.equal((await store.addFood({ itemId: 'st_kiev' })).entry.date, '2026-12-17');
  await store.setKV({ nutritionDayStart: 5 });
  set(at(18, 4, 59));
  assert.deepEqual([store.dayStart(), store.foodToday()], [5, '2026-12-17']);
  set(at(18, 5, 0));
  assert.equal(store.foodToday(), '2026-12-18');
  assert.equal(store.foodToday(at(18, 4, 0)), '2026-12-17');
  for (const bad of [11, -1, 2.5, 'x']) {
    await store.setKV({ nutritionDayStart: bad });
    assert.equal(store.dayStart(), 7, String(bad));
  }
});

test('edit, delete, restore: the day follows in the same write; the last entry deleted deletes the diary day', async () => {
  const { store, adapter } = await setup();
  const a = (await store.addFood({ itemId: 'st_kiev' })).entry;
  const b = (await store.addFood({ itemId: 'st_pure' })).entry;
  assert.equal(day(store).kcal, 692);
  let n = adapter.writes.length;
  const a2 = await store.updateFood(a.id, { qty: 1.5 });
  assert.deepEqual([a2.id, a2.at, a2.time, a2.qty, a2.kcal], [a.id, a.at, '13:05', 1.5, 768]);
  assert.ok(a2.updatedAt > a.updatedAt);
  assert.equal(adapter.writes.length, n + 1);
  assert.deepEqual(stores(adapter.writes.at(-1)), ['foodLog', 'nutrition', 'outbox', 'outbox']);
  assert.equal(day(store).kcal, 948);
  const a3 = await store.updateFood(a.id, { opts: { pct: 50 } });
  assert.deepEqual([a3.qty, a3.kcal, a3.opts], [1.5, 384, { pct: 50 }]);
  await assert.rejects(store.updateFood(a.id, { qty: -1 }), /Количество/);
  await assert.rejects(store.updateFood('nope', { qty: 1 }), /нет в дневнике/);

  n = adapter.writes.length;
  await store.deleteFood(b.id);
  assert.equal(adapter.writes.length, n + 1);
  assert.deepEqual([store.state.foodLog.get(b.id).deleted, day(store).kcal], [true, 384]);
  await store.deleteFood(b.id);
  assert.equal(adapter.writes.length, n + 1, 'deleted twice: nothing written');
  await store.deleteFood(a.id);
  const gone = day(store);
  assert.deepEqual([gone.deleted, gone.source], [true, 'diary']);
  assert.deepEqual(stores(adapter.writes.at(-1)), ['foodLog', 'nutrition', 'outbox', 'outbox']);
  assert.deepEqual(store.foodEntries(TODAY), []);
  await store.restoreFood(a.id);
  const again = day(store);
  assert.deepEqual([again.deleted, again.status, again.kcal], [false, 'draft', 384]);
  assert.ok(again.updatedAt > gone.updatedAt);
  await assert.rejects(store.updateFood(b.id, { qty: 2 }), /нет в дневнике/, 'a deleted entry is restored first');
  // An entry moved to another date on another phone (a pull): the days list it under its new date.
  const moved = { ...store.state.foodLog.get(a.id), date: '2026-12-15', updatedAt: again.updatedAt + 1000 };
  await store.applyRemote({ foodLog: [moved] });
  assert.deepEqual([store.foodEntries(TODAY).length, store.foodEntries('2026-12-15').map((e) => e.id)], [0, [a.id]]);
  assert.equal(day(store).kcal, 384, 'a pull does not recompute the day: the other phone sends its own');
});

test('the sub edited in the amount sheet: the choice and sauces by the catalog; without the element only amount and «съел %»', async () => {
  const { store } = await setup();
  const sub = (await store.addFood({ itemId: 'sw_sub', presetId: 'my' })).entry;
  assert.equal(sub.kcal, 1020);
  const half = await store.updateFood(sub.id, { opts: { ...sub.opts, eaten: { ranch: 50 } } });
  assert.deepEqual([half.kcal, half.name, half.opts.preset], [962, 'Сэндвич Курица терияки · Мой саб', 'my']);
  await assert.rejects(store.updateFood(sub.id, { opts: { choice: { bread: null } } }), /Хлеб: выберите 1/);
  // The element is gone from the catalog (deleted on another phone): the snapshot is scaled.
  const item = store.state.foodItems.get('sw_sub');
  await store.applyRemote({ foodItems: [{ ...item, deleted: true, updatedAt: item.updatedAt + 1000 }] });
  const two = await store.updateFood(sub.id, { qty: 2 });
  assert.deepEqual([two.qty, two.kcal, two.name, two.opts.choice], [2, 1924, half.name, half.opts.choice]);
  const pct = await store.updateFood(sub.id, { qty: 2, opts: { ...two.opts, pct: 50, choice: { bread: 'grain' } } });
  assert.deepEqual([pct.kcal, pct.opts.pct, pct.opts.choice.bread], [962, 50, 'white']);
  assert.equal(day(store).kcal, 962);
  await assert.rejects(store.addFood({ itemId: 'sw_sub', presetId: 'my' }), /нет в каталоге/);
});

test('«Пересчитать по каталогу»: entries keep their numbers until then; changed ones get the new values, names stay', async () => {
  const { store, adapter } = await setup();
  const kiev = (await store.addFood({ itemId: 'st_kiev' })).entry;
  await store.addFood({ itemId: 'st_lula' });
  await store.saveFoodItem({ name: 'Котлета по-киевски (новая)', kcal: 540, protein: 26 }, { id: 'st_kiev' });
  assert.deepEqual([store.state.foodLog.get(kiev.id).kcal, day(store).kcal], [512, 812]);
  const n = adapter.writes.length;
  assert.deepEqual(await store.recalcDay(TODAY), { changed: 1 });
  assert.equal(adapter.writes.length, n + 1);
  assert.deepEqual(stores(adapter.writes.at(-1)), ['foodLog', 'nutrition', 'outbox', 'outbox']);
  const e = store.state.foodLog.get(kiev.id);
  assert.deepEqual([e.kcal, e.protein, e.fat, e.name], [540, 26, 30, 'Котлета по-киевски']);
  assert.equal(day(store).kcal, 840);
  assert.deepEqual(await store.recalcDay(TODAY), { changed: 0 });
  assert.equal(adapter.writes.length, n + 1, 'nothing to change: nothing written');
});

test('a day of another source: never replaced; listed until kept; «Взять из дневника» and «Вернуть мои»', async () => {
  const { store, adapter } = await setup();
  await store.saveNutrition({ date: TODAY, kcal: 3000, protein: 150, fat: 90, carbs: 380, status: 'draft', comment: 'вручную' });
  const manual = day(store);
  const { action } = await store.addFood({ itemId: 'st_kiev' });
  assert.equal(action, 'conflict');
  assert.equal(day(store), manual, 'the hand-entered day is not touched');
  assert.deepEqual(stores(adapter.writes.at(-1)), ['foodLog', 'outbox']);
  let c = store.diaryConflicts();
  assert.equal(c.length, 1);
  assert.deepEqual([c[0].date, c[0].record.kcal, c[0].diary], [TODAY, 3000, { kcal: 512, protein: 25.1, fat: 30, carbs: 18.4, count: 1 }]);
  // «Оставить запись»: hidden until the diary of that day changes.
  await store.keepDayRecord(TODAY);
  assert.deepEqual(store.diaryConflicts(), []);
  await store.addFood({ itemId: 'st_pure' });
  assert.equal(store.diaryConflicts()[0].diary.kcal, 692);
  // The day edited by hand again: the owner chose his numbers.
  await store.saveNutrition({ ...day(store), kcal: 3100 });
  assert.deepEqual(store.diaryConflicts(), []);
  const pure = store.foodEntries(TODAY)[1];
  await store.updateFood(pure.id, { qty: 2 });
  assert.equal(store.diaryConflicts()[0].diary.kcal, 872);

  // «Взять из дневника»: the diary sum, the hand values in prev, the status kept.
  const took = await store.takeDiaryDay(TODAY);
  assert.deepEqual([took.source, took.status, ...values(took)], ['diary', 'draft', 872, 33.1, 42, 72.4]);
  assert.deepEqual([took.prev.kcal, took.prev.source, took.prev.comment], [3100, 'manual', 'вручную']);
  assert.equal(TODAY in store.state.kv.diaryKeep, false);
  assert.deepEqual(store.diaryConflicts(), []);
  assert.equal((await store.addFood({ itemId: 'bg_sauce_cheese' })).action, 'update');
  assert.deepEqual([day(store).kcal, day(store).prev.kcal], [952, 3100]);
  // «Вернуть мои»: the hand values back, and the difference is not asked about again.
  const back = await store.revertNutrition(`n:${TODAY}`);
  assert.deepEqual([back.source, back.kcal, back.prev], ['manual', 3100, null]);
  assert.deepEqual(store.diaryConflicts(), []);
  assert.deepEqual(stores(adapter.writes.at(-1)), ['kv', 'nutrition', 'outbox']);

  // ChatGPT's day for an older date with other numbers: listed, newest first; same numbers or a
  // date older than 60 days: not.
  await store.addFood({ itemId: 'st_lula', date: '2026-12-10' });
  await store.importNutrition([{ entry: { date: '2026-12-10', kcal: 2500, protein: 120, fat: 80, carbs: 300, status: 'final' }, rev: 'r1' }]);
  await store.addFood({ itemId: 'st_lula', date: '2026-12-09' });
  await store.importNutrition([{ entry: { date: '2026-12-09', kcal: 300, protein: 31, fat: 18, carbs: 2, status: 'final' }, rev: 'r2' }]);
  await store.addFood({ itemId: 'st_lula', date: '2026-10-01' });
  await store.importNutrition([{ entry: { date: '2026-10-01', kcal: 2500, status: 'final' }, rev: 'r3' }]);
  await store.addFood({ itemId: 'st_lula', date: TODAY });
  c = store.diaryConflicts();
  assert.deepEqual(c.map((x) => [x.date, x.record.source, x.diary.kcal]), [[TODAY, 'manual', 1252], ['2026-12-10', 'chatgpt', 300]]);
  assert.equal(store.diaryConflicts({ days: 90 }).length, 3);
  await assert.rejects(store.takeDiaryDay('2026-12-01'), /нет записей/);
});

test('«Закрыть день» / «Открыть день»: only a live day from the diary', async () => {
  const { store } = await setup();
  await store.addFood({ itemId: 'st_kiev' });
  assert.equal((await store.closeFoodDay(TODAY)).status, 'final');
  assert.equal((await store.addFood({ itemId: 'st_pure' })).action, 'update');
  assert.equal(day(store).status, 'final', 'an entry added later keeps the day closed');
  assert.equal((await store.openFoodDay(TODAY)).status, 'draft');
  const same = day(store);
  assert.equal(await store.openFoodDay(TODAY), same, 'already open: nothing written');
  await assert.rejects(store.closeFoodDay('2026-12-10'), /нет итога из дневника/);
  await store.saveNutrition({ date: '2026-12-10', kcal: 2000 });
  await assert.rejects(store.closeFoodDay('2026-12-10'), /нет итога из дневника/);
});

test('auto-final at the day start (07:00, then 05:00); a past day opened by hand stays open; nothing to do → no write', async () => {
  const { store, adapter, set } = await setup({ t0: at(16, 13, 0) });
  await store.addFood({ itemId: 'st_kiev' });
  assert.equal(await store.closeDiaryDays(), 0);
  assert.equal(store.state.kv.diaryFinalThrough, '2026-12-15');
  let n = adapter.writes.length;
  assert.equal(await store.closeDiaryDays(), 0);
  assert.equal(adapter.writes.length, n, 'every minute: no write when there is nothing to do');
  set(at(17, 6, 59));
  assert.equal(await store.closeDiaryDays(), 0);
  assert.deepEqual([day(store).status, adapter.writes.length], ['draft', n]);
  set(at(17, 7, 0));
  assert.equal(await store.closeDiaryDays(), 1);
  assert.deepEqual([day(store).status, store.state.kv.diaryFinalThrough], ['final', TODAY]);
  assert.equal(adapter.writes.length, n + 1, 'the day and kv in one write');
  assert.deepEqual(stores(adapter.writes.at(-1)), ['kv', 'nutrition', 'outbox']);
  n = adapter.writes.length;
  await Promise.all([store.closeDiaryDays(), store.closeDiaryDays()]);
  assert.equal(adapter.writes.length, n);

  // Opened again by hand: stays open on the next days until «Закрыть день».
  await store.openFoodDay(TODAY);
  set(at(18, 7, 30));
  assert.equal(await store.closeDiaryDays(), 0);
  assert.equal(day(store).status, 'draft');
  await store.closeFoodDay(TODAY);

  // Day start 05:00. Today's day closed and opened again closes at the next day start.
  await store.setKV({ nutritionDayStart: 5 });
  await store.addFood({ itemId: 'st_lula' });
  const d18 = '2026-12-18';
  await store.closeFoodDay(d18);
  await store.openFoodDay(d18);
  set(at(19, 4, 59));
  assert.equal(await store.closeDiaryDays(), 0);
  assert.equal(day(store, d18).status, 'draft');
  set(at(19, 5, 0));
  assert.equal(await store.closeDiaryDays(), 1);
  assert.deepEqual([day(store, d18).status, store.state.kv.diaryFinalThrough], ['final', d18]);
  // Days of other sources are never touched.
  await store.saveNutrition({ date: '2026-12-19', kcal: 2000, status: 'draft' });
  set(at(21, 9, 0));
  assert.equal(await store.closeDiaryDays(), 0);
  assert.equal(day(store, '2026-12-19').status, 'draft');
});

test('a failed write leaves nothing: neither the entry nor its day', async () => {
  const { store, adapter } = await setup();
  await store.addFood({ itemId: 'st_kiev' });
  const before = { log: new Map(store.state.foodLog), day: day(store), outbox: new Map(store.state.outbox) };
  adapter.fail = true;
  await assert.rejects(store.addFood({ itemId: 'st_pure' }), /диск занят/);
  assert.deepEqual(new Map(store.state.foodLog), before.log);
  assert.equal(store.foodEntries(TODAY).length, 1);
  assert.equal(day(store), before.day);
  assert.deepEqual(new Map(store.state.outbox), before.outbox);
  adapter.fail = false;
  await store.addFood({ itemId: 'st_pure' });
  assert.equal(day(store).kcal, 692);
});

test('backup: the catalog and the diary go out and come back; a phone loads them again from its storage', async () => {
  const { store, adapter } = await setup();
  await store.savePreset('sw_sub', { name: 'Сырный', choice: { bread: 'cheesy' } });
  await store.addFood({ itemId: 'sw_sub', presetId: 'my', opts: { eaten: { ranch: 50 }, pct: 75 } });
  await store.addFood({ itemId: 'bg_cola' });
  const backup = JSON.parse(JSON.stringify(store.exportAll()));
  assert.deepEqual([backup.foodItems.length, backup.foodLog.length, backup.nutrition.length], [13, 2, 1]);

  const other = createStore(memoryAdapter(), { now: () => at(16, 14) });
  await other.load();
  await other.importBackup(backup);
  for (const entity of ['foodItems', 'foodLog', 'nutrition']) {
    assert.deepEqual([...other.state[entity].values()], [...store.state[entity].values()], entity);
    for (const r of other.state[entity].values()) assert.ok(other.state.outbox.has(`${entity}:${r.id}`), `${entity} queued for the sheet`);
  }
  // The same backup again changes nothing.
  assert.deepEqual(await other.importBackup(backup), { changed: 0 });

  const reloaded = createStore(adapter, { now: () => at(16, 14) });
  await reloaded.load();
  assert.deepEqual([...reloaded.state.foodItems.values()], [...store.state.foodItems.values()]);
  assert.deepEqual([...reloaded.state.foodLog.values()], [...store.state.foodLog.values()]);
  assert.equal(reloaded.foodEntries(TODAY).length, 2);
});

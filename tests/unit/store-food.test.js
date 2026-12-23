// The food diary in the store: the catalog (import with undo, elements, presets), what was eaten (one
// tap, amounts, edits, deletes) and the nutrition record of the day written with it in one
// transaction, «Пересчитать по каталогу», a day of another source (conflict, «Оставить запись»,
// «Взять из дневника», «Вернуть мои»), «Закрыть / Открыть день», the auto-final by the accounting
// day, entries from the sheet summing their days, a backup. Synthetic catalog
// (tests/fixtures/synthetic/food-catalog.csv) and a fake clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from '../../app/js/data/store.js';
import { memoryAdapter, idbAdapter, STORES, DB_VERSION } from '../../app/js/data/db.js';
import { parseCatalogCsv, planCatalogImport, catalogToCsv, pickSets } from '../../app/js/lib/food.js';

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
  // Both days follow, as on the phone that moved it: today's diary day goes, the 15th is made (final).
  assert.deepEqual([day(store).deleted, day(store, '2026-12-15').kcal, day(store, '2026-12-15').status, day(store, '2026-12-15').deleted], [true, 384, 'final', false]);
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

// Fix: an edit of an eaten entry re-priced it by the current catalog and took the catalog's new name
// and place even when only the amount or «съел %» changed (or nothing: «Сохранить» as it was).
test('an eaten entry edited after the catalog changed: amount or «съел %» only → the snapshot scaled, name and place stay; other options → the current catalog', async () => {
  const { store, set } = await setup({ t0: at(15, 13, 0) });
  const D = '2026-12-15';
  const kiev = (await store.addFood({ itemId: 'st_kiev' })).entry;
  const sub = (await store.addFood({ itemId: 'sw_sub', presetId: 'my' })).entry;
  assert.deepEqual([kiev.kcal, sub.kcal, day(store, D).kcal], [512, 1020, 1532]);
  set(at(16, 12, 0));
  await store.saveFoodItem({ name: 'Котлета NEW', place: 'Другое место', kcal: 700, protein: 40 }, { id: 'st_kiev' });
  await store.saveFoodItem({ kcal: 400 }, { id: 'sw_sub' });

  // The amount sheet sends its whole state; only «½» was chosen.
  const sheet = { choice: {}, eaten: {}, pct: 100 };
  let e = await store.updateFood(kiev.id, { qty: 0.5, opts: sheet });
  assert.deepEqual([e.name, e.place, e.qty, ...values(e), e.opts, e.time, e.at], ['Котлета по-киевски', 'Столовая Тест', 0.5, 256, 12.6, 15, 9.2, null, '13:00', kiev.at]);
  // «Сохранить» with nothing changed, «съел 50%», the amount back to 1 (no options to take as a change).
  assert.equal((await store.updateFood(kiev.id, { qty: 0.5, opts: sheet })).kcal, 256);
  assert.deepEqual([...values(await store.updateFood(kiev.id, { qty: 0.5, opts: { ...sheet, pct: 50 } }))], [128, 6.3, 7.5, 4.6]);
  e = await store.updateFood(kiev.id, { qty: 1 });
  assert.deepEqual([e.name, e.qty, e.kcal, e.opts], ['Котлета по-киевски', 1, 256, { pct: 50 }]);

  // The sub with its preset: twice the amount, the same options → 2 × the snapshot.
  const same = { choice: sub.opts.choice, eaten: {}, pct: 100, preset: 'my' };
  e = await store.updateFood(sub.id, { qty: 2, opts: same });
  assert.deepEqual([e.name, ...values(e)], ['Сэндвич Курица терияки · Мой саб', 2040, 91.2, 84.8, 222]);
  // «Чесночный ранч» 50%: the options changed → the current catalog (base 400), the name of the entry stays.
  e = await store.updateFood(sub.id, { qty: 2, opts: { ...same, eaten: { ranch: 50 } } });
  assert.deepEqual([e.name, e.place, ...values(e), e.opts.eaten, e.opts.preset], ['Сэндвич Курица терияки · Мой саб', 'Сэндвич-бар Тест', 1996, 89.2, 73, 220.6, { ranch: 50 }, 'my']);
  // Then only «съел 50%»: the new snapshot is scaled.
  e = await store.updateFood(sub.id, { qty: 2, opts: { ...same, eaten: { ranch: 50 }, pct: 50 } });
  assert.deepEqual([...values(e)], [998, 44.6, 36.5, 110.3]);
  // A choice that is not allowed is refused only when it is a change.
  await assert.rejects(store.updateFood(sub.id, { opts: { ...same, choice: { ...same.choice, bread: null } } }), /Хлеб: выберите 1/);
  assert.equal(day(store, D).kcal, 256 + 998);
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

// Fix: after «Взять из дневника» over a day entered by hand, deleting the day's last diary entry
// deleted the record and the hand values in its `prev`; «Вернуть» made the day again without them.
test('«Взять из дневника», then the last entry deleted: the hand-entered day comes back; the entry back → two sums', async () => {
  const { store, adapter, tick } = await setup();
  await store.saveNutrition({ date: TODAY, kcal: 3000, protein: 150, fat: 90, carbs: 380, status: 'draft', comment: 'вручную' });
  const e = (await store.addFood({ itemId: 'st_kiev' })).entry;
  tick(1000);
  const took = await store.takeDiaryDay(TODAY);
  assert.deepEqual([took.source, took.kcal, took.prev.kcal], ['diary', 512, 3000]);
  tick(1000);
  await store.deleteFood(e.id);
  let d = day(store);
  assert.deepEqual([d.deleted, d.source, ...values(d), d.status, d.comment, d.prev], [false, 'manual', 3000, 150, 90, 380, 'draft', 'вручную', null]);
  assert.ok(d.updatedAt > took.updatedAt);
  assert.deepEqual(stores(adapter.writes.at(-1)), ['foodLog', 'nutrition', 'outbox', 'outbox'], 'with the entry, in one write');
  assert.deepEqual(store.diaryConflicts(), []);
  // «Вернуть» the entry: the hand-entered day stays, the difference is asked about.
  tick(1000);
  await store.restoreFood(e.id);
  assert.equal(day(store), d);
  assert.deepEqual(store.diaryConflicts().map((c) => [c.date, c.diary.kcal, c.record.kcal, c.record.source]), [[TODAY, 512, 3000, 'manual']]);
  // Taken again and the entry deleted again: the same hand values come back once more.
  await store.takeDiaryDay(TODAY);
  await store.deleteFood(e.id);
  d = day(store);
  assert.deepEqual([d.deleted, d.source, d.kcal, d.prev], [false, 'manual', 3000, null]);
});

// Fix: «Взять из дневника» kept the status of the record it replaced: on a past day over ChatGPT's
// draft the diary day stayed a draft for good (the auto-final had already passed that date).
test('«Взять из дневника» the next morning over a draft: the past day is final and stays final; today is a draft', async () => {
  const { store, set } = await setup({ t0: at(15, 13, 0) });
  const D = '2026-12-15';
  await store.importNutrition([{ entry: { date: D, kcal: 1500, protein: 80, status: 'draft' }, rev: 'r1' }]);
  await store.addFood({ itemId: 'st_kiev' });
  await store.addFood({ itemId: 'st_lula' });
  assert.deepEqual([day(store, D).source, day(store, D).status], ['chatgpt', 'draft']);
  set(at(16, 8, 0));
  await store.closeDiaryDays();
  const took = await store.takeDiaryDay(D);
  assert.deepEqual([took.source, took.status, took.kcal], ['diary', 'final', 812]);
  for (const t of [at(16, 9, 0), at(17, 8, 0), at(20, 8, 0)]) {
    set(t);
    await store.closeDiaryDays();
  }
  assert.deepEqual([day(store, D).source, day(store, D).status], ['diary', 'final']);
  // Today over a day closed by hand: a draft until the day is over.
  await store.saveNutrition({ date: '2026-12-20', kcal: 2500, status: 'final' });
  await store.addFood({ itemId: 'st_pure' });
  const t = await store.takeDiaryDay('2026-12-20');
  assert.deepEqual([t.source, t.status, t.kcal, t.prev.status], ['diary', 'draft', 180, 'final']);
});

// Fix: a file whose sandwich has presets (the fixture's «Мой саб»), imported again after a preset was
// made in the app, was «отличаются: options» and, ticked, dropped the app's preset.
test('the fixture again after a preset made in the app: «совпадают: 13», nothing written; a changed sandwich keeps both presets', async () => {
  const { store, adapter } = await setup();
  await store.savePreset('sw_sub', { name: 'Тестовый', choice: { bread: 'cheesy', sauce: ['ranch'] } });
  const plan = planCatalogImport(parseCatalogCsv(CSV), store.state.foodItems);
  assert.deepEqual([plan.add.length, plan.same.length, plan.changed.length], [0, 13, 0]);
  const n = adapter.writes.length;
  assert.deepEqual(Object.values(await store.importFoodCatalog(ITEMS)).slice(0, 2), [0, 0]);
  assert.equal(adapter.writes.length, n, 'nothing written');
  const changed = parseCatalogCsv(CSV.replace(',382,21.1,', ',390,21.1,'));
  const plan2 = planCatalogImport(changed, store.state.foodItems);
  assert.deepEqual(plan2.changed.map((c) => [c.item.id, c.fields]), [['sw_sub', ['kcal']]]);
  const r = await store.importFoodCatalog(plan2.changed.map((c) => c.item));
  assert.deepEqual([r.added, r.replaced], [0, 1]);
  const sub = store.state.foodItems.get('sw_sub');
  assert.deepEqual([sub.kcal, sub.options.presets.map((p) => p.name)], [390, ['Мой саб', 'Тестовый']]);
  // The element of the file as it is (not the plan's) keeps them too.
  const kcal400 = changed.rows.map((x) => x.item).find((i) => i.id === 'sw_sub');
  await store.importFoodCatalog([{ ...kcal400, kcal: 400 }]);
  assert.deepEqual(store.state.foodItems.get('sw_sub').options.presets.map((p) => p.name), ['Мой саб', 'Тестовый']);
  // Undo gives back what was there, the app's preset included.
  await store.undoFoodImport(store.state.kv.foodImports.at(-1).batch);
  assert.deepEqual([store.state.foodItems.get('sw_sub').kcal, store.state.foodItems.get('sw_sub').options.presets.length], [390, 2]);
});

// Fix: diary entries that came from the sheet (another phone, a cell edited in App_FoodLog) did not
// recompute the day: the day said 692 while its entries summed to 780.
test('diary entries from the sheet recompute their days, with the outbox; the same sum or another source writes nothing; a backup the same', async () => {
  const { store, adapter, tick } = await setup();
  const a = (await store.addFood({ itemId: 'st_kiev' })).entry;
  const b = (await store.addFood({ itemId: 'st_pure' })).entry;
  assert.equal(day(store).kcal, 692);
  await store.ack([...store.state.outbox.values()]); // synced
  tick(5000);
  await store.applyRemote({ foodLog: [{ ...a, kcal: 600, updatedAt: a.updatedAt + 5000 }] });
  let d = day(store);
  assert.deepEqual([...values(d), d.source, d.status], [780, 29.1, 36, 45.4, 'diary', 'draft']);
  let ops = adapter.writes.at(-1);
  assert.deepEqual(stores(ops), ['foodLog', 'nutrition', 'outbox'], 'the entry and its day in one write');
  assert.deepEqual(queued(ops), [`nutrition:n:${TODAY}`], 'only the day goes to the sheet');
  assert.deepEqual(store.diaryConflicts(), []);

  // Another phone's entry together with its day of the same sum: nothing more to send (no ping-pong).
  await store.ack([...store.state.outbox.values()]);
  tick(1000);
  const c = { ...b, id: 'fl_other', itemId: 'st_lula', name: 'Люля-кебаб из курицы', kcal: 300, protein: 31, fat: 18, carbs: 2, updatedAt: d.updatedAt + 500 };
  await store.applyRemote({ foodLog: [c], nutrition: [{ ...d, kcal: 1080, protein: 60.1, fat: 54, carbs: 47.4, updatedAt: d.updatedAt + 600 }] });
  assert.equal(day(store).kcal, 1080);
  assert.deepEqual(stores(adapter.writes.at(-1)), ['foodLog', 'nutrition']);
  assert.equal(store.state.outbox.size, 0);
  // The same records again: nothing written at all.
  const n = adapter.writes.length;
  await store.applyRemote({ foodLog: [c] });
  assert.equal(adapter.writes.length, n);

  // A new past day from the sheet: created final; its only entry deleted there: the day goes.
  tick(1000);
  const past = { ...c, id: 'fl_past', date: '2026-12-14', updatedAt: c.updatedAt + 1000 };
  await store.applyRemote({ foodLog: [past] });
  assert.deepEqual([day(store, '2026-12-14').status, day(store, '2026-12-14').kcal], ['final', 300]);
  await store.applyRemote({ foodLog: [{ ...past, deleted: true, updatedAt: past.updatedAt + 1 }] });
  assert.equal(day(store, '2026-12-14').deleted, true);
  // An entry moved to another date: both days follow.
  tick(1000);
  await store.applyRemote({ foodLog: [{ ...store.state.foodLog.get(c.id), date: '2026-12-15', updatedAt: past.updatedAt + 1000 }] });
  assert.deepEqual([day(store).kcal, day(store, '2026-12-15').kcal, day(store, '2026-12-15').status], [780, 300, 'final']);

  // A day entered by hand: an entry from the sheet is a conflict, the hand values stay and nothing is sent.
  await store.saveNutrition({ date: '2026-12-13', kcal: 2500, protein: 140 });
  await store.ack([...store.state.outbox.values()]);
  const manual = day(store, '2026-12-13');
  tick(1000);
  await store.applyRemote({ foodLog: [{ ...c, id: 'fl_hand', date: '2026-12-13', updatedAt: manual.updatedAt + 1000 }] });
  assert.equal(day(store, '2026-12-13'), manual);
  assert.equal(store.state.outbox.size, 0);
  assert.deepEqual(store.diaryConflicts().map((x) => [x.date, x.diary.kcal, x.record.kcal]), [['2026-12-13', 300, 2500]]);

  // A backup with entries and no day records (or stale ones): the days are made, queued for the sheet.
  const backup = JSON.parse(JSON.stringify(store.exportAll()));
  const other = createStore(memoryAdapter(), { now: () => at(16, 18) });
  await other.load();
  await other.importBackup({ ...backup, nutrition: backup.nutrition.filter((r) => r.date !== TODAY).map((r) => (r.date === '2026-12-15' ? { ...r, kcal: 1 } : r)) });
  assert.deepEqual([other.state.nutrition.get(`n:${TODAY}`).kcal, other.state.nutrition.get('n:2026-12-15').kcal], [780, 300]);
  assert.ok(other.state.outbox.has(`nutrition:n:${TODAY}`));
  assert.equal(other.state.nutrition.get('n:2026-12-13').kcal, 2500, 'the hand-entered day stays');
  // The same backup on a phone that has it all: nothing changes.
  assert.deepEqual(await store.importBackup(backup), { changed: 0 });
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

// The set of the sandwich bar and the canteen, as the picker gives it.
const LUNCH = [{ itemId: 'st_kiev', qty: 1, opts: null }, { itemId: 'st_pure', qty: 2, opts: null }, { itemId: 'st_lula', qty: 1, opts: null }];

test('a set in one tap: an entry per part and the day in one write; the order kept; «Отменить» puts the day back', async () => {
  const { store, adapter, tick } = await setup();
  await store.addFood({ itemId: 'bg_cola' });
  const before = values(day(store));
  tick(60000);
  adapter.writes.length = 0;
  const { entries, action } = await store.addFoodSet({ parts: [...LUNCH, { itemId: 'sw_sub', qty: 1, opts: { preset: 'my', pct: 50 } }] });
  assert.equal(action, 'update');
  assert.equal(adapter.writes.length, 1, 'one transaction');
  assert.deepEqual(stores(adapter.writes[0]), ['foodLog', 'foodLog', 'foodLog', 'foodLog', 'nutrition', 'outbox', 'outbox', 'outbox', 'outbox', 'outbox']);
  assert.deepEqual(entries.map((e) => e.at - entries[0].at), [0, 0, 0, 0], 'none is later than now: «Частое» and the sets see them all at once');
  assert.deepEqual([...entries].reverse().sort((a, b) => (a.id < b.id ? -1 : 1)).map((e) => e.id), entries.map((e) => e.id), 'the ids keep the order after a reload');
  assert.equal(entries[0].at, at(16, 13, 6));
  assert.deepEqual(entries.map((e) => [e.name, e.qty, e.kcal, e.date, e.time, e.deleted]), [
    ['Котлета по-киевски', 1, 512, TODAY, '13:06', false], ['Картофельное пюре', 2, 360, TODAY, '13:06', false], ['Люля-кебаб из курицы', 1, 300, TODAY, '13:06', false],
    ['Сэндвич Курица терияки · Мой саб', 1, 1020, TODAY, '13:06', false],
  ]);
  assert.deepEqual(store.foodEntries(TODAY).slice(1).map((e) => e.id), entries.map((e) => e.id));
  assert.equal(day(store).kcal, 210 + 512 + 360 + 300 + 1020);

  // «Отменить»: one write; again nothing; one of them already deleted is skipped.
  const ids = entries.map((e) => e.id);
  tick(1000);
  await store.deleteFood(ids[0]);
  adapter.writes.length = 0;
  assert.deepEqual((await store.deleteFoods(ids)).map((e) => e.id), ids.slice(1));
  assert.equal(adapter.writes.length, 1);
  assert.deepEqual(values(day(store)), before);
  assert.deepEqual(await store.deleteFoods(ids), []);
  assert.equal(adapter.writes.length, 1);
  await store.restoreFoods([...ids, ids[0]]);
  assert.equal(adapter.writes.length, 2);
  assert.equal(day(store).kcal, 2402);
  assert.deepEqual(await store.restoreFoods(ids), []);
  await assert.rejects(store.deleteFoods([ids[0], 'fl_none']), /Записи нет/);
  assert.equal(store.state.foodLog.get(ids[0]).deleted, false);
});

test('a set as the first food of the day, on a past day and before the day start; undone, the day is gone or by hand again', async () => {
  const { store, set, tick } = await setup();
  const r = await store.addFoodSet({ parts: LUNCH });
  assert.equal(r.action, 'create');
  await store.deleteFoods(r.entries.map((e) => e.id));
  assert.equal(day(store).deleted, true);
  // A day by hand replaced by the diary comes back by hand.
  await store.saveNutrition({ date: '2026-12-14', kcal: 2500, protein: 150, fat: 80, carbs: 250, status: 'final' });
  tick(1000);
  const past = await store.addFoodSet({ parts: LUNCH, date: '2026-12-14' });
  assert.equal(past.action, 'conflict');
  assert.deepEqual(past.entries.map((e) => e.date), ['2026-12-14', '2026-12-14', '2026-12-14']);
  await store.takeDiaryDay('2026-12-14');
  await store.deleteFoods(past.entries.map((e) => e.id));
  assert.deepEqual([day(store, '2026-12-14').source, day(store, '2026-12-14').kcal], ['manual', 2500]);
  set(at(17, 2));
  assert.equal((await store.addFoodSet({ parts: LUNCH })).entries[0].date, TODAY);
});

test('a set that cannot be written writes nothing: a part gone, a choice missing, a wrong amount or date, a failed write', async () => {
  const { store, adapter } = await setup();
  await store.addFood({ itemId: 'st_kiev' });
  const count = adapter.writes.length;
  const before = { log: new Map(store.state.foodLog), day: day(store), outbox: new Map(store.state.outbox) };
  const untouched = () => {
    assert.deepEqual(new Map(store.state.foodLog), before.log);
    assert.equal(store.foodEntries(TODAY).length, 1);
    assert.equal(day(store), before.day);
    assert.deepEqual(new Map(store.state.outbox), before.outbox);
  };
  await assert.rejects(store.addFoodSet({ parts: [...LUNCH, { itemId: 'nope', qty: 1, opts: null }] }), /«nope»: нет в каталоге/);
  await assert.rejects(store.addFoodSet({ parts: [...LUNCH, { itemId: 'sw_sub', qty: 1, opts: null }] }), /«Сэндвич Курица терияки»: варианты изменились/);
  await assert.rejects(store.addFoodSet({ parts: [LUNCH[0], { ...LUNCH[1], qty: 0 }] }), /Количество/);
  await assert.rejects(store.addFoodSet({ parts: LUNCH, date: '32.13.2026' }), /Неверная дата/);
  await assert.rejects(store.addFoodSet({ parts: [] }), /нет блюд/);
  untouched();
  adapter.fail = true;
  await assert.rejects(store.addFoodSet({ parts: LUNCH }), /диск занят/);
  untouched();
  assert.equal(adapter.writes.length, count);
  adapter.fail = false;
  // An archived dish can still be eaten.
  await store.archiveFoodItem('st_lula');
  assert.equal((await store.addFoodSet({ parts: LUNCH })).entries.length, 3);
  const deleted = { ...store.state.foodItems.get('st_lula'), deleted: true, updatedAt: at(17, 1) };
  await store.applyRemote({ foodItems: [deleted] });
  await assert.rejects(store.addFoodSet({ parts: LUNCH }), /«Люля-кебаб из курицы»: нет в каталоге/);
});

test('a saved set: from the diary, edited keeping id, tags and note, deleted and back; the diary does not change; CSV out and in', async () => {
  const { store, adapter, tick } = await setup();
  await store.addFoodSet({ parts: LUNCH });
  tick(60000);
  const pick = () => pickSets(store.state.foodLog, store.state.foodItems, { now: at(16, 14) });
  const [h] = pick().history;
  assert.deepEqual(h.parts, LUNCH);
  adapter.writes.length = 0;
  const s = await store.saveFoodSet({ name: 'Обед', place: h.place, parts: h.parts });
  assert.equal(adapter.writes.length, 1);
  assert.deepEqual([s.id, s.kind, s.kcal, s.protein, s.confidence, s.source, s.deleted], ['u_obed', 'set', 1172, 64.1, 'medium', 'manual', false]);
  assert.deepEqual(pick().saved.map((x) => [x.item.id, x.count]), [['u_obed', 1]]);
  assert.deepEqual(pick().history, []);

  await store.saveFoodItem({ tags: 'после зала', note: 'заметка' }, { id: s.id });
  const edited = await store.saveFoodSet({ id: s.id, name: 'Обед 2', place: '', parts: LUNCH.slice(0, 2) });
  assert.deepEqual([edited.id, edited.name, edited.place, edited.tags, edited.note, edited.kcal, edited.options.items.length], [s.id, 'Обед 2', '', 'после зала', 'заметка', 872, 2]);

  const csv = parseCatalogCsv(catalogToCsv(store.state.foodItems));
  assert.deepEqual(csv.errors, []);
  assert.equal(planCatalogImport(csv, store.state.foodItems).same.length, 14);
  const other = createStore(memoryAdapter(), { now: () => at(16, 14) });
  await other.load();
  await other.importFoodCatalog(csv.rows.map((r) => r.item));
  assert.deepEqual(other.state.foodItems.get(s.id).options, edited.options);

  const log = new Map(store.state.foodLog);
  const kcal = day(store).kcal;
  assert.equal((await store.setFoodSetDeleted(s.id, true)).deleted, true);
  assert.deepEqual(pick().saved, []);
  await assert.rejects(store.saveFoodSet({ id: s.id, name: 'Обед', place: '', parts: LUNCH }), /Набор не найден/);
  assert.equal((await store.setFoodSetDeleted(s.id, false)).deleted, false);
  assert.equal(pick().saved.length, 1);
  assert.deepEqual([new Map(store.state.foodLog), day(store).kcal], [log, kcal]);

  await assert.rejects(store.saveFoodSet({ name: 'Одно', place: '', parts: LUNCH.slice(0, 1) }), /В наборе нужно хотя бы 2 блюда/);
  await assert.rejects(store.saveFoodSet({ name: 'Т', place: '', parts: [...LUNCH, { itemId: 'nope', qty: 1 }] }), /«nope»: нет в каталоге/);
  await assert.rejects(store.saveFoodSet({ id: 'st_kiev', name: 'Т', place: '', parts: LUNCH }), /Набор не найден/);
  await assert.rejects(store.setFoodSetDeleted('st_kiev', true), /Набор не найден/);
  assert.equal(store.state.foodItems.get('st_kiev').kind, 'dish');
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

test('a paste from ChatGPT: written in one transaction by the catalog as it is now, undone as an import', async () => {
  const { store, adapter, tick } = await setup();
  const block = (name, kcal = 520) => `Блюдо: ${name}\nПорция: 350 г\nКкал: ${kcal} · Белки: 38 · Жиры: 14 · Углеводы: 58`;
  const pure = store.state.foodItems.get('st_pure');
  const text = [block('Гречка с курицей'), `${block(pure.name.toUpperCase())}\nМесто: ${pure.place}`, block('Суп', 900), block('Гречка с курицей')].join('\n');
  const writes = adapter.writes.length;
  const r = await store.importFoodPaste(text);
  assert.deepEqual({ ...r, batch: '' }, { create: 1, update: 1, same: 1, reject: 1, written: 2, batch: '' });
  assert.equal(adapter.writes.length, writes + 1);
  const made = [...store.state.foodItems.values()].find((i) => i.name === 'Гречка с курицей');
  assert.deepEqual([made.kind, made.source, made.confidence, made.portion, made.kcal, made.deleted], ['home', 'chatgpt', 'low', 350, 520, false]);
  assert.ok(store.state.outbox.has(`foodItems:${made.id}`), 'queued for the sheet');
  assert.deepEqual([store.state.foodItems.get('st_pure').kcal, store.state.foodItems.get('st_pure').kind], [520, pure.kind]);
  assert.equal(store.state.kv.foodImports.at(-1).file, 'ChatGPT');

  // The same text again writes nothing.
  tick(1000);
  const again = await store.importFoodPaste(text);
  assert.deepEqual([again.create, again.update, again.same, again.reject, again.written], [0, 0, 3, 1, 0]);
  assert.equal(adapter.writes.length, writes + 1);

  assert.equal(await store.undoFoodImport(r.batch), 2);
  assert.equal(store.state.foodItems.get(made.id).deleted, true);
  assert.deepEqual([store.state.foodItems.get('st_pure').name, store.state.foodItems.get('st_pure').kcal], [pure.name, pure.kcal]);
  // The deleted element's id is used again.
  tick(1000);
  assert.equal((await store.importFoodPaste(block('Гречка с курицей'))).create, 1);
  assert.equal(store.state.foodItems.get(made.id).deleted, false);
});

// The food diary of the app (store + sync) through the real Code.gs: a catalog of 570 elements and a
// day of entries reach App_FoodCatalog / App_FoodLog / App_Nutrition (source diary) once and reach a
// second phone; a phone offline sends everything in one sync; with the API 6 script (v1.8.0) the
// catalog, the diary and the day summed from it wait on the phone without an error while a set still
// goes, and go up after the Code.gs update; the v1.8.0 app next to v1.9 on API 7 receives the diary
// day, and its hand edit is shown on v1.9 as a conflict, never overwritten; two phones adding to the
// same day offline end with one day that sums every entry. Synthetic data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGas } from '../helpers/fake-gas.js';
import { createStore } from '../../app/js/data/store.js';
import { memoryAdapter } from '../../app/js/data/db.js';
import { createSync } from '../../app/js/data/sync.js';
import { parseCatalogCsv } from '../../app/js/lib/food.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const API6 = fs.readFileSync(path.join(ROOT, 'tests/fixtures/apps-script/Code.api6.gs'), 'utf8');
const CSV = fs.readFileSync(path.join(ROOT, 'tests/fixtures/synthetic/food-catalog.csv'), 'utf8');
const ITEMS = parseCatalogCsv(CSV).rows.map((r) => r.item);
const D1 = '2026-12-10';

// One clock for every phone in a file, a few ms per action; `day` moves it to a local time.
let clock = new Date(2026, 11, 10, 12, 0).getTime();
const now = () => (clock += 17);
const setTime = (d, h, m = 0) => (clock = new Date(2026, 11, d, h, m).getTime());

// 13 dishes of the synthetic catalog and invented ones up to `n`: drinks per 100 ml, archived ones.
function catalog(n = 570) {
  const out = [...ITEMS];
  for (let i = out.length; i < n; i++) {
    const drink = i % 7 === 0;
    out.push({
      id: `syn_${i}`, name: `Тестовое блюдо ${i}`, place: `Кафе Тест ${i % 15}`, kind: drink ? 'drink' : 'dish', unit: drink ? 'ml' : 'portion',
      portion: drink ? 330 : 200 + (i % 50), per: drink ? '100' : 'portion', kcal: drink ? 40 + (i % 20) : 150 + (i % 400),
      protein: drink ? 0 : 5 + (i % 30), fat: drink ? null : 3 + (i % 25), carbs: drink ? 10.5 : 10 + (i % 60), defaultQty: drink ? 500 : null,
      options: null, source: 'restaurant', confidence: ['high', 'medium', 'low'][i % 3], note: i % 10 ? '' : 'Синтетическая заметка, с запятой',
      tags: i % 5 ? '' : 'после зала', archived: i % 50 === 1,
    });
  }
  return out;
}

const requests = (gas) => {
  const log = [];
  const transport = async (_u, p) => {
    const sent = JSON.parse(JSON.stringify(p));
    log.push(sent);
    return gas.post(sent);
  };
  return { log, transport };
};
async function phone(gas, token, transport = requests(gas).transport) {
  const store = createStore(memoryAdapter(), { now });
  await store.load();
  await store.setKV({ sync: { url: 'https://example/exec', token } });
  return { store, sync: createSync(store, { transport, now }) };
}
async function v180(gas, token) {
  const old = await import('../fixtures/releases/2aff303/js/data/store.js');
  const oldDb = await import('../fixtures/releases/2aff303/js/data/db.js');
  const oldSync = await import('../fixtures/releases/2aff303/js/data/sync.js');
  const store = old.createStore(oldDb.memoryAdapter(), { now });
  await store.load();
  await store.setKV({ sync: { url: 'https://example/exec', token } });
  return { store, sync: oldSync.createSync(store, { transport: requests(gas).transport, now }) };
}
function rows(gas, name) {
  const sh = gas.sheet(name);
  if (!sh) return [];
  const [head, ...data] = sh.rows();
  return data.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}
const day = (store, date = D1) => store.state.nutrition.get(`n:${date}`);
const values = (r) => [r.kcal, r.protein, r.fat, r.carbs];
const pushed = (req) => Object.fromEntries(Object.entries(req.push || {}).filter(([, v]) => Array.isArray(v) && v.length).map(([k, v]) => [k, v.length]));
const sorted = (map) => [...map.values()].sort((a, b) => a.id.localeCompare(b.id));

// The day of the owner: the cutlet, the sub with his preset and the ranch half eaten, cola 500 ml, a powder.
async function eat(store) {
  await store.addFood({ itemId: 'st_kiev' });
  await store.addFood({ itemId: 'sw_sub', presetId: 'my', opts: { eaten: { ranch: 50 } } });
  await store.addFood({ itemId: 'bg_cola' });
  await store.addFood({ itemId: 'mg_amylo' });
}

test('570 elements and a day of entries reach the sheet once (the day as source diary) and a second phone', async () => {
  setTime(10, 13, 0);
  const gas = createGas();
  const token = gas.call('setup');
  const a = await phone(gas, token);
  const res = await a.store.importFoodCatalog(catalog(), { file: 'catalog.csv' });
  assert.deepEqual([res.added, res.replaced], [570, 0]);
  await eat(a.store);
  assert.deepEqual(values(day(a.store)), [512 + 962 + 210 + 180, 25.1 + 44.6 + 0 + 0, 30 + 36.5 + 0 + 0, 18.4 + 110.3 + 53 + 45].map((v) => Math.round(v * 10) / 10));
  await a.sync.syncNow();
  assert.deepEqual([a.sync.status.state, a.sync.status.error, a.sync.status.pending, a.sync.status.waiting], ['idle', null, 0, 0]);
  assert.equal(a.store.state.outbox.size, 0);

  const cat = rows(gas, 'App_FoodCatalog');
  assert.equal(cat.length, 570);
  assert.equal(new Set(cat.map((r) => r.id)).size, 570);
  const log = rows(gas, 'App_FoodLog');
  assert.deepEqual(log.map((r) => [r.name, r.qty, r.unit, r.kcal]), [
    ['Котлета по-киевски', 1, 'portion', 512],
    ['Сэндвич Курица терияки · Мой саб', 1, 'portion', 962],
    ['Кола', 500, 'ml', 210],
    ['Амилопектин', 50, 'g', 180],
  ]);
  let n = rows(gas, 'App_Nutrition');
  assert.deepEqual(n.map((r) => [r.id, r.kcal, r.protein_g, r.status, r.source]), [[`n:${D1}`, 1864, 69.7, 'draft', 'diary']]);
  // Synced again: no row twice.
  await a.sync.syncNow();
  assert.deepEqual([rows(gas, 'App_FoodCatalog').length, rows(gas, 'App_FoodLog').length, rows(gas, 'App_Nutrition').length], [570, 4, 1]);

  // A second phone gets the catalog (options and presets too), the entries and the day.
  const b = await phone(gas, token);
  await b.sync.syncNow();
  assert.equal(b.sync.status.state, 'idle');
  assert.equal(b.store.state.foodItems.size, 570);
  assert.deepEqual(b.store.state.foodItems.get('sw_sub').options, a.store.state.foodItems.get('sw_sub').options);
  assert.deepEqual(b.store.state.foodItems.get('syn_14'), a.store.state.foodItems.get('syn_14'));
  assert.deepEqual(sorted(b.store.state.foodLog), sorted(a.store.state.foodLog));
  const bd = day(b.store);
  assert.deepEqual([bd.source, bd.status, ...values(bd)], ['diary', 'draft', ...values(day(a.store))]);
  assert.deepEqual(b.store.diaryConflicts(), []);
  assert.equal(b.store.state.outbox.size, 0, 'nothing received is sent back');

  // The second phone adds a sauce: its day goes with it; the first phone gets both.
  const sauce = await b.store.addFood({ itemId: 'bg_sauce_cheese', opts: { pct: 50 } });
  assert.deepEqual([sauce.action, sauce.entry.kcal, day(b.store).kcal], ['update', 40, 1904]);
  await b.sync.syncNow();
  await a.sync.syncNow();
  assert.equal(a.store.state.foodLog.get(sauce.entry.id).kcal, 40);
  assert.equal(day(a.store).kcal, 1904);
  assert.equal(a.store.foodEntries(D1).length, 5);
  n = rows(gas, 'App_Nutrition');
  assert.deepEqual([n.length, n[0].kcal, rows(gas, 'App_FoodLog').length], [1, 1904, 5]);
});

test('offline: entries added, changed and deleted on the phone go up in one sync, with the day as it is now', async () => {
  setTime(10, 19, 0);
  const gas = createGas();
  const token = gas.call('setup');
  const net = requests(gas);
  let online = false;
  const a = await phone(gas, token, async (u, p) => {
    if (!online) throw new TypeError('Load failed');
    return net.transport(u, p);
  });
  await a.store.importFoodCatalog(ITEMS);
  await eat(a.store);
  const kiev = a.store.foodEntries(D1)[0];
  await a.store.updateFood(kiev.id, { qty: 0.5 });
  const cola = a.store.foodEntries(D1).find((e) => e.itemId === 'bg_cola');
  await a.store.deleteFood(cola.id);
  await a.sync.syncNow();
  assert.equal(a.sync.status.state, 'offline');
  assert.equal(a.sync.status.pending, 13 + 4 + 1);

  online = true;
  await a.sync.syncNow();
  assert.equal(net.log.length, 1, 'one request');
  assert.deepEqual(pushed(net.log[0]), { foodItems: 13, foodLog: 4, nutrition: 1 });
  assert.deepEqual([a.sync.status.state, a.store.state.outbox.size], ['idle', 0]);
  const log = rows(gas, 'App_FoodLog');
  assert.deepEqual(log.map((r) => [r.name, r.qty, r.kcal, r.deleted]).sort(), [
    ['Амилопектин', 50, 180, false],
    ['Кола', 500, 210, true],
    ['Котлета по-киевски', 0.5, 256, false],
    ['Сэндвич Курица терияки · Мой саб', 1, 962, false],
  ]);
  const n = rows(gas, 'App_Nutrition');
  assert.deepEqual(n.map((r) => [r.kcal, r.source, r.status]), [[256 + 962 + 180, 'diary', 'draft']]);
});

test('API 6 script: the catalog, the diary and its day wait on the phone (no error, a set still goes); after the update they go up once', async () => {
  setTime(10, 20, 0);
  const gas = createGas({ code: API6 });
  const token = gas.call('setup');
  const net = requests(gas);
  const a = await phone(gas, token, net.transport);
  await a.store.importFoodCatalog(catalog());
  await eat(a.store);
  const s = await a.store.startSession({ cycle: 1, week: 2, day: 1 });
  const { set } = await a.store.logSet(s.id, s.items[0].slotId, { weight: 60, reps: 8, rir: 2 });
  await a.sync.syncNow();

  let st = a.sync.status;
  assert.deepEqual([st.state, st.error, st.errorCode, st.pending], ['idle', null, null, 0]);
  assert.deepEqual(st.waitingBy, { foodItems: 570, foodLog: 4, 'nutrition:diary': 1 });
  assert.equal(st.waiting, 575);
  assert.match(st.notice, /после обновления Apps Script \(Code\.gs\): .*каталог еды — 570.*дневник еды — 4.*итоги дня из дневника — 1/);
  assert.equal(a.store.state.kv.serverApi, 6);
  assert.ok(rows(gas, 'App_Sets').some((r) => r.id === set.id), 'the set is in the sheet');
  assert.deepEqual(rows(gas, 'App_Nutrition'), [], 'the day summed from the diary is not in the sheet yet');
  assert.equal(gas.sheet('App_FoodCatalog'), null);

  // The next syncs send none of it; a day entered by hand on another date still goes.
  net.log.length = 0;
  await a.store.saveNutrition({ date: '2026-12-09', kcal: 2500, protein: 140, status: 'final' });
  await a.sync.syncNow();
  assert.equal(net.log.length, 1);
  assert.deepEqual(pushed(net.log[0]), { nutrition: 1 });
  assert.equal(net.log[0].push.nutrition[0].source, 'manual');
  assert.deepEqual(rows(gas, 'App_Nutrition').map((r) => [r.date, r.source]), [['2026-12-09', 'manual']]);
  assert.deepEqual([a.sync.status.state, a.sync.status.waitingBy['nutrition:diary'], a.sync.status.pending], ['idle', 1, 0]);
  // The app restarted: it remembers the script's version, so the day is not even tried.
  const again = createSync(a.store, { transport: net.transport, now });
  net.log.length = 0;
  await again.syncNow();
  assert.ok(net.log.every((r) => !(r.push.nutrition || []).length), 'the diary day is not sent to API 6');
  assert.deepEqual([again.status.state, again.status.waitingBy['nutrition:diary']], ['idle', 1]);
  // More food on the waiting day: still waiting, no error.
  await a.store.addFood({ itemId: 'st_pure' });
  await again.syncNow();
  st = again.status;
  assert.deepEqual([st.state, st.waitingBy.foodLog, st.waitingBy['nutrition:diary'], st.pending], ['idle', 5, 1, 0]);

  // The owner pastes the new Code.gs (same sheet, same key): everything goes up.
  gas.redeploy();
  await again.syncNow();
  st = again.status;
  assert.deepEqual([st.state, st.error, st.waiting, st.pending, st.notice], ['idle', null, 0, 0, null]);
  assert.equal(a.store.state.outbox.size, 0);
  assert.equal(a.store.state.kv.serverApi, 7);
  const check = () => {
    assert.equal(rows(gas, 'App_FoodCatalog').length, 570);
    assert.equal(new Set(rows(gas, 'App_FoodCatalog').map((r) => r.id)).size, 570);
    assert.equal(rows(gas, 'App_FoodLog').length, 5);
    assert.deepEqual(rows(gas, 'App_Nutrition').map((r) => [r.date, r.kcal, r.source]).sort(), [['2026-12-09', 2500, 'manual'], [D1, 2044, 'diary']]);
    assert.equal(rows(gas, 'App_Sets').length, 1);
  };
  check();
  await again.syncNow();
  await a.sync.syncNow();
  check();
  // A new phone gets it all.
  const b = await phone(gas, token);
  await b.sync.syncNow();
  assert.deepEqual([b.store.state.foodItems.size, b.store.foodEntries(D1).length, day(b.store).kcal, day(b.store).source], [570, 5, 2044, 'diary']);
});

test('v1.8.0 next to v1.9 on API 7: it gets the diary day and its closing; its hand edit wins on both and v1.9 shows a conflict', async () => {
  setTime(10, 14, 0);
  const gas = createGas();
  const token = gas.call('setup');
  const neu = await phone(gas, token);
  await neu.store.importFoodCatalog(ITEMS);
  await neu.store.addFood({ itemId: 'st_kiev' });
  await neu.store.addFood({ itemId: 'st_lula' });
  await neu.sync.syncNow();
  const old = await v180(gas, token);
  await old.sync.syncNow();
  assert.deepEqual([old.sync.status.state, old.sync.status.error], ['idle', null]);
  let d = day(old.store);
  assert.deepEqual([d.source, d.status, d.kcal], ['diary', 'draft', 812]);

  // The next morning v1.9 closes the day; the old phone gets the final day.
  setTime(11, 7, 30);
  assert.equal(await neu.store.closeDiaryDays(), 1);
  await neu.sync.syncNow();
  await old.sync.syncNow();
  assert.deepEqual([day(old.store).status, day(old.store).source], ['final', 'diary']);

  // The day edited by hand on v1.8.0: manual on both phones.
  await old.store.saveNutrition({ ...day(old.store), kcal: 2600, protein: 150, fat: 80, carbs: 300 });
  await old.sync.syncNow();
  await neu.sync.syncNow();
  d = day(neu.store);
  assert.deepEqual([d.source, d.kcal, d.status], ['manual', 2600, 'final']);
  let c = neu.store.diaryConflicts();
  assert.deepEqual(c.map((x) => [x.date, x.diary.kcal, x.record.kcal, x.record.source]), [[D1, 812, 2600, 'manual']]);

  // More food on that day on v1.9: the hand-entered day stays everywhere, the conflict shows the new sum.
  const more = await neu.store.addFood({ itemId: 'st_pure', date: D1 });
  assert.equal(more.action, 'conflict');
  await neu.sync.syncNow();
  await old.sync.syncNow();
  assert.deepEqual(rows(gas, 'App_Nutrition').map((r) => [r.date, r.kcal, r.source]), [[D1, 2600, 'manual']]);
  assert.deepEqual([day(old.store).kcal, day(old.store).source, day(neu.store).kcal], [2600, 'manual', 2600]);
  assert.equal(neu.store.diaryConflicts()[0].diary.kcal, 992);
  // «Оставить запись»: no more question.
  await neu.store.keepDayRecord(D1);
  assert.deepEqual(neu.store.diaryConflicts(), []);
  assert.deepEqual([old.sync.status.state, neu.sync.status.state, neu.store.state.outbox.size, old.store.state.outbox.size], ['idle', 'idle', 0, 0]);
});

// Fix: diary entries that came from the sheet did not recompute the day on the phone that got them,
// so two phones adding to the same day offline ended with the day of whichever synced last.
test('two phones add to the same day offline: after their syncs one day = the sum of every entry, on both phones and in App_Nutrition', async () => {
  setTime(10, 12, 0);
  const gas = createGas();
  const token = gas.call('setup');
  let online = true;
  const net = requests(gas);
  const transport = async (u, p) => {
    if (!online) throw new TypeError('Load failed');
    return net.transport(u, p);
  };
  const a = await phone(gas, token, transport);
  await a.store.importFoodCatalog(ITEMS);
  await a.store.addFood({ itemId: 'st_kiev' });
  await a.sync.syncNow();
  const b = await phone(gas, token, transport);
  await b.sync.syncNow();
  assert.deepEqual([day(b.store).kcal, b.store.state.outbox.size], [512, 0]);

  online = false;
  await a.store.addFood({ itemId: 'st_pure' });
  await b.store.addFood({ itemId: 'st_lula' });
  await b.store.addFood({ itemId: 'bg_cola' });
  assert.deepEqual([day(a.store).kcal, day(b.store).kcal], [692, 1022]);
  online = true;
  const sum = 512 + 180 + 300 + 210;
  await a.sync.syncNow();
  await b.sync.syncNow(); // its day (newer) wins in the sheet; it gets the cutlet's neighbour and sums again
  assert.equal(day(b.store).kcal, sum);
  await a.sync.syncNow();
  await b.sync.syncNow();
  for (const p of [a, b]) {
    const d = day(p.store);
    assert.deepEqual([d.kcal, d.source, d.deleted, p.store.foodEntries(D1).length, p.store.state.outbox.size, p.sync.status.state], [sum, 'diary', false, 4, 0, 'idle']);
    assert.deepEqual(p.store.diaryConflicts(), []);
  }
  assert.deepEqual(values(day(a.store)), values(day(b.store)));
  const n = rows(gas, 'App_Nutrition');
  assert.deepEqual(n.map((r) => [r.id, r.kcal, r.protein_g, r.source]), [[`n:${D1}`, sum, 25.1 + 4 + 31, 'diary']]);
  assert.equal(rows(gas, 'App_FoodLog').length, 4);
  // Nothing goes back and forth any more.
  net.log.length = 0;
  await a.sync.syncNow();
  await b.sync.syncNow();
  assert.deepEqual(net.log.map(pushed), [{}, {}]);
});

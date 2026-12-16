// Release v1.9.0 checks: the owner's sheet goes from the API 6 script of v1.8.0 to API 7 with every cell
// untouched (App_FoodCatalog, App_FoodLog and App_FoodInbox are added at the end); the v1.8.0 app (still
// on the phone until Pages updates) keeps syncing with API 7, never fails on the food in the answer and
// keeps a day summed from the diary by a newer phone; the same access key and Shortcuts key keep
// working. Synthetic data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGas } from '../helpers/fake-gas.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const API6 = fs.readFileSync(path.join(ROOT, 'tests/fixtures/apps-script/Code.api6.gs'), 'utf8');
const LEGACY = { Дневник: [['Дата', 'Упражнение', 'Вес'], ['16.10.2026', 'Жим', '80']], Программа: [['День', 'Упражнение'], ['1', 'Жим']] };
const FOOD_SHEETS = ['App_FoodCatalog', 'App_FoodLog', 'App_FoodInbox'];

let clock = Date.now() - 3600000;
const now = () => (clock += 17);
const post = (gas) => async (_u, p) => gas.post(JSON.parse(JSON.stringify(p)));
const table = (gas, name) => gas.sheet(name)?.rows() ?? null;
const formats = (gas, name) => JSON.stringify([...gas.sheet(name).formats].sort());

async function v180(gas, token) {
  const old = await import('../fixtures/releases/2aff303/js/data/store.js');
  const oldDb = await import('../fixtures/releases/2aff303/js/data/db.js');
  const oldSync = await import('../fixtures/releases/2aff303/js/data/sync.js');
  const store = old.createStore(oldDb.memoryAdapter(), { now });
  await store.load();
  await store.setKV({ sync: { url: 'https://example/exec', token } });
  return { store, sync: oldSync.createSync(store, { transport: post(gas), now }) };
}

// The owner's sheet today: Code.gs of v1.8.0 (API 6) and what the v1.8.0 app, «Команды» and ChatGPT put there.
async function sheetOfV180() {
  const gas = createGas({ code: API6, legacy: LEGACY });
  const token = gas.call('setup');
  const key = gas.call('showIngestKey');
  const phone = await v180(gas, token);
  const s = await phone.store.startSession({ cycle: 1, week: 2, day: 1 });
  await phone.store.logSet(s.id, s.items[0].slotId, { weight: 100, reps: 8, rir: 2 });
  await phone.store.logSet(s.id, s.items[0].slotId, { weight: 100, reps: 7, rir: 2 });
  await phone.store.finishSession(s.id);
  await phone.store.saveMetric('2026-12-01', { note: 'тест' });
  await phone.store.saveRecord({ date: '2026-12-01', seriesKey: 'bench', exercise: 'Жим', weight: 110, reps: 1 });
  await phone.store.saveSetup(s.items[0].seriesKey, s.items[0].name, 'сиденье 4', { bwShare: 0.4 });
  const phase = await phone.store.savePhase({ mode: 'bulk', start: '2026-11-01', targetPct: 0.25 });
  await phone.store.saveNutritionGoals({ phaseId: phase.id, from: '2026-11-01', kcalMin: 3200, kcalMax: 3500, proteinMin: 150, proteinMax: 170, fatMin: 80, fatMax: 100, carbsMode: 'rest' });
  await phone.store.saveNutrition({ date: '2026-12-08', kcal: 3300, protein: 160, fat: 90, carbs: 420, status: 'final' });
  gas.sheet('App_NutritionInbox').getRange(2, 1, 1, 11).setValues([['2026-12-07', '3250', '160', '90', '420', 'итог', 'нет', '', '2026-12-08 02:10', '', '']]);
  await phone.sync.syncNow();
  assert.equal(phone.sync.status.state, 'idle');
  assert.equal(gas.post({ action: 'ingest', key, type: 'weight', lines: '80.4|2026-12-01T07:10:00+03:00|2026-12-01T07:10:00+03:00|Zepp Life' }).added, 1);
  assert.equal(gas.post({ action: 'ingest', key, type: 'sleep', lines: 'Core|2026-12-01T00:30:00+03:00|2026-12-01T07:00:00+03:00|' }).added, 1);
  await phone.sync.syncNow();
  assert.equal(phone.store.state.nutrition.get('n:2026-12-07').source, 'chatgpt');
  return { gas, token, key, phone };
}

test('API 6 → API 7 on the same sheet: every cell stays, the three food sheets are added at the end; keys keep working', async () => {
  const { gas, token, key, phone } = await sheetOfV180();
  const names = gas.spreadsheet.getSheets().map((s) => s.getName());
  for (const n of ['App_Sessions', 'App_Sets', 'App_Metrics', 'App_Records', 'App_Exercises', 'App_Body', 'App_Sleep', 'App_Phases', 'App_Nutrition', 'App_NutritionGoals', 'App_NutritionInbox', 'App_HealthLog', 'App_Summary', 'App_Program']) {
    assert.ok(names.includes(n), n);
  }
  for (const n of FOOD_SHEETS) assert.equal(table(gas, n), null, n);
  const before = Object.fromEntries(names.map((n) => [n, [JSON.stringify(table(gas, n)), formats(gas, n)]]));

  gas.redeploy();
  assert.equal(gas.post({ action: 'ping', token }).api, 7);
  await phone.sync.syncNow();
  assert.deepEqual([phone.sync.status.state, phone.sync.status.error], ['idle', null]);
  // What a new phone gets: everything there was, nothing of food yet.
  const res = gas.post({ action: 'sync', token, since: 0, push: {} });
  assert.deepEqual([res.ok, res.api, res.foodInbox, res.pull.foodItems, res.pull.foodLog], [true, 7, null, [], []]);
  assert.deepEqual(
    ['sessions', 'sets', 'metrics', 'records', 'exercises', 'body', 'sleep', 'phases', 'nutrition', 'nutritionGoals'].map((e) => res.pull[e].length),
    [1, 2, 1, 1, 1, 1, 1, 1, 2, 1],
  );

  for (const n of names) {
    assert.equal(JSON.stringify(table(gas, n)), before[n][0], `${n}: every cell as it was`);
    assert.equal(formats(gas, n), before[n][1], `${n}: cell formats as they were`);
  }
  assert.deepEqual(gas.spreadsheet.getSheets().map((s) => s.getName()), [...names, ...FOOD_SHEETS]);
  assert.deepEqual(table(gas, 'App_FoodCatalog'), [['id', 'name', 'place', 'kind', 'unit', 'portion', 'per', 'kcal', 'protein', 'fat', 'carbs', 'defaultQty', 'options', 'source', 'confidence', 'note', 'tags', 'archived', 'updated_at', 'deleted', '_srv']]);
  assert.deepEqual(table(gas, 'App_FoodLog'), [['date', 'time', 'place', 'name', 'qty', 'unit', 'kcal', 'protein_g', 'fat_g', 'carbs_g', 'opts', 'item_id', 'at', 'id', 'updated_at', 'deleted', '_srv']]);
  assert.deepEqual(table(gas, 'App_FoodInbox'), [['name', 'place', 'unit', 'portion', 'per', 'kcal', 'protein_g', 'fat_g', 'carbs_g', 'comment', 'written_at', 'result', 'processed_at']]);
  // The same Shortcuts key; the legacy tabs untouched.
  assert.equal(gas.post({ action: 'ingest', key, type: 'waist', lines: '84.5|2026-12-01T07:12:00+03:00|2026-12-01T07:12:00+03:00|Fitdays+' }).added, 1);
  assert.deepEqual(table(gas, 'Дневник'), LEGACY.Дневник);
  assert.deepEqual(table(gas, 'Программа'), LEGACY.Программа);
});

test('v1.8.0 keeps syncing with API 7: its records go up and come back, it keeps a day summed from the diary by a newer phone', async () => {
  const { gas, token, phone: old } = await sheetOfV180();
  gas.redeploy();
  // A newer phone (v1.9, raw requests): a dish, what was eaten, and the day summed from the diary.
  const at = Date.UTC(2026, 11, 10, 10, 5);
  const dish = { id: 'kafe_test_shnitsel', name: 'Шницель тестовый', place: 'Кафе Тест', kind: 'dish', unit: 'portion', portion: 280, per: 'portion', kcal: 540, protein: 32.5, fat: 28, carbs: 36.4, defaultQty: null, options: null, source: 'restaurant', confidence: 'high', note: '', tags: '', archived: false, updatedAt: at, deleted: false };
  const eaten = { id: 'fl_test1', date: '2026-12-10', time: '13:05', at, itemId: dish.id, name: dish.name, place: dish.place, unit: 'portion', qty: 1, opts: null, kcal: 540, protein: 32.5, fat: 28, carbs: 36.4, updatedAt: at, deleted: false };
  const diary = { id: 'n:2026-12-10', date: '2026-12-10', kcal: 540, protein: 32.5, fat: 28, carbs: 36.4, ranges: null, approx: false, status: 'final', source: 'diary', comment: '', extRev: null, prev: null, updatedAt: at, deleted: false };
  const neu = gas.post({ action: 'sync', token, since: 0, push: { foodItems: [dish], foodLog: [eaten], nutrition: [diary] } });
  assert.deepEqual([neu.rejected, neu.ack.foodItems, neu.ack.foodLog, neu.ack.nutrition], [[], 1, 1, 1]);

  // The old phone logs a workout and a day by hand, then syncs: no error, nothing left, no food kept.
  const s = await old.store.startSession({ cycle: 1, week: 2, day: 2 });
  await old.store.logSet(s.id, s.items[0].slotId, { weight: 60, reps: 10, rir: 2 });
  await old.store.finishSession(s.id);
  await old.store.saveNutrition({ date: '2026-12-09', kcal: 3100, protein: 150, status: 'final' });
  await old.sync.syncNow();
  assert.deepEqual([old.sync.status.state, old.sync.status.error, old.sync.status.pending, old.sync.status.waiting], ['idle', null, 0, 0]);
  assert.equal(old.store.state.foodItems, undefined);
  assert.equal(old.store.state.foodLog, undefined);
  let d = old.store.state.nutrition.get('n:2026-12-10');
  assert.deepEqual([d.source, d.kcal, d.protein, d.status], ['diary', 540, 32.5, 'final']);
  // Once more: it keeps the day as it is, sends nothing back.
  await old.sync.syncNow();
  assert.deepEqual([old.sync.status.state, old.store.state.outbox.size], ['idle', 0]);
  d = old.store.state.nutrition.get('n:2026-12-10');
  assert.deepEqual([d.source, d.updatedAt], ['diary', at]);

  // Its records reached the sheet: another v1.8.0 phone and the newer one get them.
  const other = await v180(gas, token);
  await other.sync.syncNow();
  assert.equal(other.sync.status.state, 'idle');
  assert.equal([...other.store.state.sets.values()].filter((x) => !x.deleted).length, 3);
  assert.equal(other.store.state.nutrition.get('n:2026-12-09').kcal, 3100);
  assert.equal(other.store.state.nutrition.get('n:2026-12-10').source, 'diary');
  const back = gas.post({ action: 'sync', token, since: neu.cursor, push: {} });
  assert.deepEqual(back.pull.nutrition.map((x) => [x.id, x.kcal, x.source]), [['n:2026-12-09', 3100, 'manual']]);
  assert.equal(back.pull.sets.length, 1);
  assert.deepEqual([back.pull.foodItems, back.pull.foodLog], [[], []]);
  // One row per record in the sheet.
  assert.deepEqual(table(gas, 'App_Nutrition').slice(1).map((r) => [r[0], r[8]]).sort(), [['2026-12-07', 'chatgpt'], ['2026-12-08', 'manual'], ['2026-12-09', 'manual'], ['2026-12-10', 'diary']]);
  assert.equal(table(gas, 'App_FoodCatalog').length, 2);
  assert.equal(table(gas, 'App_FoodLog').length, 2);
});

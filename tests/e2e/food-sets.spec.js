// Sets, «Чем добрать» and «после зала» (v1.10.0) on the iPhone: a set of the diary in one tap and
// «Отменить» of all of it; a set saved, changed, found, deleted and back; one put together from nothing;
// a set with a dish gone from the catalog; a past day; «Чем добрать» from 18:00; the elements tagged
// «после зала» first for 3 hours after a workout; a set made offline reaching the sheet once; 320 px.
// Synthetic catalog only (tests/fixtures/synthetic/food-catalog.csv).
import { test, expect, devices } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStatic, startFakeGas } from '../helpers/servers.js';
import { ready, connectSync } from './helpers.js';

const CSV = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/synthetic/food-catalog.csv'), 'utf8');
// Where to put screenshots for a look by eye; nothing is written without it.
const SHOTS = process.env.FOOD_SHOTS || '';

let web;
let base;
test.beforeAll(async () => {
  web = await startStatic({ port: 0 });
  base = `http://127.0.0.1:${web.address().port}/`;
});
test.afterAll(() => web?.close());

const shot = (page, name) => (SHOTS ? page.screenshot({ path: path.join(SHOTS, `${name}.png`), animations: 'disabled' }) : null);
const clock = (page, time) => page.clock.setFixedTime(new Date(`${time}+03:00`));
async function open(page) {
  await page.goto(base);
  await ready(page);
}
async function nutritionTab(page) {
  await page.locator('.tabbar').getByRole('button', { name: 'Тело' }).click();
  await page.getByRole('group', { name: 'Раздел' }).getByRole('button', { name: 'Питание' }).click();
  await expect(page.getByRole('heading', { name: 'Питание', exact: true })).toBeVisible();
}
const importCatalog = (page) =>
  page.evaluate(async (csv) => {
    const { parseCatalogCsv } = await import('/js/lib/food.js');
    await window.__trainer.store.importFoodCatalog(parseCatalogCsv(csv).rows.map((r) => r.item));
  }, CSV);
const goals = (page, g) =>
  page.evaluate(async (x) => {
    const { store } = window.__trainer;
    const p = [...store.state.phases.values()][0] || (await store.savePhase({ mode: 'bulk', start: '2026-12-01', targetPct: 0.25 }));
    await store.saveNutritionGoals({ phaseId: p.id, from: '2026-12-01', carbsMode: 'rest', ...x });
  }, g);
// Dishes eaten at the time the clock shows.
const eat = (page, ...ids) =>
  page.evaluate(async (list) => {
    for (const itemId of list) await window.__trainer.store.addFood({ itemId });
  }, ids);
const LUNCH = ['st_kiev', 'st_pure', 'st_lula'];
const LUNCH_NAME = 'Котлета по-киевски + Картофельное пюре + Люля-кебаб из курицы';
// Yesterday's lunch at 13:00, then «now».
async function withLunch(page, now) {
  await clock(page, '2026-12-15T13:00:00');
  await open(page);
  await importCatalog(page);
  // A minute apart: entries of the same millisecond have no order after a reload.
  for (const [i, id] of LUNCH.entries()) {
    await clock(page, `2026-12-15T13:0${i}:00`);
    await eat(page, id);
  }
  await clock(page, now);
  await page.reload();
  await ready(page);
  await nutritionTab(page);
}
const rec = (page, date) => page.evaluate((d) => window.__trainer.store.state.nutrition.get(`n:${d}`) || null, date);
const names = (page, date) => page.evaluate((d) => window.__trainer.store.foodEntries(d).map((e) => [e.name, e.qty]), date);
const setsOf = (page) => page.evaluate(() => [...window.__trainer.store.state.foodItems.values()].filter((i) => i.kind === 'set' && !i.deleted).map((i) => ({ name: i.name, place: i.place, kcal: i.kcal, items: i.options.items })));
const today = (page) => page.getByRole('region', { name: 'Питание за учётный день' });
const topUp = (page) => today(page).getByRole('list', { name: 'Чем добрать' });
const picker = (page, name = 'Еда') => page.getByRole('dialog', { name, exact: true });
async function openPicker(page) {
  await page.getByRole('button', { name: 'Добавить еду' }).click();
  await expect(picker(page)).toBeVisible();
  return picker(page);
}
const list = (sheet, name) => sheet.getByRole('list', { name, exact: true });
const line = (scope, title) => scope.locator('.food-pick__main').filter({ has: scope.page().locator('.row__title', { hasText: new RegExp(`^${title.replace(/[+.]/g, '\\$&')}$`) }) });
const titles = (l) => l.locator('.food-pick .row__title').allTextContents();
const undo = (page, name = 'Отменить') => page.locator('.toast').getByRole('button', { name }).click();
const close = (sheet) => sheet.getByRole('button', { name: 'Закрыть', exact: true }).click();
const closedLongEnough = (page) => page.waitForTimeout(700); // past the double-tap guard
const stored = (page, store) =>
  page.evaluate(
    (name) =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open('trainer');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const all = req.result.transaction(name).objectStore(name).getAll();
          all.onsuccess = () => {
            req.result.close();
            resolve(all.result.filter((e) => !e.deleted).length);
          };
          all.onerror = () => reject(all.error);
        };
      }),
    store,
  );
const syncNow = (page) =>
  page.evaluate(async () => {
    const { sync } = window.__trainer;
    await sync.syncNow();
    await sync.syncNow();
    return { ...sync.status };
  });
function rows(gas, name) {
  const [head, ...data] = gas.sheet(name)?.rows() || [[]];
  return data.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}

test('a set of the diary: one tap adds all its dishes, a double tap adds once; «Отменить» takes all of them back', async ({ page }) => {
  await withLunch(page, '2026-12-16T13:05:00');
  await eat(page, 'bg_cola');
  const before = await rec(page, '2026-12-16');
  const sheet = await openPicker(page);
  const sets = list(sheet, 'Наборы');
  const row = line(sets, LUNCH_NAME);
  await expect(row).toContainText('Столовая Тест · 3 блюда · 992 ккал · Б 60');
  // «Наборы» stand between «Частое» and «Все места».
  expect((await sheet.locator('h3').allTextContents()).slice(-3)).toEqual(['Частое', 'Наборы', 'Все места']);
  await row.dblclick();
  await expect(page.locator('.toast')).toContainText('Добавлено: Котлета по-киевски + Картофельное пюре и ещё 1');
  await closedLongEnough(page);
  expect(await names(page, '2026-12-16')).toEqual([['Кола', 500], ['Котлета по-киевски', 1], ['Картофельное пюре', 1], ['Люля-кебаб из курицы', 1]]);
  expect((await rec(page, '2026-12-16')).kcal).toBe(210 + 992);
  await expect(sheet).toBeVisible();
  await undo(page);
  await expect.poll(() => names(page, '2026-12-16')).toEqual([['Кола', 500]]);
  const after = await rec(page, '2026-12-16');
  expect([after.kcal, after.protein, after.fat, after.carbs, after.status]).toEqual([before.kcal, before.protein, before.fat, before.carbs, before.status]);
});

// iOS does not keep the scroll place when «Ещё из» grows above the rows (overflow-anchor), so the second
// touch of a double tap lands on another row.
test('a double tap at one point adds one set, whatever row has moved under the finger; the next tap elsewhere counts', async ({ page }) => {
  await withLunch(page, '2026-12-16T13:05:00');
  await clock(page, '2026-12-15T19:00:00');
  await eat(page, 'home_omlet', 'mg_shake', 'bg_burger', 'bg_fries', 'bg_cola');
  await clock(page, '2026-12-16T13:05:00');
  await page.addStyleTag({ content: '* { overflow-anchor: none !important; }' });
  const sheet = await openPicker(page);
  const row = sheet.getByRole('list', { name: 'Наборы' }).locator('.food-pick__main').filter({ hasText: LUNCH_NAME });
  await row.evaluate((e) => e.scrollIntoView({ block: 'center' }));
  const box = await row.boundingBox();
  const [x, y] = [box.x + 80, box.y + box.height / 2];
  const under = () => page.evaluate(([a, b]) => document.elementFromPoint(a, b)?.closest('.food-pick')?.querySelector('.row__title')?.textContent, [x, y]);
  await page.touchscreen.tap(x, y);
  await expect.poll(under).not.toBe(LUNCH_NAME);
  await page.touchscreen.tap(x, y);
  await page.waitForTimeout(700);
  expect((await names(page, '2026-12-16')).map((n) => n[0])).toEqual(['Котлета по-киевски', 'Картофельное пюре', 'Люля-кебаб из курицы']);
  await expect(page.locator('.toast')).toContainText('Добавлено: Котлета по-киевски + Картофельное пюре');
  // The same point later is a tap again.
  await page.touchscreen.tap(x, y);
  await expect.poll(async () => (await names(page, '2026-12-16')).length).toBeGreaterThan(3);
});

test('a set of the diary saved under a name, its amount changed, found, eaten with other amounts, deleted and back', async ({ page }) => {
  await withLunch(page, '2026-12-16T13:05:00');
  const sheet = await openPicker(page);
  await list(sheet, 'Наборы').getByRole('button', { name: `Состав набора: ${LUNCH_NAME}` }).click();
  let form = page.getByRole('dialog', { name: 'Набор из дневника' });
  await expect(form.getByLabel('Название')).toHaveValue('');
  await expect(form.getByLabel('Название')).toHaveAttribute('placeholder', LUNCH_NAME);
  await expect(form.getByLabel('Место, необязательно')).toHaveValue('Столовая Тест');
  const save = () => form.getByRole('button', { name: /^Сохранить/ });
  await expect(save()).toBeDisabled(); // no name
  await form.getByLabel('Название').fill('Обед');
  await expect(form.locator('.food-total')).toHaveText('Итого: 992 ккал · Б 60,1 · Ж 54 · У 47,4');
  await save().click();
  await expect(form).toHaveCount(0);
  await expect(page.locator('.toast')).toContainText('Набор «Обед» сохранён');
  // Saved: under its name with what is in it; the same set is not offered from the diary too.
  expect(await titles(list(sheet, 'Наборы'))).toEqual(['Обед']);
  await expect(line(sheet, 'Обед')).toContainText('Столовая Тест · 3 блюда · 992 ккал · Б 60');
  await expect(line(sheet, 'Обед')).toContainText('Котлета по-киевски, Картофельное пюре, Люля-кебаб из курицы');

  // Half a portion of the puree; without the kebab.
  await sheet.getByRole('button', { name: 'Состав набора: Обед' }).click();
  form = page.getByRole('dialog', { name: 'Набор', exact: true });
  await expect(save()).toBeDisabled(); // nothing changed
  const puree = form.getByLabel('Количество, порц.: Картофельное пюре');
  await puree.fill('0');
  await expect(form.getByRole('alert')).toContainText('больше 0');
  await expect(save()).toBeDisabled();
  await expect(form.getByRole('button', { name: 'Добавить в дневник' })).toBeDisabled();
  await puree.fill('0,5');
  await expect(form.locator('.food-total')).toContainText('902 ккал');
  await form.getByRole('button', { name: 'Убрать: Люля-кебаб из курицы' }).click();
  await expect(form.locator('.food-total')).toContainText('602 ккал');
  await save().click();
  await expect(form).toHaveCount(0);
  await expect(line(sheet, 'Обед')).toContainText('2 блюда · 602 ккал');
  expect(await setsOf(page)).toEqual([{ name: 'Обед', place: 'Столовая Тест', kcal: 602, items: [{ itemId: 'st_kiev', qty: 1, opts: null }, { itemId: 'st_pure', qty: 0.5, opts: null }] }]);

  // Search: saved sets come first in «Найдено», by the name and the place.
  const search = sheet.getByLabel('Поиск еды');
  await search.fill('обед');
  expect(await titles(list(sheet, 'Найдено'))).toEqual(['Обед']);
  await search.fill('столовая');
  expect((await titles(list(sheet, 'Найдено')))[0]).toBe('Обед');
  // Other amounts for this time only: the saved set stays.
  await sheet.getByRole('button', { name: 'Состав набора: Обед' }).click();
  form = page.getByRole('dialog', { name: 'Набор', exact: true });
  await form.getByLabel('Количество, порц.: Картофельное пюре').fill('2');
  await form.getByRole('button', { name: 'Добавить в дневник' }).click();
  await expect(form).toHaveCount(0);
  await expect(page.locator('.toast')).toContainText('Добавлено: Обед');
  expect(await names(page, '2026-12-16')).toEqual([['Котлета по-киевски', 1], ['Картофельное пюре', 2]]);
  expect((await setsOf(page))[0].items[1].qty).toBe(0.5);

  await sheet.getByRole('button', { name: 'Состав набора: Обед' }).click();
  await form.getByRole('button', { name: 'Удалить набор' }).click();
  await expect(form).toHaveCount(0);
  await expect.poll(() => setsOf(page)).toEqual([]);
  await expect(line(sheet, 'Обед')).toHaveCount(0);
  expect(await names(page, '2026-12-16')).toHaveLength(2); // the diary does not change
  await undo(page, 'Вернуть');
  await expect(line(sheet, 'Обед')).toBeVisible();
});

test('a set from nothing: dishes found right in the sheet, a preset, a dish that needs a choice, one dish twice; into a past day', async ({ page }) => {
  await clock(page, '2026-12-16T13:05:00');
  await open(page);
  await importCatalog(page);
  await page.evaluate(() => window.__trainer.store.addFood({ itemId: 'st_kiev', date: '2026-12-14' }));
  await nutritionTab(page);
  await page.getByRole('list', { name: 'Питание по дням' }).getByRole('button', { name: /14 декабря/ }).click();
  await page.getByRole('button', { name: '+ Еда в этот день' }).click();
  const sheet = picker(page, 'Еда, 14 декабря');
  await expect(list(sheet, 'Наборы')).toHaveCount(0);
  await sheet.getByRole('button', { name: 'Собрать набор' }).click();
  const form = page.getByRole('dialog', { name: 'Новый набор' });
  const search = form.getByLabel('Добавить блюдо');
  const found = list(form, 'Найденные блюда');
  const parts = list(form, 'Состав');
  await search.fill('сэндвич');
  const plain = found.getByRole('button', { name: /^Сэндвич Курица терияки(?! · Мой)/ });
  await expect(plain).toBeDisabled();
  await expect(plain).toContainText('сначала сохраните пресет');
  await found.getByRole('button', { name: /Мой саб/ }).dblclick(); // once
  await form.getByLabel('Название').fill('Саб и кола');
  await expect(form.getByRole('button', { name: 'Сохранить набор' })).toBeDisabled(); // one dish is no set
  await closedLongEnough(page);
  await search.fill('кола');
  await found.getByRole('button', { name: /^Кола/ }).click();
  await expect(parts.getByRole('listitem')).toHaveCount(2);
  await expect(form.getByLabel('Количество, порц.: Сэндвич Курица терияки · Мой саб')).toHaveValue('1');
  await expect(form.getByLabel('Количество, мл: Кола')).toHaveValue('500');
  await expect(form.locator('.food-total')).toContainText('1230 ккал');
  await closedLongEnough(page);
  await found.getByRole('button', { name: /^Кола/ }).click(); // the same dish again: more of it
  await expect(form.getByLabel('Количество, мл: Кола')).toHaveValue('1000');
  await form.getByLabel('Количество, мл: Кола').fill('330');
  await expect(form.locator('.food-total')).toContainText('1159 ккал');
  await form.getByRole('button', { name: 'Сохранить набор' }).click();
  await expect(form).toHaveCount(0);
  await line(sheet, 'Саб и кола').click();
  await expect.poll(() => names(page, '2026-12-14')).toEqual([['Котлета по-киевски', 1], ['Сэндвич Курица терияки · Мой саб', 1], ['Кола', 330]]);
  expect(await names(page, '2026-12-16')).toEqual([]);
  // Unsaved changes are not lost without a question.
  await sheet.getByRole('button', { name: 'Собрать набор' }).click();
  await form.getByLabel('Название').fill('Черновик');
  await close(form);
  await expect(page.getByRole('dialog', { name: 'Закрыть без сохранения?' })).toBeVisible();
});

test('a saved set with a dish gone from the catalog: the tap opens it and adds nothing; without the dish it is saved again', async ({ page }) => {
  await withLunch(page, '2026-12-16T13:05:00');
  await page.evaluate(async (ids) => {
    const { store } = window.__trainer;
    await store.saveFoodSet({ name: 'Обед', place: '', parts: ids.map((itemId) => ({ itemId, qty: 1, opts: null })) });
    await store.applyRemote({ foodItems: [{ ...store.state.foodItems.get('st_lula'), deleted: true, updatedAt: Date.now() + 1000 }] });
  }, LUNCH);
  const sheet = await openPicker(page);
  await expect(line(sheet, 'Обед')).toContainText('нет в каталоге: 1 — откройте набор');
  await line(sheet, 'Обед').click();
  const form = page.getByRole('dialog', { name: 'Набор', exact: true });
  await expect(list(form, 'Состав')).toContainText('нет в каталоге — уберите из набора');
  await expect(form.getByRole('button', { name: 'Добавить в дневник' })).toBeDisabled();
  await expect(form.getByRole('button', { name: 'Сохранить' })).toBeDisabled();
  expect(await names(page, '2026-12-16')).toEqual([]);
  await form.getByRole('button', { name: 'Убрать: Люля-кебаб из курицы' }).click();
  await form.getByRole('button', { name: 'Сохранить' }).click();
  await expect(form).toHaveCount(0);
  await expect(line(sheet, 'Обед')).toContainText('2 блюда · 692 ккал');
});

test('«Чем добрать»: not at 17:59, there at 18:00 without a reload; a tap closes the gap and the block goes; not for a day of another source', async ({ page }) => {
  await withLunch(page, '2026-12-16T17:59:00');
  await goals(page, { kcalMin: 1000, kcalMax: 1700, proteinMin: 70 });
  await eat(page, 'st_kiev', 'st_pure', 'st_caesar'); // 952 kcal, 41.1 g
  await expect(today(page)).toContainText('952 ккал');
  await expect(topUp(page)).toHaveCount(0);
  await clock(page, '2026-12-16T18:00:00');
  await expect(topUp(page)).toBeVisible({ timeout: 20000 });
  await expect(today(page)).toContainText('Не хватает 29 г белка');
  const row = topUp(page).getByRole('button', { name: /^Люля-кебаб из курицы/ });
  await expect(row).toContainText('Столовая Тест · +31 г белка · 300 ккал');
  // The cutlet alone has 25 g (86%); the whole lunch would go over 1700 kcal.
  expect(await topUp(page).locator('.row__title').allTextContents()).toEqual(['Котлета по-киевски', 'Люля-кебаб из курицы']);
  // Between the bars and the entries.
  expect(await today(page).locator('h3').allTextContents()).toEqual(['Чем добрать', 'Записи дня']);
  await row.dblclick();
  await expect(topUp(page)).toHaveCount(0);
  await expect(page.locator('.toast')).toContainText('Добавлено: Люля-кебаб из курицы');
  await closedLongEnough(page);
  expect(await names(page, '2026-12-16')).toHaveLength(4);
  await undo(page);
  await expect(topUp(page)).toBeVisible();

  // The day entered by hand: adding food would not change it.
  await page.evaluate(() => window.__trainer.store.saveNutrition({ date: '2026-12-16', kcal: 900, protein: 40, fat: 30, carbs: 90, status: 'draft' }));
  await expect(today(page)).toContainText('900 ккал');
  await expect(topUp(page)).toHaveCount(0);
});

test('«Чем добрать»: protein and kcal missing, a set of the diary closes them; kcal only', async ({ page }) => {
  await withLunch(page, '2026-12-16T20:00:00');
  await goals(page, { kcalMin: 2000, kcalMax: 2400, proteinMin: 80 });
  await eat(page, 'bg_burger', 'bg_fries', 'bg_cola'); // 1110 kcal, 34 g
  await expect(today(page)).toContainText('Не хватает 46 г белка и 890 ккал');
  await expect(topUp(page).getByRole('button')).toHaveCount(1);
  await expect(topUp(page).getByRole('button')).toContainText('Столовая Тест · +60 г белка · 992 ккал');
  await topUp(page).getByRole('button').click();
  await expect(topUp(page)).toHaveCount(0);
  expect((await names(page, '2026-12-16')).slice(3)).toEqual([['Котлета по-киевски', 1], ['Картофельное пюре', 1], ['Люля-кебаб из курицы', 1]]);
  await undo(page);
  await goals(page, { kcalMin: 1600, kcalMax: 2400, proteinMin: 34 });
  await expect(today(page)).toContainText('Не хватает 490 ккал');
  // Each was eaten once: the latest first.
  await expect(topUp(page).getByRole('button').first()).toContainText('Бургер двойной');
  await expect(topUp(page).getByRole('button').first()).toContainText('Бургерная Тест · +560 ккал · Б 30');
});

test('«после зала»: 2 hours after a workout the tagged dishes go first in «Частое», 3 h 1 min after it the usual order', async ({ page }) => {
  await clock(page, '2026-12-15T19:00:00');
  await open(page);
  await importCatalog(page);
  await eat(page, 'st_kiev', 'st_kiev', 'mg_amylo');
  await clock(page, '2026-12-16T17:00:00');
  await page.evaluate(async () => {
    const { store } = window.__trainer;
    const s = await store.startSession({ cycle: 1, week: 1, day: 1 });
    await store.updateSession(s.id, { status: 'done', finishedAt: Date.now() });
  });
  await nutritionTab(page);
  const first = async (time) => {
    await clock(page, time);
    const sheet = await openPicker(page);
    const out = await titles(list(sheet, 'Частое'));
    await close(sheet);
    return out;
  };
  expect(await first('2026-12-16T19:00:00')).toEqual(['Амилопектин', 'Котлета по-киевски']);
  expect(await first('2026-12-16T20:01:00')).toEqual(['Котлета по-киевски', 'Амилопектин']);
});

test('offline: a set saved and eaten survives a reload; online it reaches App_FoodCatalog as a set and App_FoodLog dish by dish, once', async ({ page, context }) => {
  const fake = await startFakeGas({ port: 0 });
  try {
    await open(page);
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    await importCatalog(page);
    await connectSync(page, `http://127.0.0.1:${fake.server.address().port}/exec`, fake.token);
    expect((await syncNow(page)).pending).toBe(0);
    await nutritionTab(page);

    await context.setOffline(true);
    const sheet = await openPicker(page);
    await sheet.getByRole('button', { name: 'Собрать набор' }).click();
    const form = page.getByRole('dialog', { name: 'Новый набор' });
    await form.getByLabel('Название').fill('Обед без сети');
    for (const [q, name] of [['киев', 'Котлета по-киевски'], ['пюре', 'Картофельное пюре']]) {
      await form.getByLabel('Добавить блюдо').fill(q);
      await list(form, 'Найденные блюда').getByRole('button', { name: new RegExp(`^${name}`) }).click();
      await closedLongEnough(page);
    }
    await form.getByRole('button', { name: 'Сохранить набор' }).click();
    await line(sheet, 'Обед без сети').click();
    await expect.poll(() => stored(page, 'foodLog')).toBe(2);
    expect((await syncNow(page)).pending).toBeGreaterThan(0);
    await page.reload();
    await ready(page);
    await nutritionTab(page);
    await expect(today(page).getByRole('list', { name: 'Записи дня' }).getByRole('button')).toHaveCount(2);
    await expect(line(await openPicker(page), 'Обед без сети')).toBeVisible();

    await context.setOffline(false);
    expect((await syncNow(page)).pending).toBe(0);
    await syncNow(page);
    expect(rows(fake.gas, 'App_FoodLog').map((r) => [r.name, Number(r.kcal)])).toEqual([['Котлета по-киевски', 512], ['Картофельное пюре', 180]]);
    const sets = rows(fake.gas, 'App_FoodCatalog').filter((r) => r.kind === 'set');
    expect(sets.map((r) => [r.name, Number(r.kcal), JSON.parse(r.options).items.map((i) => i.itemId)])).toEqual([['Обед без сети', 692, ['st_kiev', 'st_pure']]]);
  } finally {
    fake.server.close();
  }
});

// Long names, a rough estimate, a gone dish: everything fits both widths.
for (const [width, device] of [[390, 'iPhone 13'], [320, 'iPhone SE']]) {
  test(`${width} px: «Чем добрать», the picker with sets and the sheet of a set fit without sideways scrolling`, async ({ browser }) => {
    const { defaultBrowserType, ...phone } = devices[device];
    const context = await browser.newContext({ ...phone, locale: 'ru-RU', timezoneId: 'Europe/Moscow' });
    const page = await context.newPage();
    const overflow = (scope) =>
      page.evaluate((sel) => {
        const vw = window.innerWidth;
        const out = [];
        for (const el of document.querySelectorAll(sel)) {
          const r = el.getBoundingClientRect();
          if (r.width && (r.right > vw + 0.5 || r.left < -0.5)) out.push(`${el.tagName}.${el.className} ${Math.round(r.left)}–${Math.round(r.right)}`);
        }
        for (const body of document.querySelectorAll('.sheet__body')) if (body.scrollWidth > body.clientWidth) out.push(`sheet body ${body.scrollWidth} > ${body.clientWidth}`);
        return out;
      }, scope);
    try {
      await withLunch(page, '2026-12-16T19:30:00');
      await goals(page, { kcalMin: 1900, kcalMax: 2600, proteinMin: 95 });
      await page.evaluate(async (lunch) => {
        const { store } = window.__trainer;
        const parts = (...ids) => ids.map((itemId) => ({ itemId, qty: 1, opts: null }));
        await store.saveFoodItem({ name: 'Запечённая куриная грудка с овощами, сыром моцарелла и соусом песто', place: 'Кулинария «Тестовая на Набережной»', kind: 'dish', unit: 'portion', per: 'portion', kcal: 430, protein: 52, fat: 18, carbs: 12, source: 'estimate', confidence: 'low' });
        const long = [...store.state.foodItems.values()].find((i) => i.name.startsWith('Запечённая'));
        await store.addFood({ itemId: long.id, date: '2026-12-15' });
        await store.saveFoodSet({ name: 'Обед в столовой', place: 'Столовая Тест', parts: parts(...lunch) });
        await store.saveFoodSet({ name: 'Большой ужин после поздней тренировки с десертом', place: 'Кулинария «Тестовая на Набережной»', parts: [...parts(long.id, 'st_pure', 'st_caesar', 'mg_amylo'), { itemId: 'sw_sub', qty: 0.5, opts: { preset: 'my' } }] });
        await store.addFood({ itemId: 'bg_burger' });
        await store.addFood({ itemId: 'bg_fries' });
      }, LUNCH);
      expect(page.viewportSize().width).toBe(width);
      await expect(topUp(page)).toBeVisible();
      expect(await overflow('main *')).toEqual([]);
      await today(page).getByRole('heading', { name: 'Чем добрать' }).evaluate((el) => el.scrollIntoView({ block: 'center' }));
      await shot(page, `${width}-top-up`);

      const sheet = await openPicker(page);
      expect(await overflow('.sheet *')).toEqual([]);
      await sheet.getByRole('heading', { name: 'Наборы' }).evaluate((el) => el.scrollIntoView({ block: 'start' }));
      await sheet.locator('.sheet__body').evaluate((el) => el.scrollBy(0, -70));
      await shot(page, `${width}-picker`);
      await sheet.getByRole('button', { name: /^Состав набора: Большой ужин/ }).click();
      const form = page.getByRole('dialog', { name: 'Набор', exact: true });
      await expect(form.getByRole('button', { name: 'Добавить в дневник' })).toBeInViewport();
      expect(await overflow('.sheet *')).toEqual([]);
      await shot(page, `${width}-set`);
      await form.getByLabel('Добавить блюдо').fill('сэндвич');
      await expect(list(form, 'Найденные блюда')).toBeVisible();
      expect(await overflow('.sheet *')).toEqual([]);
      await form.locator('.food-total').evaluate((el) => el.scrollIntoView({ block: 'end' }));
      await shot(page, `${width}-set-search`);
    } finally {
      await context.close();
    }
  });
}

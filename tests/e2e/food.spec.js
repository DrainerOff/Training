// «Питание → дневник еды» (v1.9.0) on the iPhone: an empty catalog keeps «Питание» as it was plus
// «+ Еда»; one tap adds a portion and «Отменить» takes it back; a sandwich needs its bread unless a
// preset is used, a preset adds in one tap, an eaten entry is edited («Чесночный ранч» 50%); a sauce
// half eaten; a drink by volume and one tap; «Ещё из места» for 90 minutes; entries made offline
// survive a reload and reach App_FoodLog / App_Nutrition once; the day becomes final at 07:00 (or at
// the «Учётный день» hour); a manual day and the diary: two sums, «Оставить запись», «Взять из
// дневника», «Вернуть мои»; the day sheet («Пересчитать по каталогу», close / open, a past day); an
// eaten entry edited after the catalog changed; 320 px without sideways scrolling. Synthetic catalog only (tests/fixtures/synthetic/food-catalog.csv).
import { test, expect, devices } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStatic, startFakeGas } from '../helpers/servers.js';
import { ready, connectSync } from './helpers.js';

const CSV = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/synthetic/food-catalog.csv'), 'utf8');

let web;
let base;
test.beforeAll(async () => {
  web = await startStatic({ port: 0 });
  base = `http://127.0.0.1:${web.address().port}/`;
});
test.afterAll(() => web?.close());

async function open(page) {
  await page.goto(base);
  await ready(page);
}
async function nutritionTab(page) {
  await page.locator('.tabbar').getByRole('button', { name: 'Тело' }).click();
  await page.getByRole('group', { name: 'Раздел' }).getByRole('button', { name: 'Питание' }).click();
  await expect(page.getByRole('heading', { name: 'Питание', exact: true })).toBeVisible();
}
// The synthetic catalog through the store (the CSV import screen is tested with the catalog).
const importCatalog = (page) =>
  page.evaluate(async (csv) => {
    const { parseCatalogCsv } = await import('/js/lib/food.js');
    await window.__trainer.store.importFoodCatalog(parseCatalogCsv(csv).rows.map((r) => r.item));
  }, CSV);
const goals = (page, from) =>
  page.evaluate(async (d) => {
    const { store } = window.__trainer;
    const p = await store.savePhase({ mode: 'bulk', start: d, targetPct: 0.25 });
    await store.saveNutritionGoals({ phaseId: p.id, from: d, kcalMin: 3200, kcalMax: 3500, proteinMin: 160, fatMin: 80, fatMax: 100, carbsMode: 'rest' });
  }, from);
const rec = (page, date) => page.evaluate((d) => window.__trainer.store.state.nutrition.get(`n:${d}`) || null, date);
const entries = (page, date) =>
  page.evaluate((d) => window.__trainer.store.foodEntries(d).map((e) => ({ name: e.name, qty: e.qty, kcal: e.kcal, protein: e.protein, opts: e.opts })), date);
const today = (page) => page.getByRole('region', { name: 'Питание за учётный день' });
const dayRows = (page) => today(page).getByRole('list', { name: 'Записи дня' });
const days = (page) => page.getByRole('list', { name: 'Питание по дням' });
const picker = (page, name = 'Еда') => page.getByRole('dialog', { name, exact: true });
async function openPicker(page) {
  await page.getByRole('button', { name: 'Добавить еду' }).click();
  await expect(picker(page)).toBeVisible();
  return picker(page);
}
// A picker row by its name (the main button, not «…»).
const pickRow = (sheet, name) => sheet.locator('.food-pick__main').filter({ has: sheet.page().locator('.row__title', { hasText: new RegExp(`^${name}$`) }) });
async function search(sheet, text) {
  await sheet.getByLabel('Поиск еды').fill(text);
  await expect(sheet.getByRole('list', { name: 'Найдено' })).toBeVisible();
}
// What IndexedDB itself holds (the screen updates before a write commits; a reload aborts a write).
const storedLog = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open('trainer');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const all = req.result.transaction('foodLog').objectStore('foodLog').getAll();
          all.onsuccess = () => {
            req.result.close();
            resolve(all.result.filter((e) => !e.deleted).length);
          };
          all.onerror = () => reject(all.error);
        };
      }),
  );
function rows(gas, name) {
  const sh = gas.sheet(name);
  if (!sh) return [];
  const [head, ...data] = sh.rows();
  return data.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}
const syncNow = (page) =>
  page.evaluate(async () => {
    const { sync } = window.__trainer;
    await sync.syncNow();
    await sync.syncNow();
    return { ...sync.status };
  });

test('an empty catalog: «Питание» as before plus «+ Еда»; the picker says «Каталог пуст»', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-16T13:00:00+03:00'));
  await open(page);
  await nutritionTab(page);
  await expect(today(page)).toContainText('За 16 декабря записи ещё нет. Учётный день сменится в 07:00, а не в полночь.');
  await expect(page.getByRole('button', { name: 'Вставить из ChatGPT' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Записать день' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Питание за неделю' })).toBeVisible();
  await expect(page.locator('.nutr-empty')).toContainText('Дней пока нет');
  await expect(page.getByText('Записи дня')).toHaveCount(0);
  const add = page.getByRole('button', { name: 'Добавить еду' });
  await expect(add).toBeInViewport();
  const sheet = await openPicker(page);
  await expect(sheet).toContainText('Каталог пуст');
  await expect(sheet.getByRole('button', { name: 'Добавить блюдо' })).toBeVisible();
  await expect(sheet.getByRole('button', { name: 'Импорт из CSV' })).toBeVisible();
  await sheet.getByRole('button', { name: 'Закрыть', exact: true }).click();
  // «+ Еда» is on «Питание» only.
  await page.getByRole('group', { name: 'Раздел' }).getByRole('button', { name: 'Тело' }).click();
  await expect(add).toHaveCount(0);
});

test('the «+» at the top: the day total while the catalog is empty, the food picker once it is not; the paths into the catalog', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-16T13:00:00+03:00'));
  await open(page);
  await nutritionTab(page);
  await expect(page.getByRole('button', { name: 'Записать еду' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Записать итог дня' }).click();
  await expect(page.getByRole('dialog', { name: 'Итог дня' })).toBeVisible();
  await page.getByRole('dialog', { name: 'Итог дня' }).getByRole('button', { name: 'Закрыть', exact: true }).click();

  // An empty picker → «Добавить блюдо» opens the catalog form; the saved dish is in the picker at once.
  const sheet = await openPicker(page);
  await sheet.getByRole('button', { name: 'Добавить блюдо' }).click();
  const form = page.getByRole('dialog', { name: 'Новое блюдо' });
  await form.getByLabel('Название *').fill('Тестовый омлет');
  await form.getByLabel('Место').fill('Дом');
  await form.getByLabel(/^Ккал/).fill('300');
  await form.getByRole('button', { name: 'Сохранить' }).click();
  await expect(form).toHaveCount(0);
  await expect(sheet.getByRole('list', { name: 'Найдено' })).toContainText('Тестовый омлет');
  await sheet.getByRole('button', { name: 'Закрыть', exact: true }).click();

  // Now the diary is on: the «+» at the top opens the picker too, the day total stays on «Записать день».
  await expect(page.getByRole('button', { name: 'Записать итог дня' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Записать еду' }).click();
  await expect(picker(page)).toBeVisible();
  await picker(page).getByRole('button', { name: 'Закрыть', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Записать день' })).toBeVisible();

  // «Каталог еды» in «Загрузка и ChatGPT» opens the catalog screen; «Назад» comes back.
  await page.getByRole('button', { name: /^Каталог еды/ }).click();
  await expect(page.getByRole('heading', { name: 'Каталог еды' })).toBeVisible();
  await page.getByRole('button', { name: 'Назад' }).click();
  await expect(page.getByRole('heading', { name: 'Питание', exact: true })).toBeVisible();
});

test('one tap adds a portion: toast, «Записи дня», bars against the goals, a diary draft; «Отменить» takes it back; a double tap adds once', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-16T13:05:00+03:00'));
  await open(page);
  await importCatalog(page);
  await goals(page, '2026-12-01');
  await nutritionTab(page);
  await expect(today(page)).toContainText('записей ещё нет');
  await expect(today(page).locator('.food-bar').first()).toContainText('цель 3200–3500 ккал · 0%');

  const sheet = await openPicker(page);
  await search(sheet, 'кие');
  await pickRow(sheet, 'Котлета по-киевски').click();
  await expect(page.locator('.toast')).toContainText('Добавлено: Котлета по-киевски');
  await expect(sheet).toBeVisible(); // the picker stays open for the next dish
  await expect.poll(() => rec(page, '2026-12-16')).toMatchObject({ kcal: 512, protein: 25.1, source: 'diary', status: 'draft' });
  const row = dayRows(page).getByRole('button', { name: /Котлета по-киевски/ });
  await expect(row).toContainText('13:05 · Котлета по-киевски');
  await expect(row).toContainText('512 ккал');
  await expect(row).toContainText('Столовая Тест · Б 25 · 1 порция');
  const [kcal, protein] = await today(page).locator('.food-bar').all();
  await expect(kcal).toContainText('512 ккал');
  await expect(kcal).toContainText('цель 3200–3500 ккал · 15%');
  await expect(protein).toContainText('25 г');
  await expect(protein).toContainText('цель от 160 г · 16%');
  await expect(today(page)).toContainText('черновик · дневник');
  await expect(today(page).locator('.food-today__small')).toContainText('Ж 30 г (цель 80–100 г) · У 18 г');

  await page.locator('.toast').getByRole('button', { name: 'Отменить' }).click();
  await expect(dayRows(page)).toHaveCount(0);
  await expect.poll(async () => (await rec(page, '2026-12-16'))?.deleted ?? true).toBe(true);
  await expect(today(page)).toContainText('записей ещё нет');

  // A double tap on one row: one portion.
  await page.waitForTimeout(700);
  await pickRow(sheet, 'Котлета по-киевски').dblclick();
  await expect.poll(() => entries(page, '2026-12-16')).toHaveLength(1);
  await page.waitForTimeout(700);
  expect(await entries(page, '2026-12-16')).toHaveLength(1);
  // …a deliberate second tap later: the second portion.
  await pickRow(sheet, 'Котлета по-киевски').click();
  await expect.poll(() => entries(page, '2026-12-16')).toHaveLength(2);
  expect((await rec(page, '2026-12-16')).kcal).toBe(1024);
  // The toast does not hide «+ Еда»: the button moves above it while it is shown.
  await sheet.getByRole('button', { name: 'Закрыть', exact: true }).click();
  await expect(page.locator('.toast')).toBeVisible();
  const add = page.getByRole('button', { name: 'Добавить еду' });
  await expect.poll(async () => {
    const [b, t] = [await add.boundingBox(), await page.locator('.toast').boundingBox()];
    return b.y + b.height <= t.y;
  }).toBe(true);
  await add.click({ timeout: 1000 });
  await expect(picker(page)).toBeVisible();
});

test('a sandwich: the configurator for the bread, a preset in one tap (1020 ккал), «Сохранить как пресет», the eaten entry edited to «Чесночный ранч» 50% → 962', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-16T19:30:00+03:00'));
  await open(page);
  await importCatalog(page);
  await nutritionTab(page);
  const sheet = await openPicker(page);
  await search(sheet, 'терияки');
  await expect(pickRow(sheet, 'Сэндвич Курица терияки')).toContainText('Сэндвич-бар Тест · выбрать: Хлеб');
  await expect(pickRow(sheet, 'Сэндвич Курица терияки · Мой саб')).toContainText('1 порция · 1020 ккал · Б 46');

  // Without a preset the tap opens the configurator: the bread is required.
  await pickRow(sheet, 'Сэндвич Курица терияки').click();
  const conf = page.getByRole('dialog', { name: 'Сэндвич Курица терияки', exact: true });
  await expect(conf.getByRole('alert')).toHaveText('Хлеб: выберите 1');
  await expect(conf.getByRole('button', { name: 'Добавить' })).toBeDisabled();
  expect(await entries(page, '2026-12-16')).toEqual([]);
  await conf.getByRole('group', { name: 'Хлеб', exact: true }).getByRole('button', { name: /Зерновой/ }).click();
  await expect(conf.getByRole('alert')).toHaveCount(0);
  await expect(conf.locator('.food-total')).toHaveText('372 ккал · Б 21,6 · Ж 10,2 · У 47,2');
  // A sauce: its «съел %» appears under the group.
  const sauces = conf.getByRole('group', { name: 'Соусы', exact: true });
  await sauces.getByRole('button', { name: /Горчичный/ }).click();
  await expect(conf.getByRole('group', { name: 'Горчичный: съел %' })).toBeVisible();
  await expect(conf.locator('.food-total')).toHaveText('401 ккал · Б 21,9 · Ж 12,1 · У 49,9');
  // Saved as a preset: a new row in the picker.
  await conf.getByRole('button', { name: 'Сохранить как пресет' }).click();
  const name = page.getByRole('dialog', { name: 'Новый пресет' });
  await name.getByLabel('Название').fill('Лёгкий');
  await name.getByRole('button', { name: 'Сохранить' }).click();
  await expect(name).toHaveCount(0);
  await expect(conf.getByRole('group', { name: 'Пресеты' }).getByRole('button', { name: 'Лёгкий' })).toHaveAttribute('aria-pressed', 'true');
  await conf.getByRole('button', { name: 'Добавить' }).click();
  await expect(conf).toHaveCount(0);
  await expect(page.locator('.toast')).toContainText('Добавлено: Сэндвич Курица терияки · Лёгкий');
  await expect(pickRow(sheet, 'Сэндвич Курица терияки · Лёгкий')).toContainText('401 ккал');

  // The preset row adds in one tap.
  await pickRow(sheet, 'Сэндвич Курица терияки · Мой саб').click();
  await expect(page.locator('.toast')).toContainText('Добавлено: Сэндвич Курица терияки · Мой саб');
  await expect.poll(() => entries(page, '2026-12-16')).toHaveLength(2);
  const sub = (await entries(page, '2026-12-16'))[1];
  expect([sub.kcal, sub.protein, sub.opts.preset]).toEqual([1020, 45.6, 'my']);
  expect((await rec(page, '2026-12-16')).kcal).toBe(401 + 1020);
  await sheet.getByRole('button', { name: 'Закрыть', exact: true }).click();

  // The eaten entry: «Чесночный ранч» 50%.
  await dayRows(page).getByRole('button', { name: /Мой саб/ }).click();
  const edit = page.getByRole('dialog', { name: 'Сэндвич Курица терияки · Мой саб' });
  await expect(edit.getByRole('group', { name: 'Пресеты' }).getByRole('button', { name: 'Мой саб' })).toHaveAttribute('aria-pressed', 'true');
  await expect(edit.getByRole('group', { name: 'Размер', exact: true }).getByRole('button', { name: /30 см/ })).toHaveAttribute('aria-pressed', 'true');
  await edit.getByRole('group', { name: 'Чесночный ранч: съел %' }).getByRole('button', { name: '50%' }).click();
  await expect(edit.locator('.food-total')).toContainText('962 ккал');
  await edit.getByRole('button', { name: 'Сохранить' }).click();
  await expect(edit).toHaveCount(0);
  await expect.poll(async () => (await entries(page, '2026-12-16'))[1].kcal).toBe(962);
  expect((await rec(page, '2026-12-16')).kcal).toBe(401 + 962);
  const row = dayRows(page).getByRole('button', { name: /Мой саб/ });
  await expect(row).toContainText('962 ккал');
  await expect(row).toContainText('Чесночный ранч 50%');

  // «Удалить запись» and «Вернуть».
  await row.click();
  await page.getByRole('dialog', { name: 'Сэндвич Курица терияки · Мой саб' }).getByRole('button', { name: 'Удалить запись' }).click();
  await expect(page.locator('.toast')).toContainText('Удалено: Сэндвич Курица терияки · Мой саб');
  await expect.poll(() => entries(page, '2026-12-16')).toHaveLength(1);
  await page.locator('.toast').getByRole('button', { name: 'Вернуть' }).click();
  await expect.poll(() => entries(page, '2026-12-16')).toHaveLength(2);
  await expect(row).toContainText('962 ккал');
});

test('a sauce half eaten via «…» (40 ккал); a cola of 500 мл (210 ккал); one tap on a protein drink = 330 мл; a long press opens the amount sheet', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-16T21:00:00+03:00'));
  await open(page);
  await importCatalog(page);
  await nutritionTab(page);
  const sheet = await openPicker(page);
  await search(sheet, 'соус');
  await sheet.getByRole('button', { name: 'Количество и опции: Соус сырный' }).click();
  const sauce = page.getByRole('dialog', { name: 'Соус сырный' });
  // «Съел %» right under the title for a sauce.
  await expect(sauce.locator('.food-config > .sheet__section').first().getByRole('group')).toHaveAttribute('aria-label', 'Съел, %');
  await expect(sauce.getByRole('group', { name: 'Съел, %' }).getByRole('button', { name: '100%' })).toHaveAttribute('aria-pressed', 'true');
  await sauce.getByRole('group', { name: 'Съел, %' }).getByRole('button', { name: '50%' }).click();
  await expect(sauce.locator('.food-total')).toContainText('40 ккал');
  await sauce.getByRole('button', { name: 'Добавить' }).click();
  await expect(page.locator('.toast')).toContainText('Добавлено: Соус сырный');
  await expect.poll(() => entries(page, '2026-12-16')).toEqual([expect.objectContaining({ name: 'Соус сырный', qty: 1, kcal: 40, opts: { pct: 50 } })]);

  await search(sheet, 'кола');
  await expect(pickRow(sheet, 'Кола')).toContainText('Бургерная Тест · 500 мл · 210 ккал · Б 0');
  await sheet.getByRole('button', { name: 'Количество и опции: Кола' }).click();
  const cola = page.getByRole('dialog', { name: 'Кола' });
  const amounts = cola.getByRole('group', { name: 'Количество' });
  await expect(amounts.getByRole('button')).toHaveText(['330 мл', '500 мл', '1000 мл', '1500 мл', 'Своё']);
  await expect(amounts.getByRole('button', { name: '500 мл', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await amounts.getByRole('button', { name: '1000 мл' }).click();
  await expect(cola.locator('.food-total')).toContainText('420 ккал');
  await amounts.getByRole('button', { name: '500 мл', exact: true }).click();
  await expect(cola.locator('.food-total')).toContainText('210 ккал');
  await cola.getByRole('button', { name: 'Добавить' }).click();
  await expect.poll(async () => (await entries(page, '2026-12-16')).map((e) => [e.name, e.qty, e.kcal])).toEqual([['Соус сырный', 1, 40], ['Кола', 500, 210]]);

  await search(sheet, 'протеин');
  await pickRow(sheet, 'Протеиновый напиток').click();
  await expect.poll(async () => (await entries(page, '2026-12-16')).length).toBe(3);
  expect((await entries(page, '2026-12-16'))[2]).toMatchObject({ qty: 330, kcal: 198, protein: 24.8 });

  // A long press on a row: the amount sheet, nothing added.
  await search(sheet, 'кола');
  const box = await pickRow(sheet, 'Кола').boundingBox();
  await page.mouse.move(box.x + 40, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(700);
  await page.mouse.up();
  await expect(page.getByRole('dialog', { name: 'Кола' })).toBeVisible();
  await page.getByRole('dialog', { name: 'Кола' }).getByRole('button', { name: 'Закрыть', exact: true }).click();
  expect(await entries(page, '2026-12-16')).toHaveLength(3);
  await sheet.getByRole('button', { name: 'Закрыть', exact: true }).click();
  await expect(dayRows(page).getByRole('button', { name: /Кола/ })).toContainText('Бургерная Тест · Б 0 · 500 мл');
  await expect(dayRows(page).getByRole('button', { name: /Соус сырный/ })).toContainText('съел 50%');
  await expect(dayRows(page).getByRole('button', { name: /Протеиновый напиток/ })).toContainText('330 мл');
});

test('«Ещё из «Столовая Тест»» after a dish from there, gone 91 minutes later', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-16T13:00:00+03:00'));
  await open(page);
  await importCatalog(page);
  await nutritionTab(page);
  let sheet = await openPicker(page);
  await sheet.getByLabel('Поиск еды').fill('щщщ');
  await expect(sheet).toContainText('Ничего не нашлось.');
  await expect(sheet.getByRole('button', { name: 'Добавить блюдо' })).toBeVisible();
  await sheet.getByLabel('Поиск еды').fill('');
  await expect(sheet.getByRole('list', { name: /^Ещё из/ })).toHaveCount(0);
  await expect(sheet.getByRole('list', { name: 'Частое' })).toHaveCount(0);
  // «Все места» → Столовая Тест → its dishes inline (the archived soup is not there).
  const placesList = sheet.getByRole('list', { name: 'Все места' });
  await placesList.getByRole('button', { name: /Столовая Тест/ }).click();
  const st = sheet.getByRole('list', { name: 'Столовая Тест' });
  await expect(st.locator('.row__title')).toHaveText(['Картофельное пюре', 'Котлета по-киевски', 'Люля-кебаб из курицы', 'Салат «Цезарь», малый']);
  await expect(pickRow(sheet, 'Салат «Цезарь», малый')).toContainText('≈260 ккал');
  await pickRow(sheet, 'Котлета по-киевски').click();
  const more = sheet.getByRole('list', { name: 'Ещё из «Столовая Тест»' });
  await expect(more).toBeVisible();
  await expect(more.locator('.row__title').first()).toHaveText('Котлета по-киевски');
  await expect(more).toContainText('Картофельное пюре');
  await expect(sheet.getByRole('list', { name: 'Частое' })).toContainText('Котлета по-киевски');
  await pickRow(more, 'Картофельное пюре').click();
  await expect.poll(async () => (await entries(page, '2026-12-16')).length).toBe(2);
  await sheet.getByRole('button', { name: 'Закрыть', exact: true }).click();

  await page.clock.setFixedTime(new Date('2026-12-16T14:31:00+03:00')); // 91 minutes after both dishes
  sheet = await openPicker(page);
  await expect(sheet.getByRole('list', { name: 'Частое' })).toContainText('Картофельное пюре');
  await expect(sheet.getByRole('list', { name: /^Ещё из/ })).toHaveCount(0);
});

test('offline: two dishes kept through a reload; online again they reach App_FoodLog and the day App_Nutrition once', async ({ page, context }) => {
  const fake = await startFakeGas({ port: 0 });
  try {
    await open(page);
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    await importCatalog(page);
    await connectSync(page, `http://127.0.0.1:${fake.server.address().port}/exec`, fake.token);
    expect((await syncNow(page)).pending).toBe(0);
    const date = await page.evaluate(() => window.__trainer.store.foodToday());
    await nutritionTab(page);

    await context.setOffline(true);
    const sheet = await openPicker(page);
    await search(sheet, 'киев');
    await pickRow(sheet, 'Котлета по-киевски').click();
    await search(sheet, 'пюре');
    await pickRow(sheet, 'Картофельное пюре').click();
    await expect.poll(() => storedLog(page)).toBe(2);
    expect((await syncNow(page)).pending).toBeGreaterThan(0);
    await page.reload();
    await ready(page);
    await nutritionTab(page);
    await expect(dayRows(page).getByRole('button')).toHaveCount(2);
    await expect(today(page).locator('.food-bar').first()).toContainText('692 ккал');

    await context.setOffline(false);
    expect((await syncNow(page)).pending).toBe(0);
    const log = () => rows(fake.gas, 'App_FoodLog').filter((r) => !r.deleted || r.deleted === 'FALSE');
    expect(log().map((r) => [r.date, r.name, Number(r.kcal)]).sort()).toEqual([[date, 'Картофельное пюре', 180], [date, 'Котлета по-киевски', 512]]);
    const day = () => rows(fake.gas, 'App_Nutrition').filter((r) => r.date === date);
    expect(day().map((r) => [Number(r.kcal), r.source, r.status])).toEqual([[692, 'diary', 'draft']]);
    await syncNow(page);
    expect(log()).toHaveLength(2);
    expect(day()).toHaveLength(1);
  } finally {
    fake.server.close();
  }
});

test('07:00: a dish at 23:30 is still today at 06:59 (draft); at 07:01 the day is final and a new one begins; with «Учётный день» 05:00 — at 05:00', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-16T23:30:00+03:00'));
  await open(page);
  await importCatalog(page);
  await nutritionTab(page);
  let sheet = await openPicker(page);
  await search(sheet, 'киев');
  await pickRow(sheet, 'Котлета по-киевски').click();
  await expect.poll(() => storedLog(page)).toBe(1);
  await sheet.getByRole('button', { name: 'Закрыть', exact: true }).click();
  await expect(today(page)).toContainText('16 декабря');
  await expect(today(page)).toContainText('черновик · дневник');

  const at = async (time) => {
    await page.clock.setFixedTime(new Date(time));
    await page.reload();
    await ready(page);
    await nutritionTab(page);
  };
  await at('2026-12-17T06:59:00+03:00');
  await expect(today(page)).toContainText('16 декабря');
  await expect(today(page)).toContainText('черновик · дневник');
  await expect(dayRows(page)).toContainText('Котлета по-киевски');
  expect((await rec(page, '2026-12-16')).status).toBe('draft');

  await at('2026-12-17T07:01:00+03:00');
  await expect(today(page)).toContainText('17 декабря');
  await expect(today(page)).toContainText('записей ещё нет');
  await expect(days(page).getByRole('button', { name: /16 декабря/ })).toContainText('дневник · итог подтверждён');
  await expect.poll(async () => (await rec(page, '2026-12-16')).status).toBe('final');

  // The accounting day from 05:00: a dish at 23:30 on the 17th is final at 05:01 on the 18th.
  await page.evaluate(() => window.__trainer.store.setKV({ nutritionDayStart: 5 }));
  await page.clock.setFixedTime(new Date('2026-12-17T23:30:00+03:00'));
  sheet = await openPicker(page);
  await search(sheet, 'пюре');
  await pickRow(sheet, 'Картофельное пюре').click();
  await expect.poll(() => storedLog(page)).toBe(2);
  expect((await rec(page, '2026-12-17')).status).toBe('draft');
  await at('2026-12-18T04:59:00+03:00');
  await expect(today(page)).toContainText('17 декабря');
  expect((await rec(page, '2026-12-17')).status).toBe('draft');
  await at('2026-12-18T05:01:00+03:00');
  await expect(today(page)).toContainText('18 декабря');
  await expect(days(page).getByRole('button', { name: /17 декабря/ })).toContainText('дневник · итог подтверждён');
  await expect.poll(async () => (await rec(page, '2026-12-17')).status).toBe('final');
});

test('a manual day and the diary: two sums; «Оставить запись» hides them until the diary changes; «Взять из дневника»; «Вернуть мои»', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-16T14:00:00+03:00'));
  await open(page);
  await importCatalog(page);
  await page.evaluate(() => window.__trainer.store.saveNutrition({ date: '2026-12-16', kcal: 3000, protein: 150, fat: 80, carbs: 380, status: 'draft' }));
  await nutritionTab(page);
  const sheet = await openPicker(page);
  await search(sheet, 'киев');
  await pickRow(sheet, 'Котлета по-киевски').click();
  await sheet.getByRole('button', { name: 'Закрыть', exact: true }).click();

  const notice = page.getByRole('status', { name: 'Две суммы, 16 декабря' });
  await expect(notice).toContainText('16 декабря: две суммы');
  await expect(notice).toContainText('Дневник: 512 ккал · Б 25,1 · Ж 30 · У 18,4.');
  await expect(notice).toContainText('Запись (вручную): 3000 ккал · Б 150 · Ж 80 · У 380.');
  await expect(today(page).locator('.food-other')).toContainText('Итог дня — вручную: 3000 ккал. В дневнике: 512 ккал');
  await expect(today(page).locator('.food-bar').first()).toContainText('3000 ккал');
  expect((await rec(page, '2026-12-16')).source).toBe('manual');

  await notice.getByRole('button', { name: 'Оставить запись' }).click();
  await expect(notice).toHaveCount(0);
  expect((await rec(page, '2026-12-16')).kcal).toBe(3000);

  // The diary changed: asked again.
  await (await openPicker(page)).getByLabel('Поиск еды').fill('пюре');
  await pickRow(picker(page), 'Картофельное пюре').click();
  await picker(page).getByRole('button', { name: 'Закрыть', exact: true }).click();
  await expect(notice).toContainText('Дневник: 692 ккал');
  await notice.getByRole('button', { name: 'Взять из дневника' }).click();
  await expect(notice).toHaveCount(0);
  await expect.poll(() => rec(page, '2026-12-16')).toMatchObject({ kcal: 692, source: 'diary', status: 'draft' });
  const replaced = page.getByRole('status', { name: 'Замена ручной записи, 16 декабря' });
  await expect(replaced).toContainText('16 декабря: дневник заменил ваши значения');
  await expect(replaced).toContainText('Было вручную: 3000 ккал · Б 150 · Ж 80 · У 380.');
  await expect(replaced.getByRole('button', { name: 'Оставить дневник' })).toBeVisible();

  await replaced.getByRole('button', { name: 'Вернуть мои' }).click();
  await expect(replaced).toHaveCount(0);
  await expect.poll(() => rec(page, '2026-12-16')).toMatchObject({ kcal: 3000, source: 'manual' });
  await expect(notice).toHaveCount(0); // his own numbers, chosen again: not asked until the diary changes
  await expect(today(page).locator('.food-other')).toContainText('Итог дня — вручную: 3000 ккал. В дневнике: 692 ккал');
});

test('the day sheet: «Пересчитать по каталогу» shows the difference first; «Закрыть день» / «Открыть день»; a past day from «Дни» gets a dish', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-16T15:00:00+03:00'));
  await open(page);
  await importCatalog(page);
  await page.evaluate(async () => {
    const { store } = window.__trainer;
    await store.addFood({ itemId: 'st_kiev' });
    await store.addFood({ itemId: 'st_pure', date: '2026-12-15' });
    await store.saveFoodItem({ kcal: 540 }, { id: 'st_kiev' });
  });
  await nutritionTab(page);
  await today(page).getByRole('button', { name: /Дневник за 16 декабря/ }).click();
  const day = page.getByRole('dialog', { name: 'Дневник, 16 декабря' });
  await expect(day).toContainText('черновик · дневник');
  await expect(day).toContainText('В дневнике: 512 ккал · Б 25,1 · Ж 30 · У 18,4');
  await day.getByRole('button', { name: 'Пересчитать по каталогу' }).click();
  const diff = page.getByRole('dialog', { name: 'Пересчитать по каталогу' });
  await expect(diff.getByRole('list', { name: 'Что изменится' })).toContainText('Котлета по-киевски: 512 → 540 ккал');
  await expect(diff).toContainText('День: 512 → 540 ккал');
  expect((await rec(page, '2026-12-16')).kcal).toBe(512); // nothing written before «Пересчитать»
  await diff.getByRole('button', { name: 'Пересчитать', exact: true }).click();
  await expect(diff).toHaveCount(0);
  await expect.poll(async () => (await rec(page, '2026-12-16')).kcal).toBe(540);
  await expect(day).toContainText('В дневнике: 540 ккал');
  await day.getByRole('button', { name: 'Пересчитать по каталогу' }).click();
  await expect(page.locator('.toast')).toContainText('Всё совпадает с каталогом');

  await day.getByRole('button', { name: 'Закрыть день' }).click();
  await expect.poll(async () => (await rec(page, '2026-12-16')).status).toBe('final');
  await expect(day).toContainText('итог подтверждён · дневник');
  await day.getByRole('button', { name: 'Открыть день' }).click();
  await expect.poll(async () => (await rec(page, '2026-12-16')).status).toBe('draft');
  await day.getByRole('button', { name: 'Закрыть', exact: true }).click();

  // A past day from «Дни»: its own sheet, and the picker adds to that date.
  await days(page).getByRole('button', { name: /15 декабря/ }).click();
  const past = page.getByRole('dialog', { name: 'Дневник, 15 декабря' });
  await expect(past).toContainText('итог подтверждён · дневник');
  await past.getByRole('button', { name: '+ Еда в этот день' }).click();
  const sheet = picker(page, 'Еда, 15 декабря');
  await search(sheet, 'люля');
  await pickRow(sheet, 'Люля-кебаб из курицы').click();
  await expect.poll(async () => (await entries(page, '2026-12-15')).map((e) => e.name)).toEqual(['Картофельное пюре', 'Люля-кебаб из курицы']);
  expect((await rec(page, '2026-12-15')).kcal).toBe(480);
  expect((await entries(page, '2026-12-16')).length).toBe(1);
  await sheet.getByRole('button', { name: 'Закрыть', exact: true }).click();
  await expect(past.getByRole('list', { name: 'Записи, 15 декабря' }).getByRole('button')).toHaveCount(2);
  // «Итог дня вручную» → the usual day sheet.
  await past.getByRole('button', { name: 'Итог дня вручную' }).click();
  await expect(page.getByRole('dialog', { name: 'Питание, 15 декабря' })).toBeVisible();
});

test('an entry whose dish left the catalog: only the amount and «съел %» change, the snapshot is scaled; the name stays', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-16T12:00:00+03:00'));
  await open(page);
  const batch = await page.evaluate(async (csv) => {
    const { store } = window.__trainer;
    const { parseCatalogCsv } = await import('/js/lib/food.js');
    const r = await store.importFoodCatalog(parseCatalogCsv(csv).rows.map((x) => x.item));
    await store.addFood({ itemId: 'st_kiev' });
    return r.batch;
  }, CSV);
  await page.evaluate((b) => window.__trainer.store.undoFoodImport(b), batch);
  await nutritionTab(page);
  await dayRows(page).getByRole('button', { name: /Котлета по-киевски/ }).click();
  const edit = page.getByRole('dialog', { name: 'Котлета по-киевски' });
  await expect(edit).toContainText('Этого блюда нет в каталоге');
  await edit.getByRole('group', { name: 'Количество' }).getByRole('button', { name: '½', exact: true }).click();
  await expect(edit.locator('.food-total')).toHaveText('256 ккал · Б 12,6 · Ж 15 · У 9,2');
  await edit.getByRole('button', { name: 'Сохранить' }).click();
  await expect.poll(() => entries(page, '2026-12-16')).toEqual([expect.objectContaining({ name: 'Котлета по-киевски', qty: 0.5, kcal: 256 })]);
  expect((await rec(page, '2026-12-16')).kcal).toBe(256);
  await expect(dayRows(page).getByRole('button', { name: /Котлета по-киевски/ })).toContainText('½ порции');
});

// Fix: an eaten entry edited after the catalog changed was priced by the catalog (and took its new
// name) even when only the amount changed; the sheet showed the catalog's total.
test('an eaten entry after the catalog changed: «½» halves what was eaten (shown before saving), the name stays; other options → the current catalog, with a note', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-16T13:05:00+03:00'));
  await open(page);
  await importCatalog(page);
  await page.evaluate(async () => {
    const { store } = window.__trainer;
    await store.addFood({ itemId: 'st_kiev' });
    await store.addFood({ itemId: 'sw_sub', presetId: 'my' });
    await store.saveFoodItem({ name: 'Котлета NEW', place: 'Другое место', kcal: 700, protein: 40 }, { id: 'st_kiev' });
    await store.saveFoodItem({ kcal: 400 }, { id: 'sw_sub' });
  });
  await nutritionTab(page);
  const note = 'Варианты изменены — пересчёт по текущему каталогу';
  const kiev = dayRows(page).getByRole('button', { name: /Котлета по-киевски/ });
  await expect(kiev).toContainText('512 ккал');
  await kiev.click();
  let edit = page.getByRole('dialog', { name: 'Котлета по-киевски' });
  await expect(edit.locator('.food-total')).toHaveText('512 ккал · Б 25,1 · Ж 30 · У 18,4');
  await edit.getByRole('group', { name: 'Количество' }).getByRole('button', { name: '½', exact: true }).click();
  await expect(edit.locator('.food-total')).toHaveText('256 ккал · Б 12,6 · Ж 15 · У 9,2');
  await expect(edit.getByText(note)).toHaveCount(0);
  await edit.getByRole('button', { name: 'Сохранить' }).click();
  await expect(edit).toHaveCount(0);
  await expect.poll(async () => (await entries(page, '2026-12-16'))[0]).toMatchObject({ name: 'Котлета по-киевски', qty: 0.5, kcal: 256 });
  await expect(kiev).toContainText('256 ккал');
  await expect(kiev).toContainText('Столовая Тест');
  expect((await rec(page, '2026-12-16')).kcal).toBe(256 + 1020);

  // The sub with its preset: as it was it stays 1020; «Чесночный ранч» 50% is priced by the catalog now.
  const sub = dayRows(page).getByRole('button', { name: /Мой саб/ });
  await sub.click();
  edit = page.getByRole('dialog', { name: 'Сэндвич Курица терияки · Мой саб' });
  await expect(edit.locator('.food-total')).toContainText('1020 ккал');
  await expect(edit.getByText(note)).toHaveCount(0);
  await edit.getByRole('group', { name: 'Чесночный ранч: съел %' }).getByRole('button', { name: '50%' }).click();
  await expect(edit.getByText(note)).toBeVisible();
  await expect(edit.locator('.food-total')).toContainText('998 ккал');
  await edit.getByRole('button', { name: 'Сохранить' }).click();
  await expect(edit).toHaveCount(0);
  await expect.poll(async () => (await entries(page, '2026-12-16'))[1].kcal).toBe(998);
  await expect(sub).toContainText('998 ккал');
  expect((await rec(page, '2026-12-16')).kcal).toBe(256 + 998);
});

test('320 px (iPhone SE): «Питание» with the diary, the picker and the configurator fit without sideways scrolling', async ({ browser }) => {
  const context = await browser.newContext({ ...devices['iPhone SE'], locale: 'ru-RU', timezoneId: 'Europe/Moscow' });
  const page = await context.newPage();
  try {
    await page.clock.setFixedTime(new Date('2026-12-16T13:00:00+03:00'));
    await open(page);
    await importCatalog(page);
    await goals(page, '2026-12-01');
    await page.evaluate(async () => {
      const { store } = window.__trainer;
      await store.addFood({ itemId: 'sw_sub', presetId: 'my' });
      await store.addFood({ itemId: 'st_caesar' });
    });
    expect(page.viewportSize().width).toBe(320);
    await nutritionTab(page);
    // Every element inside the viewport's width (the chip rows wrap, nothing scrolls sideways).
    const overflow = (scope) =>
      page.evaluate((sel) => {
        const vw = window.innerWidth;
        const out = [];
        for (const el of document.querySelectorAll(sel)) {
          const r = el.getBoundingClientRect();
          if (r.width && (r.right > vw + 0.5 || r.left < -0.5)) out.push(`${el.tagName}.${el.className} ${Math.round(r.left)}–${Math.round(r.right)}`);
        }
        const body = document.querySelector('.sheet:last-of-type .sheet__body');
        if (body && body.scrollWidth > body.clientWidth) out.push(`sheet body ${body.scrollWidth} > ${body.clientWidth}`);
        return out;
      }, scope);
    expect(await overflow('main *')).toEqual([]);
    await expect(page.getByRole('button', { name: 'Добавить еду' })).toBeInViewport();

    const sheet = await openPicker(page);
    await sheet.getByRole('list', { name: 'Все места' }).getByRole('button', { name: /Сэндвич-бар Тест/ }).click();
    const place = sheet.getByRole('list', { name: 'Сэндвич-бар Тест', exact: true });
    await expect(pickRow(place, 'Сэндвич Курица терияки · Мой саб')).toBeVisible();
    expect(await overflow('.sheet *')).toEqual([]);
    await place.getByRole('button', { name: 'Количество и опции: Сэндвич Курица терияки · Мой саб' }).click();
    const conf = page.getByRole('dialog', { name: 'Сэндвич Курица терияки', exact: true });
    await expect(conf.getByRole('group', { name: 'Чесночный ранч: съел %' })).toBeVisible();
    await conf.getByRole('button', { name: 'Своё' }).click();
    expect(await overflow('.sheet *')).toEqual([]);
    await expect(conf.getByRole('button', { name: 'Добавить' })).toBeInViewport();
  } finally {
    await context.close();
  }
});

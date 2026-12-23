// «Питание → Каталог еды» (v1.9.0): the CSV import through its sheet (the plan first: new / the same /
// different / errors; nothing written before «Записать»; undo), a re-import that keeps presets made in
// the app, an item added by hand (a drink per 100 ml), edited, archived and restored, the item card,
// 320 px, a 600-row file, and a dish pasted from ChatGPT (the preview, written, undone). Synthetic catalog only (tests/fixtures/synthetic/food-catalog.csv).
import { test, expect, devices } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStatic } from '../helpers/servers.js';
import { ready } from './helpers.js';

const CSV = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/synthetic/food-catalog.csv'), 'utf8');
// The fixture's sandwich without its preset «Мой саб» (as a CSV made on the computer, presets are made in the app).
const PRESET = ', ""presets"": [{""id"": ""my"", ""name"": ""Мой саб"", ""choice"": {""size"": ""30"", ""bread"": ""white"", ""cheese"": ""std"", ""sauce"": [""ranch"", ""mustard""], ""extra"": [""onion""]}}]';
const KIEV_512 = 'st_kiev,Котлета по-киевски,Столовая Тест,dish,portion,250,portion,512,';
const SUB_382 = 'sw_sub,Сэндвич Курица терияки,Сэндвич-бар Тест,dish,portion,,portion,382,';

let web;
let base;
test.beforeAll(async () => {
  web = await startStatic({ port: 0 });
  base = `http://127.0.0.1:${web.address().port}/`;
});
test.afterAll(() => web?.close());

// The «Каталог еды» row of «Питание» belongs to the diary screen; the route is the same.
async function openCatalog(page) {
  await page.goto(base);
  await ready(page);
  await page.evaluate(() => import('./js/ui/core.js').then(({ app }) => app.ui.go({ tab: 'body', view: { type: 'food-catalog' } })));
  await expect(page.getByRole('heading', { name: 'Каталог еды' })).toBeVisible();
}
const seed = (page, text = CSV) =>
  page.evaluate(async (t) => {
    const { parseCatalogCsv } = await import('./js/lib/food.js');
    await window.__trainer.store.importFoodCatalog(parseCatalogCsv(t).rows.map((r) => r.item));
  }, text);
const item = (page, id) => page.evaluate((x) => window.__trainer.store.state.foodItems.get(x) || null, id);
const liveIds = (page) => page.evaluate(() => [...window.__trainer.store.state.foodItems.values()].filter((i) => !i.deleted).map((i) => i.id).sort());
const importSheet = (page) => page.getByRole('dialog', { name: 'Импорт каталога' });
async function chooseFile(page, text, name = 'catalog.csv') {
  await page.locator('main').getByRole('button', { name: 'Импорт CSV' }).click();
  const sheet = importSheet(page);
  await sheet.locator('input[type=file]').setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(text, 'utf8') });
  return sheet;
}
async function dropSheet(page, sheet) {
  await sheet.getByRole('button', { name: 'Закрыть' }).click();
  await page.getByRole('button', { name: 'Не сохранять' }).click();
  await expect(sheet).toHaveCount(0);
}
const places = (page) => page.getByRole('list', { name: 'Места' });
const place = (page, name) => places(page).getByRole('button', { name: new RegExp(`^${name}`) });
const toast = (page) => page.locator('.toast');

test('the fixture through «Импорт CSV»: the plan, «Записать 13», places, search «кие», «Отменить» removes all', async ({ page }) => {
  await openCatalog(page);
  await expect(page.locator('main')).toContainText('Каталог пуст');
  const sheet = await chooseFile(page, CSV, 'food-catalog.csv');
  await expect(sheet.locator('.nutr-plan')).toHaveText('Новых: 13 · совпадают: 0 · отличаются: 0 · ошибок: 0');
  await expect(sheet).toContainText('Новые: Бургерная Тест — 4, Дом — 1, Магазин Тест — 2, Столовая Тест — 5, Сэндвич-бар Тест — 1 (из них в архив: 1).');
  expect(await liveIds(page)).toEqual([]); // nothing before «Записать»
  await sheet.getByRole('button', { name: 'Записать 13' }).click();
  await expect(sheet).toHaveCount(0);
  await expect(toast(page)).toContainText('Записано блюд: 13');
  expect((await liveIds(page)).length).toBe(13);
  expect((await item(page, 'st_soup_old')).archived).toBe(true);

  await expect(page.locator('.food-cat__summary')).toHaveText('12 блюд в 5 местах · в архиве 1');
  await expect(places(page).locator('.food-cat__place .row__title')).toHaveText(['Бургерная Тест', 'Дом', 'Магазин Тест', 'Столовая Тест', 'Сэндвич-бар Тест']);
  await place(page, 'Столовая Тест').click();
  const canteen = page.getByRole('list', { name: 'Столовая Тест' });
  await expect(canteen.locator('.food-cat__item .row__title')).toHaveText(['Картофельное пюре', 'Котлета по-киевски', 'Люля-кебаб из курицы', 'Салат «Цезарь», малый']);
  await expect(canteen.locator('.food-cat__item', { hasText: 'Котлета' }).locator('.row__sub')).toHaveText('блюдо · 1 порция, 250 г · 512 ккал · Б 25,1 · Ж 30 · У 18,4');
  await expect(canteen.locator('.food-cat__item', { hasText: 'Цезарь' }).locator('.row__sub')).toContainText('≈260 ккал'); // confidence low
  await page.getByLabel('Поиск по каталогу').fill('кие');
  const found = page.getByRole('list', { name: 'Найдено в каталоге' });
  await expect(found.locator('.row__title')).toHaveText(['Котлета по-киевски']);

  await toast(page).getByRole('button', { name: 'Отменить' }).click();
  await expect.poll(() => liveIds(page)).toEqual([]);
  await expect(page.locator('main')).toContainText('Каталог пуст');
});

test('a re-import: the same file writes nothing; a changed kcal is shown, not ticked, written only when ticked; app presets survive', async ({ page }) => {
  await openCatalog(page);
  await seed(page);
  let sheet = await chooseFile(page, CSV);
  await expect(sheet.locator('.nutr-plan')).toHaveText('Новых: 0 · совпадают: 13 · отличаются: 0 · ошибок: 0');
  await expect(sheet.getByRole('button', { name: 'Нечего записывать' })).toBeDisabled();
  await dropSheet(page, sheet);

  const changed = CSV.replace(`${KIEV_512}25.1,`, `${KIEV_512.replace(',512,', ',540,')}25.1,`);
  expect(changed).not.toBe(CSV);
  sheet = await chooseFile(page, changed);
  await expect(sheet.locator('.nutr-plan')).toHaveText('Новых: 0 · совпадают: 12 · отличаются: 1 · ошибок: 0');
  const list = sheet.getByRole('list', { name: 'Отличаются от каталога' });
  await expect(list).toHaveText('Котлета по-киевски · Столовая Тест — ккал 512 → 540');
  await expect(list.getByRole('checkbox')).not.toBeChecked();
  await expect(sheet.getByRole('button', { name: 'Нечего записывать' })).toBeDisabled();
  expect((await item(page, 'st_kiev')).kcal).toBe(512);
  await list.getByRole('checkbox').check();
  await sheet.getByRole('button', { name: 'Записать 1' }).click();
  await expect(sheet).toHaveCount(0);
  await expect(toast(page)).toContainText('Записано блюд: 1');
  expect((await item(page, 'st_kiev')).kcal).toBe(540);

  // A preset made in the app; the CSV from the computer has none for the sandwich.
  await page.evaluate(() => window.__trainer.store.savePreset('sw_sub', { name: 'Без сыра', choice: { bread: 'white', cheese: 'none' } }));
  const noPresets = changed.replace(PRESET, '');
  expect(noPresets).not.toBe(changed);
  sheet = await chooseFile(page, noPresets);
  await expect(sheet.locator('.nutr-plan')).toHaveText('Новых: 0 · совпадают: 13 · отличаются: 0 · ошибок: 0');
  await dropSheet(page, sheet);
  // The sandwich changed on the computer: replaced, and its presets made in the app are kept.
  sheet = await chooseFile(page, noPresets.replace(SUB_382, SUB_382.replace(',382,', ',390,')));
  await expect(sheet.locator('.nutr-plan')).toHaveText('Новых: 0 · совпадают: 12 · отличаются: 1 · ошибок: 0');
  await sheet.getByRole('button', { name: 'Отметить все' }).click();
  await sheet.getByRole('button', { name: 'Записать 1' }).click();
  await expect(sheet).toHaveCount(0);
  const sub = await item(page, 'sw_sub');
  expect(sub.kcal).toBe(390);
  expect(sub.options.presets.map((p) => p.name)).toEqual(['Мой саб', 'Без сыра']);
});

// Fix: the fixture's sandwich has a preset («Мой саб»); the same file again after a preset made in the
// app was «отличаются: 1» (options) and, ticked, dropped the app's preset.
test('the file with presets again after «Тестовый» was made in the app: «совпадают: 13», nothing written; a changed sandwich keeps both presets', async ({ page }) => {
  await openCatalog(page);
  await seed(page);
  await page.evaluate(() => window.__trainer.store.savePreset('sw_sub', { name: 'Тестовый', choice: { bread: 'grain', sauce: ['ranch'] } }));
  const before = await item(page, 'sw_sub');
  expect(before.options.presets.map((p) => p.name)).toEqual(['Мой саб', 'Тестовый']);
  let sheet = await chooseFile(page, CSV);
  await expect(sheet.locator('.nutr-plan')).toHaveText('Новых: 0 · совпадают: 13 · отличаются: 0 · ошибок: 0');
  await expect(sheet.getByRole('button', { name: 'Нечего записывать' })).toBeDisabled();
  await dropSheet(page, sheet);
  expect(await item(page, 'sw_sub')).toEqual(before);

  sheet = await chooseFile(page, CSV.replace(SUB_382, SUB_382.replace(',382,', ',390,')));
  await expect(sheet.locator('.nutr-plan')).toHaveText('Новых: 0 · совпадают: 12 · отличаются: 1 · ошибок: 0');
  const list = sheet.getByRole('list', { name: 'Отличаются от каталога' });
  await expect(list).toHaveText('Сэндвич Курица терияки · Сэндвич-бар Тест — ккал 382 → 390');
  await list.getByRole('checkbox').check();
  await sheet.getByRole('button', { name: 'Записать 1' }).click();
  await expect(sheet).toHaveCount(0);
  const sub = await item(page, 'sw_sub');
  expect(sub.kcal).toBe(390);
  expect(sub.options.presets.map((p) => p.name)).toEqual(['Мой саб', 'Тестовый']);
});

test('a CSV with errors: line numbers and reasons, the rest importable; more than 8 errors fold', async ({ page }) => {
  await openCatalog(page);
  const head = 'id,name,place,kind,unit,portion,per,kcal,protein,fat,carbs';
  let sheet = await chooseFile(page, [head, ...Array.from({ length: 10 }, (_, i) => `t_x${i},Блюдо ${i},Кафе Тест,dish,portion,200,portion,9999,10,10,30`)].join('\n'));
  await expect(sheet.locator('.nutr-plan')).toHaveText('Новых: 0 · совпадают: 0 · отличаются: 0 · ошибок: 10');
  await expect(sheet.getByRole('alert').locator('div')).toHaveCount(8);
  await sheet.getByRole('button', { name: '…и ещё 2' }).click();
  await expect(sheet.getByRole('alert').locator('div')).toHaveCount(10);
  await expect(sheet.getByRole('alert')).toContainText('Строка 11: калории: нужно число 0–5000');
  await expect(sheet.getByRole('button', { name: 'Нечего записывать' })).toBeDisabled();
  await dropSheet(page, sheet);

  sheet = await chooseFile(page, [
    head,
    't_a,Блюдо А,Кафе Тест,dish,portion,200,portion,300,10,10,30',
    't_b,Блюдо Б,Кафе Тест,dish,portion,200,portion,,10,10,30',
    't_c,Блюдо В,Кафе Тест,dish,portion,200,100,300,10,10,30',
    't_a,Блюдо А ещё раз,Кафе Тест,dish,portion,200,portion,310,10,10,30',
  ].join('\n'));
  await expect(sheet.locator('.nutr-plan')).toHaveText('Новых: 1 · совпадают: 0 · отличаются: 0 · ошибок: 3');
  const alert = sheet.getByRole('alert');
  await expect(alert).toContainText('Строка 3: калории: нет значения');
  await expect(alert).toContainText('Строка 4: на 100: только для единиц ml или g');
  await expect(alert).toContainText('Строка 5: id t_a уже есть выше в файле');
  expect(await liveIds(page)).toEqual([]);
  await sheet.getByRole('button', { name: 'Записать 1' }).click();
  await expect(sheet).toHaveCount(0);
  expect(await liveIds(page)).toEqual(['t_a']);
  expect((await item(page, 't_a')).kcal).toBe(300);
});

test('by hand: a drink per 100 ml with 500 ml by one tap appears under its place; edit kcal; archive and restore', async ({ page }) => {
  await openCatalog(page);
  await page.getByRole('button', { name: 'Добавить блюдо' }).click();
  const form = page.getByRole('dialog', { name: 'Новое блюдо' });
  await expect(form.getByRole('button', { name: 'Сохранить' })).toBeDisabled();
  await form.getByLabel('Название').fill('Морс клюквенный');
  await form.getByLabel('Место').fill('Кафе Тест');
  await form.getByLabel('Тип').selectOption({ label: 'напиток' });
  await form.getByLabel('Единица').selectOption({ label: 'мл' });
  await form.getByRole('group', { name: 'Значения' }).getByRole('button', { name: 'на 100 мл' }).click();
  await form.getByLabel('Ккал на 100 мл').fill('abc');
  await expect(form.getByRole('alert')).toContainText('калории: нужно число 0–5000');
  await expect(form.getByRole('button', { name: 'Сохранить' })).toBeDisabled();
  await form.getByLabel('Ккал на 100 мл').fill('45');
  await form.getByLabel('Белки, г').fill('0,1');
  await form.getByLabel('Углеводы, г').fill('11');
  await form.getByLabel('Одним касанием, мл').fill('500');
  // Options are JSON, checked while typing.
  await form.getByRole('button', { name: 'Ещё: опции (JSON)' }).click();
  await form.getByLabel('Опции (JSON)').fill('{"groups": [');
  await expect(form.getByRole('alert')).toContainText('Опции: не JSON');
  await expect(form.getByRole('button', { name: 'Сохранить' })).toBeDisabled();
  await form.getByLabel('Опции (JSON)').fill('');
  await expect(form.getByRole('alert')).toHaveCount(0);
  await form.getByRole('button', { name: 'Сохранить' }).click();
  await expect(form).toHaveCount(0);
  await expect(toast(page)).toContainText('Сохранено');
  const id = (await liveIds(page))[0];
  expect(await item(page, id)).toMatchObject({ name: 'Морс клюквенный', place: 'Кафе Тест', kind: 'drink', unit: 'ml', per: '100', kcal: 45, protein: 0.1, fat: null, carbs: 11, defaultQty: 500, source: 'manual', archived: false });

  await expect(page.locator('.food-cat__summary')).toHaveText('1 блюдо в 1 месте');
  await place(page, 'Кафе Тест').click();
  const cafe = page.getByRole('list', { name: 'Кафе Тест' });
  await expect(cafe.locator('.food-cat__item .row__sub')).toHaveText('напиток · на 100 мл · 45 ккал · Б 0,1 · У 11');
  await cafe.getByRole('button', { name: /Морс клюквенный/ }).click();
  const card = page.getByRole('dialog', { name: 'Морс клюквенный' });
  await expect(card).toContainText('Одним касанием500 мл');
  await expect(card).toContainText('Источниквручную');
  await card.getByRole('button', { name: 'Изменить' }).click();
  const edit = page.getByRole('dialog', { name: 'Изменить блюдо' });
  await expect(edit.getByLabel('Ккал на 100 мл')).toHaveValue('45');
  await expect(edit.getByRole('button', { name: 'Сохранить' })).toBeDisabled(); // nothing changed yet
  await edit.getByLabel('Ккал на 100 мл').fill('48');
  await edit.getByRole('button', { name: 'Сохранить' }).click();
  await expect(edit).toHaveCount(0);
  await expect(card).toContainText('48 ккал');
  expect(await item(page, id)).toMatchObject({ kcal: 48, defaultQty: 500, per: '100' });

  await card.getByRole('button', { name: 'В архив' }).click();
  await expect(toast(page)).toContainText('Прошлые записи не изменятся');
  await expect(card.getByRole('button', { name: 'Вернуть из архива' })).toBeVisible();
  await card.getByRole('button', { name: 'Закрыть' }).click();
  expect((await item(page, id)).archived).toBe(true);
  await expect(places(page)).toHaveCount(0);
  await expect(page.locator('.food-cat__summary')).toHaveText('0 блюд в 0 местах · в архиве 1');
  await page.getByRole('button', { name: /Показать архив/ }).click();
  const archive = page.getByRole('list', { name: 'Архив' });
  await expect(archive.locator('.row__title')).toHaveText(['Морс клюквенный']);
  await expect(archive.locator('.tag')).toHaveText('архив');
  await archive.getByRole('button', { name: /Морс клюквенный/ }).click();
  await card.getByRole('button', { name: 'Вернуть из архива' }).click();
  await expect(card.getByRole('button', { name: 'В архив' })).toBeVisible();
  await card.getByRole('button', { name: 'Закрыть' }).click();
  expect((await item(page, id)).archived).toBe(false);
  await expect(place(page, 'Кафе Тест')).toBeVisible();

  // The place stays open as it was; «+ Добавить сюда» starts the form with that place.
  await expect(place(page, 'Кафе Тест')).toHaveAttribute('aria-expanded', 'true');
  await page.getByRole('list', { name: 'Кафе Тест' }).getByRole('button', { name: '+ Добавить сюда' }).click();
  await expect(page.getByRole('dialog', { name: 'Новое блюдо' }).getByLabel('Место')).toHaveValue('Кафе Тест');
});

test('the item card: values, source, confidence «≈», options and presets; an edit keeps the presets; «Скопировать CSV»', async ({ page, context }) => {
  await openCatalog(page);
  await seed(page);
  // The whole catalog as CSV (archived items too), without the BOM a pasted text does not need.
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base.replace(/\/$/, '') });
  await page.getByRole('button', { name: 'Скопировать CSV' }).click();
  await expect(toast(page)).toContainText('Скопировано');
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied.startsWith('id,name,place,kind,unit,portion,per,kcal,protein,fat,carbs,defaultQty,options,source,confidence,note,tags,archived\r\n')).toBe(true);
  const back = await page.evaluate(async (t) => (await import('./js/lib/food.js')).parseCatalogCsv(t), copied);
  expect(back.errors).toEqual([]);
  expect(back.rows.map((r) => r.item.id).sort()).toEqual(await liveIds(page));
  await page.getByLabel('Поиск по каталогу').fill('цезарь');
  await page.getByRole('list', { name: 'Найдено в каталоге' }).getByRole('button', { name: /Цезарь/ }).click();
  let card = page.getByRole('dialog', { name: 'Салат «Цезарь», малый' });
  await expect(card).toContainText('На порцию≈260 ккал · Б 12 · Ж 19 · У 9');
  await expect(card).toContainText('Точность≈ низкая');
  await expect(card).toContainText('Источникоценка по составу');
  await expect(card).toContainText('Оценка по составу: курица, салат, соус "цезарь" без гренок');
  await card.getByRole('button', { name: 'Закрыть' }).click();

  await page.getByLabel('Поиск по каталогу').fill('сэндвич');
  await page.getByRole('list', { name: 'Найдено в каталоге' }).getByRole('button', { name: /Сэндвич/ }).click();
  card = page.getByRole('dialog', { name: 'Сэндвич Курица терияки' });
  await expect(card).toContainText('ОпцииРазмер, Хлеб, Сыр, Соусы, Допы · пресеты: Мой саб');
  await card.getByRole('button', { name: 'Изменить' }).click();
  const edit = page.getByRole('dialog', { name: 'Изменить блюдо' });
  await edit.getByLabel('Ккал на порцию').fill('385');
  await edit.getByRole('button', { name: 'Сохранить' }).click();
  await expect(edit).toHaveCount(0);
  const sub = await item(page, 'sw_sub');
  expect(sub.kcal).toBe(385);
  expect(sub.options.groups.map((g) => g.id)).toEqual(['size', 'bread', 'cheese', 'sauce', 'extra']);
  expect(sub.options.presets.map((p) => p.name)).toEqual(['Мой саб']);
  await expect(card).toContainText('385 ккал');
  await card.getByRole('button', { name: 'Закрыть' }).click();

  // The archived row of the file is found only with the archive shown.
  await page.getByLabel('Поиск по каталогу').fill('суп');
  await expect(page.locator('main')).toContainText('Ничего не найдено');
  await page.getByRole('button', { name: /Показать архив/ }).click();
  await expect(page.getByRole('list', { name: 'Найдено в каталоге' }).locator('.row__title')).toHaveText(['Суп дня']);
});

test('320 px (iPhone SE): the catalog, an item card, the form and the import fit without sideways scrolling', async ({ browser }) => {
  const context = await browser.newContext({ ...devices['iPhone SE'], locale: 'ru-RU', timezoneId: 'Europe/Moscow' });
  const page = await context.newPage();
  try {
    await openCatalog(page);
    await seed(page);
    const wide = () => page.evaluate(() => Math.max(document.scrollingElement.scrollWidth - window.innerWidth, ...[...document.querySelectorAll('.screen, .sheet__body')].map((el) => el.scrollWidth - el.clientWidth)));
    for (const name of ['Бургерная Тест', 'Дом', 'Магазин Тест', 'Сэндвич-бар Тест', 'Столовая Тест']) await place(page, name).click();
    await page.getByRole('button', { name: /Показать архив/ }).click();
    expect(await wide()).toBeLessThanOrEqual(0);
    for (const row of await page.locator('.food-cat__item').all()) {
      const box = await row.boundingBox();
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(320);
    }
    await page.getByRole('list', { name: 'Сэндвич-бар Тест' }).getByRole('button', { name: /Сэндвич/ }).click();
    const card = page.getByRole('dialog', { name: 'Сэндвич Курица терияки' });
    await expect(card.getByRole('button', { name: 'В архив' })).toBeVisible();
    expect(await wide()).toBeLessThanOrEqual(0);
    await card.getByRole('button', { name: 'Изменить' }).click();
    const edit = page.getByRole('dialog', { name: 'Изменить блюдо' });
    await edit.getByRole('button', { name: 'Ещё: опции (JSON)' }).click();
    await expect(edit.getByRole('button', { name: 'Сохранить' })).toBeInViewport();
    expect(await wide()).toBeLessThanOrEqual(0);
    await edit.getByRole('button', { name: 'Закрыть' }).click();
    await card.getByRole('button', { name: 'Закрыть' }).click();
    const sheet = await chooseFile(page, CSV.replace(`${KIEV_512}25.1,`, `${KIEV_512.replace(',512,', ',540,')}25.1,`).replace(SUB_382, SUB_382.replace(',382,', ',390,')));
    await expect(sheet.locator('.nutr-plan')).toHaveText('Новых: 0 · совпадают: 11 · отличаются: 2 · ошибок: 0');
    await expect(sheet.getByRole('button', { name: 'Нечего записывать' })).toBeInViewport();
    expect(await wide()).toBeLessThanOrEqual(0);
  } finally {
    await context.close();
  }
});

test('a 600-row file is parsed and planned in under 2 s; written; the same file again is «совпадают: 600»', async ({ page }) => {
  await openCatalog(page);
  const rows = ['\uFEFFid,name,place,kind,unit,portion,per,kcal,protein,fat,carbs,defaultQty,options,source,confidence,note,tags,archived'];
  for (let i = 0; i < 600; i++) {
    const drink = i % 7 === 0;
    rows.push([`t_${i}`, `"Синтетика № ${i}, вариант ${i % 3}"`, `Место ${i % 15}`, drink ? 'drink' : 'dish', drink ? 'ml' : 'portion', drink ? '' : 200 + (i % 50),
      drink ? '100' : 'portion', 100 + i, (i % 40) + 0.5, i % 30, (i % 60) + 0.1, drink ? 500 : '', '', 'estimate', i % 5 ? 'medium' : 'low', `заметка ${i}`, i % 4 ? '' : 'после зала', ''].join(','));
  }
  const text = rows.join('\r\n');
  let t0 = Date.now();
  let sheet = await chooseFile(page, text, 'big.csv');
  await expect(sheet.locator('.nutr-plan')).toHaveText('Новых: 600 · совпадают: 0 · отличаются: 0 · ошибок: 0', { timeout: 2000 });
  expect(Date.now() - t0).toBeLessThan(2000);
  await sheet.getByRole('button', { name: 'Записать 600' }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page.locator('.food-cat__summary')).toHaveText('600 блюд в 15 местах');
  t0 = Date.now();
  sheet = await chooseFile(page, text, 'big.csv');
  await expect(sheet.locator('.nutr-plan')).toHaveText('Новых: 0 · совпадают: 600 · отличаются: 0 · ошибок: 0', { timeout: 2000 });
  expect(Date.now() - t0).toBeLessThan(2000);
  // Typing in the text keeps working: parsed again a moment after the last key.
  await sheet.getByLabel('Текст CSV').press('Control+End');
  await sheet.getByLabel('Текст CSV').pressSequentially('\nt_new,Новое,Место 1,dish,portion,100,portion,200');
  await expect(sheet.locator('.nutr-plan')).toHaveText('Новых: 1 · совпадают: 600 · отличаются: 0 · ошибок: 0');
});

// Four blocks with the four outcomes; the canteen's puree as in the fixture except the kcal.
const pasteText = (soup) => [
  '**Блюдо:** Гречка с курицей\nПорция: 350 г\nКкал: 520 · Белки: 38 · Жиры: 14 · Углеводы: 58\nКомментарий: 200 г гречки, 150 г грудки, 10 г масла',
  'Блюдо: Рагу\nМесто: Дом\nПорция: 300 г\nКкал: 420 · Белки: 24 · Жиры: 18 · Углеводы: 40',
  'Блюдо: Морс\nНа: 100 мл\nКкал: 45 · Белки: 0 · Жиры: 0 · Углеводы: 11',
  `Блюдо: ${soup}\nМесто: Кафе Тест\nКкал: 900 · Белки: 38 · Жиры: 14 · Углеводы: 58`,
].join('\n\n');
const seedPasted = (page) => page.evaluate(() => window.__trainer.store.importFoodPaste('Блюдо: Рагу\nПорция: 300 г\nКкал: 380 · Белки: 24 · Жиры: 14 · Углеводы: 40\nБлюдо: Морс\nНа: 100 мл\nКкал: 45 · Белки: 0 · Жиры: 0 · Углеводы: 11'));
const pasteSheet = (page) => page.getByRole('dialog', { name: 'Блюдо из ChatGPT' });
const nbsp = (s) => s.replace(/\u00a0/g, ' ');

test('«Вставить из ChatGPT»: the preview of all four outcomes, nothing written before «Записать», «Отменить» puts all back', async ({ page, context }) => {
  await openCatalog(page);
  // The empty catalog has the button too.
  await page.locator('main').getByRole('button', { name: 'Вставить из ChatGPT' }).click();
  await expect(pasteSheet(page).getByRole('button', { name: 'Нечего записывать' })).toBeDisabled();
  await pasteSheet(page).getByRole('button', { name: 'Закрыть' }).click();
  await seedPasted(page);
  const before = await liveIds(page);
  expect(before.length).toBe(2);
  const ragu = before.find((id) => id.startsWith('h_ragu'));

  await page.locator('main').getByRole('button', { name: 'Вставить из ChatGPT' }).click();
  const sheet = pasteSheet(page);
  const text = sheet.getByLabel('Текст из ChatGPT');
  await text.fill('Дата: 2026-12-16\nКкал: 3250 · Белки: 160 · Жиры: 90 · Углеводы: 420');
  await expect(sheet.locator('.warn-line')).toHaveText('нет строки «Блюдо: …»; итог дня вставляется в «Питание → Вставить из ChatGPT»');
  await expect(sheet.getByRole('button', { name: 'Нечего записывать' })).toBeDisabled();

  await text.fill(pasteText('Суп'));
  const rows = sheet.getByRole('list', { name: 'Что будет записано' }).getByRole('listitem');
  await expect(rows.locator('.row__title')).toHaveText(['Гречка с курицей · Дом', 'Рагу · Дом', 'Морс · Дом', 'Суп · Кафе Тест']);
  await expect(rows.locator('.nutr-tag')).toHaveText(['создан', 'обновлён', 'без изменений', 'отклонён']);
  const subs = (await rows.locator('.row__sub').allTextContents()).map(nbsp);
  expect(subs).toEqual([
    '1 порция, 350 г · ≈520 ккал · Б 38 · Ж 14 · У 58',
    '1 порция, 300 г · ≈420 ккал · Б 24 · Ж 18 · У 40',
    'Изменится: ккал 380 → 420, Ж 14 → 18',
    'на 100 мл · ≈45 ккал · Б 0 · Ж 0 · У 11',
  ]);
  await expect(rows.nth(3).locator('.warn-line')).toHaveText('ккал не сходятся с БЖУ (по БЖУ ≈510 ккал)');
  expect(await liveIds(page)).toEqual(before);
  expect((await item(page, ragu)).kcal).toBe(380);

  await sheet.getByRole('button', { name: 'Записать 2 блюда' }).click();
  await expect(sheet).toHaveCount(0);
  await expect(toast(page)).toContainText('Записано блюд: 2');
  expect((await liveIds(page)).length).toBe(3);
  expect(await item(page, ragu)).toMatchObject({ kcal: 420, fat: 18, source: 'chatgpt' });
  await toast(page).getByRole('button', { name: 'Отменить' }).click();
  await expect.poll(() => liveIds(page)).toEqual(before);
  expect(await item(page, ragu)).toMatchObject({ kcal: 380, fat: 14 });
  await expect(toast(page)).toContainText('Вставка отменена');

  // A dish changed after the paste stays when it is undone, and the message says so.
  await page.locator('main').getByRole('button', { name: 'Вставить из ChatGPT' }).click();
  await text.fill(pasteText('Суп'));
  await sheet.getByRole('button', { name: 'Записать 2 блюда' }).click();
  await expect(toast(page)).toContainText('Записано блюд: 2');
  await page.evaluate((id) => window.__trainer.store.saveFoodItem({ kcal: 430 }, { id }), ragu);
  await toast(page).getByRole('button', { name: 'Отменить' }).click();
  await expect(toast(page)).toContainText('Отменено: 1 из 2. Изменённые после записи остались');
  expect(await item(page, ragu)).toMatchObject({ kcal: 430, fat: 18 });
  expect(await liveIds(page)).toEqual(before);

  // The instruction that makes ChatGPT print such a block.
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base.replace(/\/$/, '') });
  await page.locator('main').getByRole('button', { name: 'Вставить из ChatGPT' }).click();
  await sheet.getByRole('button', { name: 'Скопировать инструкцию' }).click();
  await expect(toast(page)).toContainText('Скопировано');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('в любом случае выведи блок для вставки в приложение:');
});

test('320 px: «Вставить из ChatGPT» with every outcome and a long name fits without sideways scrolling', async ({ browser }) => {
  const context = await browser.newContext({ ...devices['iPhone SE'], locale: 'ru-RU', timezoneId: 'Europe/Moscow' });
  const page = await context.newPage();
  try {
    await openCatalog(page);
    await seedPasted(page);
    const wide = () => page.evaluate(() => Math.max(document.scrollingElement.scrollWidth - window.innerWidth, ...[...document.querySelectorAll('.screen, .sheet__body')].map((el) => el.scrollWidth - el.clientWidth)));
    expect(await wide()).toBeLessThanOrEqual(0);
    await page.locator('main').getByRole('button', { name: 'Вставить из ChatGPT' }).click();
    const sheet = pasteSheet(page);
    await sheet.getByLabel('Текст из ChatGPT').fill(pasteText('Сверхдлинноеназваниебезпробеловдляпроверкипереносастроки'));
    await expect(sheet.locator('.nutr-tag')).toHaveText(['создан', 'обновлён', 'без изменений', 'отклонён']);
    await expect(sheet.getByRole('button', { name: 'Записать 2 блюда' })).toBeInViewport();
    expect(await wide()).toBeLessThanOrEqual(0);
    for (const row of await sheet.locator('.food-cat__pasted > .row > *').all()) {
      const box = await row.boundingBox();
      expect(box.x + box.width).toBeLessThanOrEqual(320);
    }
  } finally {
    await context.close();
  }
});

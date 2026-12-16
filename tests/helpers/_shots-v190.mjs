// v1.9.0 screenshots for the PR (the food diary: today, the picker, the configurator, the catalog and its
// CSV import), synthetic data only (tests/fixtures/synthetic/food-catalog.csv). Run from the repo root:
//   node tests/helpers/_shots-v190.mjs <out dir> [dark|light] [width]   (PW_CHROMIUM=<path> to use another Chromium)
import { chromium, devices } from '@playwright/test';
import fs from 'node:fs';
import { startStatic } from './servers.js';

const out = process.argv[2];
const scheme = process.argv[3] || 'dark';
const width = Number(process.argv[4]) || 390;
const tag = `${scheme}${width === 390 ? '' : `-${width}`}`;
const CSV = fs.readFileSync('tests/fixtures/synthetic/food-catalog.csv', 'utf8');
fs.mkdirSync(out, { recursive: true });
const web = await startStatic({ port: 0 });
const base = `http://127.0.0.1:${web.address().port}/`;
const browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {});
const c = await browser.newContext({ ...devices['iPhone 13'], deviceScaleFactor: 2, viewport: { width, height: width === 390 ? 844 : 568 }, colorScheme: scheme, locale: 'ru-RU', timezoneId: 'Europe/Moscow' });
await c.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
  document.documentElement.style.setProperty('--safe-top', '47px');
  document.documentElement.style.setProperty('--safe-bottom', '34px');
}));
const p = await c.newPage();
p.setDefaultTimeout(8000);
const shot = (name) => p.screenshot({ path: `${out}/${name}-${tag}.png` });
await p.clock.setFixedTime(new Date('2026-12-16T13:20:00+03:00'));
await p.goto(base);
await p.waitForFunction(() => window.__trainer?.store.state.loaded);
await p.evaluate(async (csv) => {
  const { store } = window.__trainer;
  const { parseCatalogCsv } = await import('/js/lib/food.js');
  await store.importFoodCatalog(parseCatalogCsv(csv).rows.map((r) => r.item));
  const ph = await store.savePhase({ mode: 'bulk', start: '2026-12-01', targetPct: 0.25 });
  await store.saveNutritionGoals({ phaseId: ph.id, from: '2026-12-01', kcalMin: 3200, kcalMax: 3500, proteinMin: 160, fatMin: 80, fatMax: 100, carbsMode: 'rest' });
  await store.addFood({ itemId: 'st_kiev' });
  await store.addFood({ itemId: 'st_pure' });
  await store.addFood({ itemId: 'sw_sub', presetId: 'my', opts: { eaten: { ranch: 50 } } });
  await store.addFood({ itemId: 'bg_cola' });
}, CSV);
await p.locator('.tabbar').getByRole('button', { name: 'Тело' }).click();
await p.getByRole('group', { name: 'Раздел' }).getByRole('button', { name: 'Питание' }).click();
await p.waitForTimeout(200);
await shot('01-today');
await p.getByRole('button', { name: 'Добавить еду' }).click();
await p.waitForTimeout(300);
await shot('02-picker');
await p.getByLabel('Поиск еды').fill('кие');
await p.waitForTimeout(200);
await shot('03-search');
await p.getByLabel('Поиск еды').fill('сэндвич');
await p.getByRole('button', { name: 'Количество и опции: Сэндвич Курица терияки', exact: true }).click();
await p.waitForTimeout(300);
await shot('04-config');
await p.keyboard.press('Escape');
await p.waitForTimeout(200);
await p.keyboard.press('Escape');
await p.waitForTimeout(200);
await p.evaluate(() => import('/js/ui/core.js').then(({ app }) => app.ui.go({ view: { type: 'food-catalog' } })));
await p.waitForTimeout(200);
await p.getByRole('button', { name: /^Столовая Тест/ }).click();
await p.waitForTimeout(200);
await shot('05-catalog');
await p.evaluate(() => import('/js/ui/catalog.js').then(({ openCatalogImport }) => openCatalogImport()));
const changed = CSV.replace('st_kiev,Котлета по-киевски,Столовая Тест,dish,portion,250,portion,512', 'st_kiev,Котлета по-киевски,Столовая Тест,dish,portion,250,portion,540');
await p.getByLabel('Текст CSV').fill(changed + 'st_new,Новое блюдо,Столовая Тест,dish,portion,200,portion,300,20,10,30,,,restaurant,high,,,\n');
await p.waitForTimeout(600);
await shot('06-import');
await browser.close();
web.close();

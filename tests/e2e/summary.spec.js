// v1.8.0: «Итог тренировки» (each exercise better / worse / level with the same week of the last
// cycle) opens again for a past workout from «История», only to look at: the button above «Готово»
// and the workout menu. Before, it was shown only once, on «Завершить тренировку».
// Synthetic data.
import { test, expect } from '@playwright/test';
import { startStatic } from '../helpers/servers.js';
import { ready, seedOwner, state } from './helpers.js';

let web;
let base;
test.beforeAll(async () => {
  web = await startStatic({ port: 0 });
  base = `http://127.0.0.1:${web.address().port}/`;
});
test.afterAll(() => web?.close());

const MIN = 60 * 1000;
const HAMMER = 'Наклонный жим: Hammer - наклон';
const ROW = 'Горизонтальная тяга блока';
const BENCH = 'Жим штанги лежа: Штанга - горизонт';
const ABS = 'Пресс в тренажере';

// The seeded 16.10 workout (cycle 1, week 2, day 1), then the same day of cycle 2 on 30.10: Hammer
// one rep more on each set, the row the same, the bench one rep less, the rest as before. It took
// 52 minutes; one more set of «Пресс» was added from «История» two days later.
async function seed(page) {
  await page.goto(base);
  await ready(page);
  await seedOwner(page);
  await page.evaluate(async ({ MIN, HAMMER, BENCH, ABS }) => {
    const { store } = window.__trainer;
    const prev = [...store.state.sessions.values()][0];
    const old = store.setsOf(prev.id);
    const start = new Date('2026-10-30T19:00:00+03:00').getTime();
    const id = 'ss-summary-2';
    const items = prev.items;
    const sets = [];
    let t = start;
    for (const it of items) {
      for (const x of old.filter((s) => s.slotId === it.slotId)) {
        t += 2 * MIN;
        const reps = x.exercise === HAMMER ? x.reps + 1 : x.exercise === BENCH ? x.reps - 1 : x.reps;
        sets.push({ ...x, id: `st-summary-${sets.length}`, sessionId: id, date: '2026-10-30', cycle: 2, reps, createdAt: t, updatedAt: t });
      }
    }
    const finishedAt = start + 52 * MIN;
    const abs = sets.filter((s) => s.exercise === ABS);
    const late = start + 2 * 24 * 60 * MIN;
    sets.push({ ...abs[abs.length - 1], id: 'st-summary-late', setNo: abs.length + 1, createdAt: late, updatedAt: late });
    await store.applyRemote({
      sessions: [{ ...prev, id, date: '2026-10-30', cycle: 2, status: 'done', startedAt: start, finishedAt, updatedAt: finishedAt }],
      sets,
    }, { queue: false });
  }, { MIN, HAMMER, BENCH, ABS });
}

const summary = (page) => page.getByRole('dialog', { name: 'Итог тренировки' });
const row = (page, name) => summary(page).locator('.row').filter({ hasText: name });

async function openFromHistory(page, n = 0) {
  await page.getByRole('button', { name: 'История' }).click();
  await page.locator('.row--day').nth(n).click();
  await expect(page.locator('.wk-head')).toBeVisible();
}

test('a past workout from «История»: «Итог тренировки» opens again, only to look at', async ({ page }) => {
  await seed(page);
  const before = await state(page);
  await openFromHistory(page);

  await page.getByRole('button', { name: 'Итог тренировки' }).click();
  await expect(summary(page)).toContainText('Сравнение — с той же неделей прошлого цикла.');
  // The time of the workout itself, not stretched by the set added two days later.
  await expect(summary(page)).toContainText(', 52 мин.');
  await expect(row(page, HAMMER)).toContainText('лучше');
  await expect(row(page, HAMMER).locator('.delta--up')).toHaveCount(1);
  await expect(row(page, ROW)).toContainText('на уровне');
  await expect(row(page, BENCH)).toContainText('хуже');
  await expect(row(page, BENCH).locator('.delta--down')).toHaveCount(1);
  // Nothing to finish or continue here.
  await expect(summary(page).getByRole('button', { name: 'Завершить' })).toHaveCount(0);
  await expect(summary(page).getByRole('button', { name: 'Продолжить' })).toHaveCount(0);
  await expect(summary(page)).not.toContainText('Можно завершить');
  await summary(page).getByRole('button', { name: 'Закрыть', exact: true }).last().click();
  await expect(summary(page)).toHaveCount(0);
  await expect(page.locator('.wk-head')).toBeVisible(); // still the same workout

  // The workout menu has it too, instead of «Завершить тренировку».
  await page.getByRole('button', { name: 'Меню тренировки' }).click();
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Завершить тренировку' })).toHaveCount(0);
  await page.getByRole('dialog').getByRole('button', { name: 'Итог тренировки' }).click();
  await expect(row(page, HAMMER)).toContainText('лучше');

  // Looking changes nothing: the same workouts and sets, nothing new to send to the sheet.
  const after = await state(page);
  expect(after.sessions).toBe(before.sessions);
  expect(after.allSets).toBe(before.allSets);
  expect(after.outbox).toBe(before.outbox);
  expect(after.active).toBeNull();
});

test('the first workout of its week has nothing to compare with and no real time: «нет сравнения», no minutes', async ({ page }) => {
  await seed(page);
  await openFromHistory(page, 1); // 16.10: no earlier cycle, the start time unknown
  await page.getByRole('button', { name: 'Итог тренировки' }).click();
  await expect(summary(page)).toContainText('23 подхода. Сравнение');
  await expect(summary(page)).not.toContainText('мин');
  await expect(summary(page).locator('.row').first()).toContainText('нет сравнения');
});

test('sets spread over more than 6 hours show no minutes; a workout with no sets has no «Итог тренировки»', async ({ page }) => {
  await seed(page);
  await page.evaluate(async ({ MIN }) => {
    const { store } = window.__trainer;
    const s = store.state.sessions.get('ss-summary-2');
    await store.updateSession(s.id, { finishedAt: s.startedAt + 14 * 60 * MIN });
  }, { MIN });
  await openFromHistory(page);
  await page.getByRole('button', { name: 'Итог тренировки' }).click();
  await expect(summary(page)).toContainText('подхода. Сравнение');
  await expect(summary(page)).not.toContainText('мин');
  await summary(page).getByRole('button', { name: 'Закрыть', exact: true }).last().click();

  // An empty workout: «Готово» only, nothing in the menu either.
  await page.evaluate(async () => {
    const { store } = window.__trainer;
    const s = await store.startSession({ cycle: 2, week: 3, day: 2 });
    await store.finishSession(s.id);
  });
  await page.getByRole('button', { name: 'Готово' }).click();
  await page.locator('.row--day').first().click();
  await expect(page.getByRole('button', { name: 'Готово' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Итог тренировки' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Меню тренировки' }).click();
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Итог тренировки' })).toHaveCount(0);
});

test('a running workout keeps «Итог тренировки» only behind «Завершить тренировку»', async ({ page }) => {
  await seed(page);
  await page.evaluate(() => window.__trainer.store.startSession({ cycle: 2, week: 3, day: 1 }));
  await expect(page.getByRole('button', { name: 'Завершить тренировку' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Итог тренировки' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Завершить тренировку' }).click();
  await expect(summary(page).getByRole('button', { name: 'Продолжить' })).toBeVisible();
  await expect(summary(page).getByRole('button', { name: 'Завершить', exact: true })).toBeVisible();
});

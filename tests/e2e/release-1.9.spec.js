// Release v1.9.0 on the phone: the owner's iPhone runs v1.8.0 (2aff303). The update keeps every
// IndexedDB record (database 6 → 7 only adds the food stores), does not repeat the one-time import,
// starts offline, and the food diary works after it. Going back to v1.8.0 (if main were reverted)
// opens the newer database as it is and keeps its records; going forward again, the diary is still
// there. Synthetic data only.
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPages, APP, RELEASES } from '../helpers/pages-server.js';

const V180 = path.join(RELEASES, '2aff303');
const CSV = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/synthetic/food-catalog.csv'), 'utf8');

async function until(page, build) {
  for (let i = 0; i < 6 && (await page.evaluate(() => window.__trainer?.build)) !== build; i++) {
    await page.waitForTimeout(1500);
    await page.reload();
    await page.waitForFunction(() => window.__trainer?.store.state.loaded || document.querySelector('.diag'));
  }
  expect(await page.evaluate(() => window.__trainer.build)).toBe(build);
  await expect(page.locator('.diag')).toHaveCount(0);
}
const counts = (page) => page.evaluate(() => {
  const st = window.__trainer.store.state;
  const live = (m) => [...m.values()].filter((r) => !r.deleted).length;
  return {
    sessions: live(st.sessions), sets: live(st.sets), metrics: live(st.metrics), records: live(st.records),
    exercises: live(st.exercises), body: live(st.body), sleep: live(st.sleep), phases: live(st.phases),
    nutrition: live(st.nutrition), nutritionGoals: live(st.nutritionGoals),
    imports: Object.keys(st.kv.imports || {}), outbox: st.outbox.size,
  };
});
// What IndexedDB itself holds in a store (the screen updates before a write commits).
const storedCount = (page, store) => page.evaluate((name) => new Promise((resolve, reject) => {
  const open = indexedDB.open('trainer');
  open.onerror = () => reject(open.error);
  open.onsuccess = () => {
    const db = open.result;
    if (!db.objectStoreNames.contains(name)) {
      db.close();
      resolve(null);
      return;
    }
    const req = db.transaction(name).objectStore(name).count();
    req.onsuccess = () => {
      db.close();
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
  };
}), store);

test('update from v1.8.0 (2aff303): every record stays, database 7, the food diary works, offline start; rollback and forward again', async ({ page, context }) => {
  const pages = await startPages();
  try {
    pages.publish(V180, '2aff303');
    await page.goto(pages.url);
    await page.waitForFunction(() => window.__trainer?.store.state.loaded);
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    await page.evaluate(async () => {
      const { store } = window.__trainer;
      const s = await store.startSession({ cycle: 1, week: 2, day: 2 });
      await store.logSet(s.id, s.items[0].slotId, { weight: 40, reps: 9, rir: 2 });
      await store.logSet(s.id, s.items[0].slotId, { weight: 40, reps: 8, rir: 1 });
      await store.finishSession(s.id);
      await store.saveRecord({ seriesKey: 'bench', exercise: 'Жим', category: 'base', date: '2026-10-10', weight: 100, reps: 3 });
      await store.saveSetup(s.items[0].seriesKey, s.items[0].name, 'сиденье 4');
      await store.addBody({ kind: 'weight', value: 80.4, measuredAt: '2026-12-01T07:10' });
      const ph = await store.savePhase({ mode: 'bulk', start: '2026-11-01', targetPct: 0.25 });
      await store.saveNutritionGoals({ phaseId: ph.id, from: '2026-11-01', kcalMin: 3200, kcalMax: 3400, proteinMin: 160, carbsMode: 'rest' });
      await store.saveNutrition({ date: '2026-12-01', kcal: 3300, protein: 160, fat: 90, carbs: 420, status: 'final' });
    });
    const before = await counts(page);
    expect(before.imports).toEqual([]); // v1.3.0+ carries no snapshot of the sheet to import
    expect(before.nutrition).toBe(1);
    expect(await page.evaluate(() => indexedDB.databases())).toEqual([{ name: 'trainer', version: 6 }]);
    expect(await storedCount(page, 'foodItems')).toBe(null);

    // Chromium does not look for a new sw.js on a reload in the first seconds after a registration;
    // on the phone v1.8.0 has run for days. Without this pause the test depends on how fast the
    // writes above were.
    await page.waitForTimeout(4000);
    pages.publish(APP, 'v190');
    await page.reload();
    await until(page, 'v190');
    expect(await page.evaluate(() => indexedDB.databases())).toEqual([{ name: 'trainer', version: 7 }]);
    expect(await counts(page)).toEqual(before);
    expect(await storedCount(page, 'foodItems')).toBe(0);
    expect(await storedCount(page, 'foodLog')).toBe(0);
    expect(await page.evaluate(() => caches.keys())).toEqual(['trainer-v190']);
    expect(await page.evaluate(() => [...window.__trainer.store.state.exercises.values()].map((x) => x.setup))).toEqual(['сиденье 4']);
    expect(await page.evaluate(() => window.__trainer.store.state.nutrition.get('n:2026-12-01')?.kcal)).toBe(3300);

    // The diary after the update: a catalog, two entries on 2026-12-02 (a past day → final), a reload offline.
    await page.evaluate(async (csv) => {
      const { store } = window.__trainer;
      const { parseCatalogCsv } = await import('./js/lib/food.js');
      await store.importFoodCatalog(parseCatalogCsv(csv).rows.map((r) => r.item));
      await store.addFood({ itemId: 'st_kiev', date: '2026-12-02' });
      await store.addFood({ itemId: 'sw_sub', presetId: 'my', date: '2026-12-02' });
    }, CSV);
    await expect.poll(() => storedCount(page, 'foodLog')).toBe(2);
    await expect.poll(() => storedCount(page, 'foodItems')).toBe(13);
    await context.setOffline(true);
    await page.reload();
    await page.waitForFunction(() => window.__trainer?.store.state.loaded);
    const day = await page.evaluate(() => window.__trainer.store.state.nutrition.get('n:2026-12-02'));
    expect([day.kcal, day.protein, day.source, day.status]).toEqual([512 + 1020, 25.1 + 45.6, 'diary', 'final']);
    expect(await page.evaluate(() => window.__trainer.store.foodEntries('2026-12-02').map((e) => e.name))).toEqual(['Котлета по-киевски', 'Сэндвич Курица терияки · Мой саб']);
    await context.setOffline(false);

    // Back to v1.8.0: it opens database 7 as it is; its records and the diary day intact.
    pages.publish(V180, '2aff303');
    await until(page, '2aff303');
    expect(await page.evaluate(() => indexedDB.databases())).toEqual([{ name: 'trainer', version: 7 }]);
    const back = await counts(page);
    expect({ ...back, nutrition: 0, outbox: 0 }).toEqual({ ...before, nutrition: 0, outbox: 0 });
    expect(back.nutrition).toBe(2);
    expect(await page.evaluate(() => window.__trainer.store.state.nutrition.get('n:2026-12-02')?.kcal)).toBe(1532);
    expect(await storedCount(page, 'foodLog')).toBe(2);

    // Forward again: the catalog and the diary are still there.
    pages.publish(APP, 'v190b');
    await until(page, 'v190b');
    expect(await page.evaluate(() => window.__trainer.store.foodEntries('2026-12-02').length)).toBe(2);
    expect(await page.evaluate(() => window.__trainer.store.state.foodItems.size)).toBe(13);
    expect({ ...(await counts(page)), nutrition: 0, outbox: 0 }).toEqual({ ...before, nutrition: 0, outbox: 0 });
  } finally {
    await pages.close();
  }
});

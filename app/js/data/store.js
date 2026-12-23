// Local-first store. Every change is written to the device first (IndexedDB) together
// with an outbox entry in the same transaction; the sync engine later pushes the outbox
// to Google Sheets. Records are never hard-deleted — deletions are a `deleted` flag so
// they propagate through sync. Conflicts resolve by `updatedAt` (last writer wins).

import { uid, isoDate, slugify } from '../lib/util.js';
import { normalizeProgram, starterProgram, makeOption, CATEGORY } from '../lib/program.js';
import { itemsForDay } from '../lib/planner.js';
import { KINDS, bodyId, parseTime } from '../lib/bodydata.js';
import { MODES, addDays } from '../lib/phase.js';
import { FIELDS as NUTRITION_FIELDS, DAY_START_HOUR, nutritionId, applyExternal, accountingDate, parseDate as parseNutritionDate } from '../lib/nutrition.js';
import {
  normalizeItem, validateOptions, itemDiff, withKeptPresets, manualId, oneTapQty, makeEntry, editEntry, optionsChanged, checkChoice, presetOf,
  recalcEntry, daySum, diarySig, diaryRecord, takeDiary, daysToClose, resolveParts, makeSet, planFoodPaste,
} from '../lib/food.js';

export const ENTITIES = ['sessions', 'sets', 'metrics', 'records', 'exercises', 'body', 'sleep', 'phases', 'nutrition', 'nutritionGoals', 'foodItems', 'foodLog'];
const MAX_NUTRITION_IMPORTS = 30;
const MAX_FOOD_IMPORTS = 10;
// «Оставить запись»: dates whose own nutrition record the owner kept over the diary (kv diaryKeep).
const MAX_DIARY_KEEP = 60;
const MAX_FOOD_QTY = 10000;
const MAX_BODY_IMPORTS = 30;
const DOUBLE_TAP_MS = 1500;
const MAX_CORRECTIONS = 50;
export const SETUP_MAX = 300;

// `base`, or `base_2`, `base_3`… when taken.
function uniqueId(base, taken) {
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}_${n}`)) n++;
  return `${base}_${n}`;
}

export function createStore(adapter, { now = () => Date.now() } = {}) {
  const state = {
    loaded: false,
    program: null,
    sessions: new Map(),
    sets: new Map(),
    metrics: new Map(),
    records: new Map(), // manual personal records; automatic ones are derived from sets
    exercises: new Map(), // per-variant settings, id `x:<seriesKey>`
    body: new Map(), // one real measurement per record (bodydata.js)
    sleep: new Map(), // main sleep per wake date, id `s:<wakeDate>`
    phases: new Map(), // bulk / cut / maintenance periods (lib/phase.js)
    nutrition: new Map(), // calories and macros per accounting day, id `n:<date>` (lib/nutrition.js)
    nutritionGoals: new Map(), // goals per phase from a date, id `g:<phaseId>:<from>`
    foodItems: new Map(), // the food catalog (lib/food.js)
    foodLog: new Map(), // the food diary: one eaten thing per record, values as a snapshot
    outbox: new Map(),
    kv: {},
    version: 0,
    storageError: null,
  };
  const listeners = new Set();
  let onLocalChange = null;
  // sessionId -> Map(setId -> set); keeps per-workout lookups independent of total history size.
  const bySession = new Map();
  // date -> Map(id -> food diary entry), the same for the days of the diary.
  const foodByDate = new Map();
  function putRecord(entity, r) {
    const prev = state[entity].get(r.id);
    state[entity].set(r.id, r);
    if (entity === 'sets') {
      if (prev && prev.sessionId !== r.sessionId) bySession.get(prev.sessionId)?.delete(r.id);
      if (!bySession.has(r.sessionId)) bySession.set(r.sessionId, new Map());
      bySession.get(r.sessionId).set(r.id, r);
    }
    if (entity === 'foodLog') {
      if (prev && prev.date !== r.date) foodByDate.get(prev.date)?.delete(r.id);
      if (!foodByDate.has(r.date)) foodByDate.set(r.date, new Map());
      foodByDate.get(r.date).set(r.id, r);
    }
  }

  function dropRecord(entity, id) {
    const prev = state[entity].get(id);
    state[entity].delete(id);
    if (entity === 'sets' && prev) bySession.get(prev.sessionId)?.delete(id);
    if (entity === 'foodLog' && prev) foodByDate.get(prev.date)?.delete(id);
  }

  function emit() {
    state.version++;
    for (const fn of listeners) fn(state);
  }

  function stamp(prev) {
    return Math.max(now(), (prev?.updatedAt || 0) + 1);
  }

  // A failed write leaves no trace in memory: queued outbox entries are taken back here and
  // the callers restore their records, so nothing reaches the sheet that the phone hasn't kept.
  async function persist(ops, outboxEntries = []) {
    const before = [];
    for (const e of outboxEntries) {
      const entry = { key: `${e.entity}:${e.id}`, entity: e.entity, id: e.id, updatedAt: e.updatedAt };
      before.push([entry.key, state.outbox.get(entry.key)]);
      state.outbox.set(entry.key, entry);
      ops.push({ store: 'outbox', value: entry });
    }
    try {
      await adapter.write(ops);
      if (state.storageError) {
        state.storageError = null;
        emit();
      }
    } catch (err) {
      for (const [key, prev] of before.reverse()) {
        if (prev) state.outbox.set(key, prev);
        else state.outbox.delete(key);
      }
      state.storageError = `Не удалось сохранить на устройстве: ${err?.message || err}`;
      emit();
      throw err;
    }
  }

  // Memory first (instant UI), then disk + outbox in one transaction. Several entities (and kv)
  // can go in one call: all of it is saved, or none of it.
  async function saveAll(groups, kvPatch = null) {
    const ops = [];
    const outbox = [];
    const undo = [];
    for (const [entity, records] of groups) {
      for (const r of records) {
        undo.push([entity, r.id, state[entity].get(r.id)]);
        putRecord(entity, r);
        ops.push({ store: entity, value: r });
        outbox.push({ entity, id: r.id, updatedAt: r.updatedAt });
      }
    }
    const kvBefore = kvPatch ? Object.fromEntries(Object.keys(kvPatch).map((k) => [k, state.kv[k]])) : null;
    if (kvPatch) {
      Object.assign(state.kv, kvPatch);
      for (const [k, v] of Object.entries(kvPatch)) ops.push({ store: 'kv', value: { k, v } });
    }
    if (!ops.length) return;
    emit();
    try {
      await persist(ops, outbox);
    } catch (err) {
      for (const [entity, id, prev] of undo.reverse()) {
        if (prev) putRecord(entity, prev);
        else dropRecord(entity, id);
      }
      if (kvBefore) Object.assign(state.kv, kvBefore);
      emit();
      throw err;
    }
    if (outbox.length) onLocalChange?.();
  }

  function save(entity, records) {
    return saveAll([[entity, records]]);
  }

  function setKV(patch) {
    return saveAll([], patch);
  }

  async function load() {
    const [outbox, kv, ...lists] = await Promise.all(['outbox', 'kv', ...ENTITIES].map((s) => adapter.getAll(s)));
    ENTITIES.forEach((entity, i) => {
      for (const r of lists[i]) putRecord(entity, r);
    });
    for (const r of outbox) state.outbox.set(r.key, r);
    for (const r of kv) state.kv[r.k] = r.v;
    // The starter program has updatedAt 0 and is never pushed: a fresh device must not
    // overwrite the real program stored in the sheet.
    state.program = normalizeProgram(state.kv.program) || starterProgram(0);
    state.loaded = true;
    emit();
  }

  // --- queries ---------------------------------------------------------------------

  function liveSessions() {
    return [...state.sessions.values()].filter((s) => !s.deleted);
  }

  function setsOf(sessionId, slotId = null) {
    const out = [];
    for (const s of bySession.get(sessionId)?.values() || []) {
      if (s.deleted) continue;
      if (slotId && s.slotId !== slotId) continue;
      out.push(s);
    }
    return out.sort((a, b) => a.setNo - b.setNo || a.createdAt - b.createdAt);
  }

  // --- sessions ----------------------------------------------------------------------

  async function startSession({ cycle, week, day, date = null, status = 'active' }) {
    const t = now();
    const s = {
      id: uid('ss'),
      date: date || isoDate(new Date(t)),
      cycle,
      week,
      day,
      status,
      startedAt: t,
      finishedAt: status === 'done' ? t : null,
      note: '',
      items: itemsForDay(state.program, day),
      updatedAt: t,
      deleted: false,
    };
    await save('sessions', [s]);
    return s;
  }

  async function updateSession(id, patch) {
    const s = state.sessions.get(id);
    if (!s) return null;
    const next = { ...s, ...patch, updatedAt: stamp(s) };
    const denorm = ['date', 'cycle', 'week', 'day'].some((k) => k in patch && patch[k] !== s[k]);
    await save('sessions', [next]);
    if (denorm) {
      const sets = setsOf(id).map((x) => ({ ...x, date: next.date, cycle: next.cycle, week: next.week, day: next.day, updatedAt: stamp(x) }));
      await save('sets', sets);
    }
    return next;
  }

  async function finishSession(id) {
    const s = state.sessions.get(id);
    if (!s) return null;
    const sets = setsOf(id);
    const lastAt = sets.length ? Math.max(...sets.map((x) => x.createdAt)) : now();
    return updateSession(id, { status: 'done', finishedAt: s.finishedAt || lastAt });
  }

  async function deleteSession(id) {
    const s = state.sessions.get(id);
    if (!s) return;
    const sets = setsOf(id).map((x) => ({ ...x, deleted: true, updatedAt: stamp(x) }));
    await save('sets', sets);
    await save('sessions', [{ ...s, deleted: true, updatedAt: stamp(s) }]);
  }

  async function updateItem(sessionId, slotId, patch) {
    const s = state.sessions.get(sessionId);
    if (!s) return;
    const items = s.items.map((it) => (it.slotId === slotId ? { ...it, ...patch, flags: { ...it.flags, ...(patch.flags || {}) } } : it));
    await save('sessions', [{ ...s, items, updatedAt: stamp(s) }]);
  }

  // Swap to an alternative (or a one-off exercise). Already logged sets keep their own
  // series key — they were done on the other machine and stay comparable to it.
  async function swapVariant(sessionId, slotId, option) {
    const s = state.sessions.get(sessionId);
    const it = s?.items.find((i) => i.slotId === slotId);
    if (!it) return;
    const opt = option.key ? option : makeOption(option.name);
    const options = it.options.some((o) => o.key === opt.key) ? it.options : [...it.options, { key: opt.key, name: opt.name }];
    await updateItem(sessionId, slotId, { seriesKey: opt.key, name: opt.name, options });
  }

  // A correction, not a swap: the exercise was recorded under the wrong variant. The item and
  // its sets recorded under the current variant (or exactly `setIds` of this slot) move to
  // `option`; weights, reps, RIR, dates and ids stay, so the sheet updates the same rows and every
  // device takes the change by `updatedAt`. Sets of this slot recorded under another variant (a
  // swap mid-exercise) stay where they are. The previous values are kept in kv `corrections`.
  async function reassignVariant(sessionId, slotId, option, { reason = '', setIds = null } = {}) {
    const s = state.sessions.get(sessionId);
    const it = s?.items.find((i) => i.slotId === slotId);
    if (!it) return null;
    const opt = option.key ? { key: option.key, name: option.name } : makeOption(option.name);
    const sets = setsOf(sessionId, slotId).filter((x) => (setIds ? setIds.includes(x.id) && x.seriesKey !== opt.key : x.seriesKey === it.seriesKey));
    const itemMoves = opt.key !== it.seriesKey || opt.name !== it.name;
    if (!itemMoves && !sets.length) return { moved: 0 };
    const options = it.options.some((o) => o.key === opt.key) ? it.options : [...it.options, opt];
    const items = itemMoves ? s.items.map((x) => (x.slotId === slotId ? { ...x, seriesKey: opt.key, name: opt.name, options } : x)) : s.items;
    const backup = {
      id: uid('cr'),
      at: now(),
      reason,
      sessionId,
      slotId,
      date: s.date,
      from: { key: it.seriesKey, name: it.name },
      to: opt,
      sets: sets.map((x) => ({ id: x.id, seriesKey: x.seriesKey, exercise: x.exercise, weight: x.weight, reps: x.reps, rir: x.rir, updatedAt: x.updatedAt })),
    };
    await saveAll(
      [
        ['sessions', itemMoves ? [{ ...s, items, updatedAt: stamp(s) }] : []],
        ['sets', sets.map((x) => ({ ...x, seriesKey: opt.key, exercise: opt.name, updatedAt: stamp(x) }))],
      ],
      { corrections: [...(state.kv.corrections || []), backup].slice(-MAX_CORRECTIONS) },
    );
    return { moved: sets.length, backup };
  }

  // `key`: an exercise found by search keeps its series; `step` its weight step.
  async function addItem(sessionId, { name, key = null, category = 'iso', step = 2.5 }) {
    const s = state.sessions.get(sessionId);
    if (!s) return null;
    const opt = makeOption(name, key);
    const item = {
      slotId: uid('sl'),
      category: CATEGORY[category] ? category : 'iso',
      step: Number(step) > 0 ? Number(step) : 2.5,
      options: [opt],
      overrides: {},
      seriesKey: opt.key,
      name: opt.name,
      note: '',
      flags: { pain: false, technique: false, baseline: false },
      adhoc: true,
    };
    await save('sessions', [{ ...s, items: [...s.items, item], updatedAt: stamp(s) }]);
    return item;
  }

  // --- sets ------------------------------------------------------------------------------

  async function logSet(sessionId, slotId, v) {
    const s = state.sessions.get(sessionId);
    const it = s?.items.find((i) => i.slotId === slotId);
    if (!it) throw new Error('Упражнение не найдено в тренировке');
    const existing = setsOf(sessionId, slotId);
    const last = existing[existing.length - 1];
    const t = now();
    // Store-level double-tap guard: the same weight × reps within 1.5 s is the same tap
    // (RIR is ignored: the composer resets it after each set, so a second tap would differ only there).
    const justNow = (x) => t - x.createdAt >= 0 && t - x.createdAt < DOUBLE_TAP_MS; // not a set from a clock ahead
    if (last && justNow(last) && last.weight === v.weight && last.reps === v.reps && !!last.drop === !!v.drop) {
      return { set: last, duplicate: true };
    }
    // The last set of an exercise opens the next one under the same finger: a second tap there
    // is the same double tap, not a first set of the next exercise.
    const latest = setsOf(sessionId).reduce((a, x) => (!a || x.createdAt > a.createdAt ? x : a), null);
    if (latest && latest.slotId !== slotId && justNow(latest)) {
      return { set: latest, duplicate: true };
    }
    const rec = {
      id: uid('st'),
      sessionId,
      slotId,
      seriesKey: it.seriesKey,
      exercise: it.name,
      date: s.date,
      cycle: s.cycle,
      week: s.week,
      day: s.day,
      setNo: existing.length + 1,
      weight: v.weight,
      reps: v.reps,
      rir: v.rir ?? null,
      drop: !!v.drop,
      pain: !!v.pain,
      technique: !!v.technique,
      note: v.note || '',
      createdAt: t,
      updatedAt: t,
      deleted: false,
    };
    // A set logged on an exercise marked «Пропустить» (a superset done out of order, a stray tap):
    // it is no longer skipped. Same write, so the mark and the set never disagree. `unskipped` lets
    // «Отменить» put the mark back (deleteSet `reskip`).
    if (it.skipped) {
      const items = s.items.map((x) => (x.slotId === slotId ? { ...x, skipped: false } : x));
      await saveAll([['sets', [rec]], ['sessions', [{ ...s, items, updatedAt: stamp(s) }]]]);
      return { set: rec, duplicate: false, unskipped: true };
    }
    await save('sets', [rec]);
    return { set: rec, duplicate: false };
  }

  async function updateSet(id, patch) {
    const x = state.sets.get(id);
    if (!x) return null;
    const next = { ...x, ...patch, updatedAt: stamp(x) };
    await save('sets', [next]);
    return next;
  }

  async function renumber(sessionId, slotId) {
    const changed = [];
    setsOf(sessionId, slotId).forEach((x, i) => {
      if (x.setNo !== i + 1) changed.push({ ...x, setNo: i + 1, updatedAt: stamp(x) });
    });
    await save('sets', changed);
  }

  // `reskip`: the undo of a set that took its exercise out of «Пропустить» (logSet `unskipped`) puts
  // the mark back in the same write, unless another set is still on that exercise.
  async function deleteSet(id, { reskip = false } = {}) {
    const x = state.sets.get(id);
    if (!x) return;
    const del = { ...x, deleted: true, updatedAt: stamp(x) };
    const s = reskip ? state.sessions.get(x.sessionId) : null;
    if (s && !setsOf(x.sessionId, x.slotId).some((y) => y.id !== id)) {
      const items = s.items.map((i) => (i.slotId === x.slotId ? { ...i, skipped: true } : i));
      await saveAll([['sets', [del]], ['sessions', [{ ...s, items, updatedAt: stamp(s) }]]]);
    } else await save('sets', [del]);
    await renumber(x.sessionId, x.slotId);
  }

  async function restoreSet(id) {
    const x = state.sets.get(id);
    if (!x) return;
    await save('sets', [{ ...x, deleted: false, updatedAt: stamp(x) }]);
    await renumber(x.sessionId, x.slotId);
  }

  // --- body metrics (one record per date, deterministic id → no duplicates across devices)

  async function saveMetric(date, patch) {
    const id = `m${date}`;
    const prev = state.metrics.get(id);
    const rec = {
      id,
      date,
      bodyweight: null,
      sleep: null,
      recovery: null, // no longer asked for (v1.4); an old score stays in its record and the sheet
      note: '',
      ...(prev && !prev.deleted ? prev : {}), // a deleted entry is not resurrected field by field
      ...patch,
      deleted: false,
      updatedAt: stamp(prev),
    };
    await save('metrics', [rec]);
    return rec;
  }

  async function deleteMetric(id) {
    const prev = state.metrics.get(id);
    if (!prev) return;
    await save('metrics', [{ ...prev, deleted: true, updatedAt: stamp(prev) }]);
  }

  // --- manual personal records ---------------------------------------------------------------
  // Stable id per entry; edits keep the id, deletion is a flag (it syncs and can be undone).

  async function saveRecord(fields) {
    const prev = fields.id ? state.records.get(fields.id) : null;
    const t = now();
    const rec = {
      id: prev?.id || uid('pr'),
      seriesKey: fields.seriesKey,
      exercise: fields.exercise,
      category: fields.category || null,
      date: fields.date,
      weight: fields.weight,
      reps: fields.reps,
      rir: fields.rir ?? null,
      bodyweight: fields.bodyweight ?? null,
      note: fields.note || '',
      createdAt: prev?.createdAt || t,
      updatedAt: stamp(prev),
      deleted: false,
    };
    await save('records', [rec]);
    return rec;
  }

  async function deleteRecord(id) {
    const prev = state.records.get(id);
    if (!prev || prev.deleted) return;
    await save('records', [{ ...prev, deleted: true, updatedAt: stamp(prev) }]);
  }

  async function restoreRecord(id) {
    const prev = state.records.get(id);
    if (!prev || !prev.deleted) return;
    await save('records', [{ ...prev, deleted: false, updatedAt: stamp(prev) }]);
  }

  // --- per-variant settings (seat, handles, stops…) ---------------------------------------------
  // One record per series key, deterministic id → two devices edit the same row, never two rows.

  function setupOf(seriesKey) {
    const r = state.exercises.get(`x:${seriesKey}`);
    return r && !r.deleted ? r.setup || '' : '';
  }

  // `bwShare`: the lifted part of the body weight for this variant (0–1.5), null = by category
  // (lib/bodyweight.js loadShare); left out = as it was.
  async function saveSetup(seriesKey, exercise, text, opts = {}) {
    const id = `x:${seriesKey}`;
    const prev = state.exercises.get(id);
    const live = prev && !prev.deleted ? prev : null;
    const setup = text == null ? live?.setup || '' : String(text).trim().slice(0, SETUP_MAX);
    const share = 'bwShare' in opts ? opts.bwShare : live?.bwShare ?? null;
    const bwShare = share == null || share === '' ? null : Math.round(Math.min(1.5, Math.max(0, Number(share))) * 100) / 100;
    if (live && (live.setup || '') === setup && (live.bwShare ?? null) === bwShare) return prev;
    if (!live && !setup && bwShare == null) return prev || null;
    const rec = { id, seriesKey, exercise, setup, bwShare, updatedAt: stamp(prev), deleted: false };
    await save('exercises', [rec]);
    return rec;
  }

  function setupRecord(seriesKey) {
    const r = state.exercises.get(`x:${seriesKey}`);
    return r && !r.deleted ? r : null;
  }

  // --- body measurements and sleep -----------------------------------------------------------
  // Stable ids (bodydata.js). An edit keeps the id and the measured value (`origValue`), so a
  // re-import recognises the row and leaves the correction alone; deletion is a flag.

  async function addBody({ kind, value, measuredAt, note = '', source = 'вручную' }) {
    const t = parseTime(measuredAt);
    if (!KINDS[kind] || !t) throw new Error('Не указаны замер или время');
    if (!(value >= KINDS[kind].min && value <= KINDS[kind].max)) throw new Error(`${KINDS[kind].label}: значение вне диапазона ${KINDS[kind].min}–${KINDS[kind].max}`);
    const family = 'manual';
    let n = 1;
    let id = bodyId({ kind, family, utc: t.utc, precision: t.precision, value });
    while (state.body.get(id) && !state.body.get(id).deleted) id = bodyId({ kind, family, utc: t.utc, precision: t.precision, value }, ++n);
    const prev = state.body.get(id);
    const rec = {
      id,
      kind,
      value,
      origValue: value,
      unit: KINDS[kind].unit,
      measuredAt: t.local,
      date: t.date,
      source,
      family,
      via: 'manual',
      srcId: '',
      batch: '',
      excluded: null,
      edited: false,
      note: String(note || '').slice(0, 300),
      updatedAt: stamp(prev),
      deleted: false,
    };
    await save('body', [rec]);
    return rec;
  }

  async function editBody(id, patch) {
    const prev = state.body.get(id);
    if (!prev) return null;
    const next = { ...prev, ...patch, updatedAt: stamp(prev) };
    if ('value' in patch) {
      const k = KINDS[prev.kind];
      if (!(patch.value >= k.min && patch.value <= k.max)) throw new Error(`${k.label}: значение вне диапазона ${k.min}–${k.max}`);
      next.edited = next.edited || patch.value !== prev.value;
    }
    await save('body', [next]);
    return next;
  }

  const setDeleted = (entity) => async (id, deleted = true) => {
    const prev = state[entity].get(id);
    if (!prev || !!prev.deleted === deleted) return;
    await save(entity, [{ ...prev, deleted, ...(deleted ? {} : { via: prev.via === 'undone' ? 'csv' : prev.via }), updatedAt: stamp(prev) }]);
  };

  async function editSleep(id, patch) {
    const prev = state.sleep.get(id);
    if (!prev) return null;
    const next = { ...prev, ...patch, edited: true, updatedAt: stamp(prev) };
    await save('sleep', [next]);
    return next;
  }

  // --- bulk / cut / maintenance phases -------------------------------------------------------
  // One phase runs at a time: a new one ends the running one the day before it starts.
  async function savePhase({ id = null, mode, start, end = null, targetPct, note = '' }) {
    if (!MODES[mode]) throw new Error('Не выбран режим');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start || '')) throw new Error('Не указано начало');
    if (end && end < start) throw new Error('Конец раньше начала');
    if (!(Math.abs(targetPct) <= 2)) throw new Error('Темп — от −2 до +2 % массы в неделю');
    const prev = id ? state.phases.get(id) : null;
    const rec = { id: prev?.id || uid('ph'), mode, start, end: end || null, targetPct, note: String(note || '').slice(0, 300), updatedAt: stamp(prev), deleted: false };
    const out = [rec];
    if (!prev) {
      for (const p of state.phases.values()) {
        if (p.deleted || p.start >= start || (p.end && p.end < start)) continue;
        out.push({ ...p, end: addDays(start, -1), updatedAt: stamp(p) });
      }
    }
    await save('phases', out);
    return rec;
  }

  // Writes the records of an import plan (bodydata.planImport) in one transaction, with an entry
  // in kv `bodyImports` so the whole import can be undone.
  async function importBody(plan, { batch, file = '', extra = [] } = {}) {
    const recs = [...plan.add, ...extra];
    const body = [];
    const sleep = [];
    for (const r of recs) {
      const entity = r.wakeDate ? 'sleep' : 'body';
      const rec = { ...r, batch, via: 'csv', updatedAt: stamp(state[entity].get(r.id)) };
      (entity === 'sleep' ? sleep : body).push(rec);
    }
    const entry = { batch, at: now(), format: plan.format, file: String(file).slice(0, 80), body: body.length, sleep: sleep.length, undone: false };
    await saveAll(
      [
        ['body', body],
        ['sleep', sleep],
      ],
      { bodyImports: [...(state.kv.bodyImports || []), entry].slice(-MAX_BODY_IMPORTS) },
    );
    return entry;
  }

  // Undo of a whole import: its rows are deleted (on every device), except those edited since.
  // They are marked via `undone`, so importing the same file again brings them back.
  async function undoImport(batch) {
    const groups = ['body', 'sleep'].map((entity) => [
      entity,
      [...state[entity].values()].filter((r) => r.batch === batch && !r.deleted && !r.edited).map((r) => ({ ...r, deleted: true, via: 'undone', updatedAt: stamp(r) })),
    ]);
    const imports = (state.kv.bodyImports || []).map((e) => (e.batch === batch ? { ...e, undone: true } : e));
    await saveAll(groups, { bodyImports: imports });
    return groups.reduce((n, [, rs]) => n + rs.length, 0);
  }

  // --- nutrition: totals per accounting day ----------------------------------------------------
  // Entered by hand: the day becomes «вручную». `from` — the date it had, when the date is changed
  // (the old day is deleted; a day already on the new date is replaced, the screen asks first).
  // The revision of a ChatGPT entry stays, so the same entry sent again does not undo the edit. A date
  // with food diary entries: the owner chose his own numbers over the diary (kv diaryKeep).
  async function saveNutrition(values, { from = null } = {}) {
    const date = parseNutritionDate(values.date, isoDate(new Date(now())));
    if (!date) throw new Error('Неверная дата');
    const id = nutritionId(date);
    const prev = state.nutrition.get(id);
    const rec = {
      id,
      date,
      ...Object.fromEntries(NUTRITION_FIELDS.map((f) => [f, values[f] ?? null])),
      ranges: values.ranges && Object.keys(values.ranges).length ? values.ranges : null,
      approx: !!values.approx,
      status: values.status === 'final' ? 'final' : 'draft',
      source: 'manual',
      comment: String(values.comment || '').trim().slice(0, 300),
      extRev: prev?.extRev || null,
      prev: null,
      updatedAt: stamp(prev),
      deleted: false,
    };
    if (!NUTRITION_FIELDS.some((f) => rec[f] != null || rec.ranges?.[f])) throw new Error('Нет ни одного значения');
    const out = [rec];
    const old = from && from !== date ? state.nutrition.get(nutritionId(from)) : null;
    if (old && !old.deleted) out.push({ ...old, deleted: true, updatedAt: stamp(old) });
    await saveAll([['nutrition', out]], keepPatch(date));
    return rec;
  }

  // «Вернуть»: the values entered by hand that a ChatGPT entry or the diary replaced.
  async function revertNutrition(id) {
    const cur = state.nutrition.get(id);
    if (!cur?.prev) return null;
    const p = cur.prev;
    const rec = {
      ...cur,
      ...Object.fromEntries(NUTRITION_FIELDS.map((f) => [f, p[f] ?? null])),
      ranges: p.ranges || null, approx: !!p.approx, status: p.status || 'draft', comment: p.comment || '',
      source: 'manual', prev: null, updatedAt: stamp(cur), deleted: false,
    };
    await saveAll([['nutrition', [rec]]], keepPatch(rec.date));
    return rec;
  }

  // «Оставить»: the ChatGPT values stay, the replaced hand-entered values are dropped.
  async function keepNutrition(id) {
    const cur = state.nutrition.get(id);
    if (!cur?.prev) return null;
    const rec = { ...cur, prev: null, updatedAt: stamp(cur) };
    await save('nutrition', [rec]);
    return rec;
  }

  // Entries from outside — pasted from ChatGPT or imported — by the rules of applyExternal (one day
  // per date, a repeat changes nothing, a draft never replaces a final day, replaced hand-entered
  // values kept). `replace`: dates of conflicts the owner chose to overwrite; other conflicts of an
  // import are left as they are. Undo per batch (kv `nutritionImports`).
  async function importNutrition(entries, { source = 'chatgpt', batch = uid('nb'), conflicts = 'apply', replace = null, file = '' } = {}) {
    const out = [];
    const undo = [];
    const result = { create: 0, update: 0, same: 0, deleted: 0, draft: 0, kept: 0, batch, dates: [] };
    const work = new Map(); // the same date twice in one paste: the second applies to the first
    for (const e of entries) {
      const id = nutritionId(e.entry.date);
      const existing = work.get(id) || state.nutrition.get(id);
      if (existing && !existing.deleted && conflicts === 'ask' && !(replace && replace.has(e.entry.date)) && existing.extRev !== e.rev) {
        result.kept++;
        continue;
      }
      const r = applyExternal(existing, e.entry, { rev: e.rev, source, at: now() });
      result[r.action]++;
      if (!r.rec) continue;
      const rec = { ...r.rec, batch };
      if (!work.has(id)) undo.push(state.nutrition.get(id) || null);
      work.set(id, rec);
      result.dates.push(e.entry.date);
    }
    out.push(...work.values());
    if (!out.length) return result;
    const entry = { batch, at: now(), source, file: String(file).slice(0, 80), count: out.length, undone: false, before: undo.map((r, i) => r ? r : { id: out[i].id, none: true }) };
    await saveAll([['nutrition', out]], { nutritionImports: [...(state.kv.nutritionImports || []), entry].slice(-MAX_NUTRITION_IMPORTS) });
    return result;
  }

  // Undo of a paste or an import: each day goes back to what it was (or is deleted if it was new),
  // unless it was changed again since.
  async function undoNutritionImport(batch) {
    const entry = (state.kv.nutritionImports || []).find((e) => e.batch === batch);
    if (!entry || entry.undone) return 0;
    const out = [];
    for (const before of entry.before) {
      const cur = state.nutrition.get(before.id);
      if (!cur || cur.batch !== batch) continue;
      if (before.none) out.push({ ...cur, deleted: true, updatedAt: stamp(cur) });
      else out.push({ ...before, updatedAt: stamp(cur) });
    }
    const imports = (state.kv.nutritionImports || []).map((e) => (e.batch === batch ? { ...e, undone: true } : e));
    await saveAll([['nutrition', out]], { nutritionImports: imports });
    return out.length;
  }

  // Goals of a phase from a date: kcal value or range, protein minimum or range, fat target or range,
  // carbs explicit or the remainder. A change from another date is a new record (history).
  async function saveNutritionGoals(g) {
    if (!g.phaseId || !state.phases.get(g.phaseId)) throw new Error('Нет режима для целей');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(g.from || '')) throw new Error('Не указана дата начала');
    const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 10) / 10);
    const rec = { id: `g:${g.phaseId}:${g.from}`, phaseId: g.phaseId, from: g.from };
    for (const k of ['kcalMin', 'kcalMax', 'proteinMin', 'proteinMax', 'fatMin', 'fatMax', 'carbsMin', 'carbsMax']) rec[k] = num(g[k]);
    for (const [lo, hi] of [['kcalMin', 'kcalMax'], ['proteinMin', 'proteinMax'], ['fatMin', 'fatMax'], ['carbsMin', 'carbsMax']]) {
      if (rec[lo] != null && rec[hi] != null && rec[lo] > rec[hi]) throw new Error('Начало диапазона больше конца');
      if ([rec[lo], rec[hi]].some((v) => v != null && v < 0)) throw new Error('Отрицательная цель');
    }
    rec.carbsMode = g.carbsMode === 'rest' ? 'rest' : 'explicit';
    if (rec.carbsMode === 'rest') rec.carbsMin = rec.carbsMax = null;
    rec.note = String(g.note || '').slice(0, 300);
    const prev = state.nutritionGoals.get(rec.id);
    rec.updatedAt = stamp(prev);
    rec.deleted = false;
    await save('nutritionGoals', [rec]);
    return rec;
  }

  // --- food diary: the catalog, what was eaten, the day it sums to ------------------------------
  // The pure rules are in lib/food.js. A change of diary entries is saved in one transaction with the
  // nutrition record of every date it touches (source 'diary'; another source is never overwritten
  // here — diaryConflicts lists the difference and the owner decides); entries that come from the
  // sheet or a backup sum their days the same way (applyRemote).

  // The hour the accounting day starts (kv nutritionDayStart, 0–10; ui/nutrition.js dayStartHour).
  function dayStart() {
    const h = Number(state.kv.nutritionDayStart);
    return Number.isInteger(h) && h >= 0 && h <= 10 ? h : DAY_START_HOUR;
  }

  function foodToday(at = now()) {
    return accountingDate(new Date(at), dayStart());
  }

  function foodEntries(date) {
    const out = [];
    for (const e of foodByDate.get(date)?.values() || []) if (!e.deleted) out.push(e);
    return out.sort((a, b) => a.at - b.at);
  }

  // kv diaryKeep with `date` set to `sig` (null: removed); the latest MAX_DIARY_KEEP dates.
  function keepWith(date, sig) {
    const next = { ...(state.kv.diaryKeep || {}) };
    if (sig == null) delete next[date];
    else next[date] = sig;
    const dates = Object.keys(next).sort().reverse().slice(0, MAX_DIARY_KEEP);
    return Object.fromEntries(dates.sort().map((d) => [d, next[d]]));
  }

  // A day the owner entered (or put back) by hand while the diary has entries: he chose his own
  // numbers, so the difference is not asked about again until the diary changes.
  function keepPatch(date) {
    const entries = foodEntries(date);
    return entries.length ? { diaryKeep: keepWith(date, diarySig(daySum(entries))) } : null;
  }

  // The nutrition records to write for `dates` whose diary entries are already in memory (entries
  // that came from the sheet or a backup): diaryRecord of each date; 'same', 'conflict' and 'none'
  // write nothing.
  function diaryDays(dates) {
    if (!dates.size) return [];
    const t = now();
    const today = foodToday(t);
    const out = [];
    for (const date of dates) {
      const r = diaryRecord(state.nutrition.get(nutritionId(date)), [...(foodByDate.get(date)?.values() || [])], { date, today, at: t });
      if (r.rec) out.push(r.rec);
    }
    return out;
  }

  // Diary entries (new versions) + the nutrition record of each date they touch, in one write.
  // → { date: action of diaryRecord }
  async function saveFood(entries, kvPatch = null) {
    const t = now();
    const today = foodToday(t);
    const byId = new Map(entries.map((e) => [e.id, e]));
    const dates = new Set();
    for (const e of entries) {
      dates.add(e.date);
      const old = state.foodLog.get(e.id);
      if (old && old.date !== e.date) dates.add(old.date);
    }
    const days = [];
    const actions = {};
    for (const date of dates) {
      const others = [...(foodByDate.get(date)?.values() || [])].filter((e) => !byId.has(e.id));
      const r = diaryRecord(state.nutrition.get(nutritionId(date)), [...others, ...entries], { date, today, at: t });
      actions[date] = r.action;
      if (r.rec) days.push(r.rec);
    }
    await saveAll([['foodLog', entries], ['nutrition', days]], kvPatch);
    return actions;
  }

  const fail = (errors) => new Error(errors.join('; '));
  const definedOnly = (o) => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v !== undefined));
  const bareRecord = (r) => {
    const { updatedAt, deleted, ...rest } = r;
    return rest;
  };

  function liveItem(id) {
    const item = state.foodItems.get(id);
    if (!item || item.deleted) throw new Error('Блюда нет в каталоге');
    return item;
  }

  // A new element (`id` null: values.id or an id made from the name) or an edit of element `id`:
  // fields left out of `values` keep what the element had.
  async function saveFoodItem(values, { id = null } = {}) {
    const prev = id ? state.foodItems.get(id) : null;
    if (id && !prev) throw new Error('Блюда нет в каталоге');
    let input;
    if (prev) input = { ...bareRecord(prev), ...definedOnly(values), id };
    else {
      const own = String(values?.id ?? '').trim();
      if (own && state.foodItems.get(own) && !state.foodItems.get(own).deleted) throw new Error(`В каталоге уже есть элемент с id ${own}`);
      input = { ...values, id: own || manualId(String(values?.name ?? '').trim(), new Set(state.foodItems.keys())) };
    }
    const n = normalizeItem(input);
    if (!n.ok) throw fail(n.errors);
    const before = state.foodItems.get(n.item.id);
    const rec = { ...(prev || {}), ...n.item, updatedAt: stamp(before), deleted: false };
    await save('foodItems', [rec]);
    return rec;
  }

  async function archiveFoodItem(id, archived = true) {
    const prev = state.foodItems.get(id);
    if (!prev || prev.deleted) throw new Error('Блюда нет в каталоге');
    if (!!prev.archived === !!archived) return prev;
    const rec = { ...prev, archived: !!archived, updatedAt: stamp(prev) };
    await save('foodItems', [rec]);
    return rec;
  }

  // The elements of a catalog file the owner chose (planCatalogImport: the new ones and the changed
  // ones he ticked), in one write; the presets made in the app stay (withKeptPresets). Undo per batch
  // (kv foodImports keeps what they replaced).
  async function importFoodCatalog(items, { file = '' } = {}) {
    const batch = uid('fb');
    const work = new Map();
    for (const raw of items || []) {
      const n = normalizeItem(raw);
      if (!n.ok) throw new Error(`${String(raw?.id || raw?.name || '')}: ${n.errors.join('; ')}`);
      work.set(n.item.id, n.item);
    }
    const out = [];
    const before = [];
    let added = 0;
    let replaced = 0;
    for (const item of work.values()) {
      const cur = state.foodItems.get(item.id);
      const live = cur && !cur.deleted;
      const next = withKeptPresets(cur, item);
      if (live && !itemDiff(cur, next).length) continue;
      out.push({ ...next, updatedAt: stamp(cur), deleted: false });
      before.push(cur ? { id: item.id, rec: cur } : { id: item.id, none: true });
      if (live) replaced++;
      else added++;
    }
    const result = { added, replaced, batch };
    if (!out.length) return result;
    const entry = {
      batch, at: now(), file: String(file).slice(0, 80), added, replaced, undone: false, before,
      after: Object.fromEntries(out.map((r) => [r.id, r.updatedAt])),
    };
    await saveAll([['foodItems', out]], { foodImports: [...(state.kv.foodImports || []), entry].slice(-MAX_FOOD_IMPORTS) });
    return result;
  }

  // Each element of the import goes back to what it was (a new one is deleted), unless it was
  // changed since. → how many went back.
  async function undoFoodImport(batch) {
    const entry = (state.kv.foodImports || []).find((e) => e.batch === batch);
    if (!entry || entry.undone) return 0;
    const out = [];
    for (const b of entry.before) {
      const cur = state.foodItems.get(b.id);
      if (!cur || cur.updatedAt !== entry.after?.[b.id]) continue;
      if (b.none) out.push({ ...cur, deleted: true, updatedAt: stamp(cur) });
      else out.push({ ...b.rec, updatedAt: stamp(cur) });
    }
    const imports = (state.kv.foodImports || []).map((e) => (e.batch === batch ? { ...e, undone: true } : e));
    await saveAll([['foodItems', out]], { foodImports: imports });
    return out.length;
  }

  // Dishes pasted from ChatGPT (lib/food.js planFoodPaste, the rules of App_FoodInbox) against the
  // catalog as it is now, in one write; undone as an import (undoFoodImport). The counts are blocks of
  // the text; `written` is how many elements changed (the same dish twice is one).
  async function importFoodPaste(text) {
    const plan = planFoodPaste(text, state.foodItems);
    const count = { create: 0, update: 0, same: 0, reject: 0 };
    for (const r of plan.rows) count[r.action]++;
    const { added, replaced, batch } = await importFoodCatalog(plan.items, { file: 'ChatGPT' });
    return { ...count, written: added + replaced, batch };
  }

  // «Сохранить как пресет»: a named choice of the configurator (a new one gets an id from its name).
  async function savePreset(itemId, { id = null, name, choice } = {}) {
    const item = liveItem(itemId);
    const groups = Array.isArray(item.options?.groups) ? item.options.groups : [];
    if (!groups.length) throw new Error('У этого блюда нет вариантов для пресета');
    const presets = Array.isArray(item.options?.presets) ? item.options.presets : [];
    if (id != null && !presets.some((p) => p.id === id)) throw new Error('Пресет не найден');
    const pid = id ?? uniqueId(slugify(String(name ?? '')).replace(/-/g, '_').slice(0, 36) || 'p', new Set(presets.map((p) => p.id)));
    const preset = { id: pid, name: String(name ?? '').trim(), choice: choice || {} };
    const list = id != null ? presets.map((p) => (p.id === id ? preset : p)) : [...presets, preset];
    const v = validateOptions({ groups, presets: list }, { kind: item.kind });
    if (!v.ok) throw fail(v.errors);
    const rec = { ...item, options: v.options, updatedAt: stamp(item) };
    await save('foodItems', [rec]);
    return rec;
  }

  async function deletePreset(itemId, presetId) {
    const item = liveItem(itemId);
    const presets = Array.isArray(item.options?.presets) ? item.options.presets : [];
    if (!presets.some((p) => p.id === presetId)) return item;
    const groups = item.options.groups || [];
    const rest = presets.filter((p) => p.id !== presetId);
    const options = groups.length || rest.length ? { ...item.options, presets: rest } : null;
    const rec = { ...item, options, updatedAt: stamp(item) };
    await save('foodItems', [rec]);
    return rec;
  }

  function checkAmount(qty) {
    const q = Number(qty);
    if (!(Number.isFinite(q) && q > 0 && q <= MAX_FOOD_QTY)) throw new Error(`Количество — число больше 0 и не больше ${MAX_FOOD_QTY}`);
    return q;
  }

  // One tap: one portion of `itemId` (or a preset of it) on the accounting today; `qty`, `opts`
  // (choice, «съел %»), `date` from the amount sheet. An archived element can still be eaten.
  async function addFood({ itemId, qty = null, opts = null, presetId = null, date = null } = {}) {
    const item = liveItem(itemId);
    const at = now();
    const day = date == null ? foodToday(at) : parseNutritionDate(date, foodToday(at));
    if (!day) throw new Error('Неверная дата');
    if (presetId != null && !presetOf(item, presetId)) throw new Error('Пресет не найден');
    const made = makeEntry(item, { qty: checkAmount(qty ?? oneTapQty(item)), opts, presetId, date: day, at });
    const errors = checkChoice(item, made.opts?.choice);
    if (errors.length) throw fail(errors);
    const entry = { ...made, updatedAt: at, deleted: false };
    const actions = await saveFood([entry]);
    return { entry, action: actions[day] };
  }

  // The rows of a set's parts by the current catalog; a part that cannot be eaten now stops it all.
  function setRows(parts) {
    const { rows, missing } = resolveParts(parts, state.foodItems);
    if (missing.length) {
      throw fail([...new Set(missing)].map((id) => {
        const item = state.foodItems.get(id);
        return `«${item?.name || id}»: ${item && !item.deleted ? 'варианты изменились' : 'нет в каталоге'}`;
      }));
    }
    return rows;
  }

  // One tap on a set: an ordinary entry per part and the day, in one write. They share the time (a
  // later one would be in the future for «Частое»); the order of the parts is in the ids.
  async function addFoodSet({ parts, date = null } = {}) {
    const at = now();
    const day = date == null ? foodToday(at) : parseNutritionDate(date, foodToday(at));
    if (!day) throw new Error('Неверная дата');
    const rows = setRows(parts);
    if (!rows.length) throw new Error('В наборе нет блюд');
    const base = uid('fl');
    const entries = rows.map(({ item, presetId, qty, opts }, i) => ({
      ...makeEntry(item, { qty: checkAmount(qty), opts, presetId, date: day, at, id: `${base}_${String(i).padStart(2, '0')}` }), updatedAt: at, deleted: false,
    }));
    const actions = await saveFood(entries);
    return { entries, action: actions[day] };
  }

  // A saved set: a new one or an edit of set `id` (its tags and note stay).
  async function saveFoodSet({ id = null, name, place, parts } = {}) {
    if (id != null) liveSet(id);
    if (!((parts || []).length >= 2)) throw new Error('В наборе нужно хотя бы 2 блюда');
    setRows(parts);
    return saveFoodItem(makeSet({ name, place, parts }, state.foodItems), { id });
  }

  function liveSet(id) {
    const item = state.foodItems.get(id);
    if (!item || item.deleted || item.kind !== 'set') throw new Error('Набор не найден');
    return item;
  }

  // The diary keeps what was eaten from it.
  async function setFoodSetDeleted(id, deleted) {
    const item = state.foodItems.get(id);
    if (item?.kind !== 'set') throw new Error('Набор не найден');
    if (!!item.deleted === !!deleted) return item;
    const rec = { ...item, deleted: !!deleted, updatedAt: stamp(item) };
    await save('foodItems', [rec]);
    return rec;
  }

  // The amount sheet of a diary row (lib/food.js editEntry): the amount and «съел %» scale the
  // snapshot; other options make it again by the current catalog element (and are checked); the name
  // and place stay what was eaten. `opts` left out = as they were.
  async function updateFood(id, { qty, opts } = {}) {
    const entry = state.foodLog.get(id);
    if (!entry || entry.deleted) throw new Error('Записи нет в дневнике');
    const amount = checkAmount(qty === undefined ? entry.qty : qty);
    const found = state.foodItems.get(entry.itemId);
    const item = found && !found.deleted ? found : null;
    const o = opts === undefined ? entry.opts : opts;
    const next = editEntry(entry, item, { qty: amount, opts: o });
    if (item && optionsChanged(item, entry, o)) {
      const errors = checkChoice(item, next.opts?.choice);
      if (errors.length) throw fail(errors);
    }
    const rec = { ...next, updatedAt: stamp(entry), deleted: false };
    await saveFood([rec]);
    return rec;
  }

  async function setFoodDeleted(id, deleted) {
    const entry = state.foodLog.get(id);
    if (!entry) throw new Error('Записи нет в дневнике');
    if (!!entry.deleted === deleted) return entry;
    const rec = { ...entry, deleted, updatedAt: stamp(entry) };
    await saveFood([rec]);
    return rec;
  }

  // Several entries at once («Отменить» of a set), in one write; those already so are left alone.
  // → the entries that changed
  async function setFoodsDeleted(ids, deleted) {
    const entries = [...new Set(ids)].map((id) => {
      const entry = state.foodLog.get(id);
      if (!entry) throw new Error('Записи нет в дневнике');
      return entry;
    });
    const recs = entries.filter((e) => !!e.deleted !== deleted).map((e) => ({ ...e, deleted, updatedAt: stamp(e) }));
    if (recs.length) await saveFood(recs);
    return recs;
  }

  // «Пересчитать по каталогу»: entries of the date whose values differ from the current catalog get
  // the new values (name and place stay as eaten). → { changed: how many }
  async function recalcDay(date) {
    const changed = [];
    for (const e of foodEntries(date)) {
      const r = recalcEntry(e, state.foodItems.get(e.itemId));
      if (r?.changed) changed.push({ ...e, ...r.after, updatedAt: stamp(e) });
    }
    if (!changed.length) return { changed: 0 };
    await saveFood(changed);
    return { changed: changed.length };
  }

  function diaryDay(date) {
    const rec = state.nutrition.get(nutritionId(date));
    if (!rec || rec.deleted || rec.source !== 'diary') throw new Error('У этого дня нет итога из дневника');
    return rec;
  }

  async function setDayStatus(date, status) {
    const rec = diaryDay(date);
    if (rec.status === status) return rec;
    const next = { ...rec, status, updatedAt: stamp(rec) };
    await save('nutrition', [next]);
    return next;
  }

  // Auto-final (at start, on return and every minute): diary drafts of past accounting days after the
  // last day handled (kv diaryFinalThrough) become final. A past day opened again by hand stays open.
  // Nothing to do → nothing written; calls that overlap share one run. → how many were closed
  let closing = null;
  function closeDiaryDays() {
    if (!closing) closing = closeDays().finally(() => (closing = null));
    return closing;
  }
  async function closeDays() {
    const today = foodToday();
    const yesterday = addDays(today, -1);
    const through = state.kv.diaryFinalThrough ?? null;
    const list = daysToClose(state.nutrition, { today, through });
    if (!list.length && through === yesterday) return 0;
    await saveAll(
      [['nutrition', list.map((r) => ({ ...r, status: 'final', updatedAt: stamp(r) }))]],
      through === yesterday ? null : { diaryFinalThrough: yesterday },
    );
    return list.length;
  }

  // «Взять из дневника»: the diary replaces the record of another source (hand values → prev); a past
  // day becomes final, today's a draft.
  async function takeDiaryDay(date) {
    const entries = foodEntries(date);
    if (!entries.length) throw new Error('В дневнике за этот день нет записей');
    const t = now();
    const rec = takeDiary(state.nutrition.get(nutritionId(date)), entries, { date, today: foodToday(t), at: t });
    const kept = state.kv.diaryKeep && Object.prototype.hasOwnProperty.call(state.kv.diaryKeep, date);
    await saveAll([['nutrition', [rec]]], kept ? { diaryKeep: keepWith(date, null) } : null);
    return rec;
  }

  // «Оставить запись»: the record stays; asked again only when the diary of that day changes.
  async function keepDayRecord(date) {
    await setKV({ diaryKeep: keepWith(date, diarySig(daySum(foodEntries(date)))) });
  }

  // Days of the last `days` whose record of another source differs from the diary, newest first.
  function diaryConflicts({ days = 60 } = {}) {
    const from = addDays(foodToday(), -days);
    const keep = state.kv.diaryKeep || {};
    const out = [];
    for (const date of foodByDate.keys()) {
      if (!(date > from)) continue;
      const entries = foodEntries(date);
      if (!entries.length) continue;
      const record = state.nutrition.get(nutritionId(date));
      if (!record || record.deleted || record.source === 'diary') continue;
      const diary = daySum(entries);
      if (NUTRITION_FIELDS.every((f) => (record[f] ?? null) === diary[f])) continue;
      if (keep[date] === diarySig(diary)) continue;
      out.push({ date, diary, record });
    }
    return out.sort((a, b) => b.date.localeCompare(a.date));
  }

  // --- program -------------------------------------------------------------------------

  async function saveProgram(program) {
    const p = normalizeProgram({ ...program, draft: false });
    p.updatedAt = Math.max(now(), (state.program?.updatedAt || 0) + 1);
    const before = state.program;
    state.program = p;
    emit();
    try {
      await persist([{ store: 'kv', value: { k: 'program', v: p } }], [{ entity: 'program', id: 'main', updatedAt: p.updatedAt }]);
    } catch (err) {
      state.program = before;
      emit();
      throw err;
    }
    onLocalChange?.();
    return p;
  }

  // --- import (text or backup) -----------------------------------------------------------

  async function importParsedSessions(parsed) {
    const created = [];
    for (const ps of parsed) {
      const t = now();
      const items = [];
      const sets = [];
      const sid = uid('ss');
      for (const pi of ps.items) {
        const dayItem = itemsForDay(state.program, ps.day).find((i) => i.options.some((o) => o.key === pi.key));
        const item = dayItem
          ? { ...dayItem, seriesKey: pi.key, name: pi.name }
          : {
              slotId: pi.slotId || uid('sl'),
              category: pi.category || 'iso',
              step: 2.5,
              options: [{ key: pi.key, name: pi.name }],
              overrides: {},
              seriesKey: pi.key,
              name: pi.name,
              note: '',
              flags: { pain: false, technique: false, baseline: false },
              adhoc: true,
            };
        items.push(item);
        pi.sets.forEach((v, i) => {
          sets.push({
            id: uid('st'),
            sessionId: sid,
            slotId: item.slotId,
            seriesKey: pi.key,
            exercise: pi.name,
            date: ps.date,
            cycle: ps.cycle,
            week: ps.week,
            day: ps.day,
            setNo: i + 1,
            weight: v.weight,
            reps: v.reps,
            rir: v.rir ?? null,
            drop: !!v.drop,
            pain: false,
            technique: false,
            note: '',
            createdAt: t + i,
            updatedAt: t + i,
            deleted: false,
          });
        });
      }
      const session = {
        id: sid,
        date: ps.date,
        cycle: ps.cycle,
        week: ps.week,
        day: ps.day,
        status: 'done',
        startedAt: t,
        finishedAt: t,
        note: 'Импортировано из текста',
        items,
        updatedAt: t,
        deleted: false,
      };
      await save('sessions', [session]);
      await save('sets', sets);
      created.push(session);
    }
    return created;
  }

  function exportAll() {
    return {
      format: 'trainer-backup',
      version: 1,
      exportedAt: new Date(now()).toISOString(),
      program: state.program,
      sessions: [...state.sessions.values()],
      sets: [...state.sets.values()],
      metrics: [...state.metrics.values()],
      records: [...state.records.values()],
      exercises: [...state.exercises.values()],
      body: [...state.body.values()],
      sleep: [...state.sleep.values()],
      phases: [...state.phases.values()],
      nutrition: [...state.nutrition.values()],
      nutritionGoals: [...state.nutritionGoals.values()],
      foodItems: [...state.foodItems.values()],
      foodLog: [...state.foodLog.values()],
    };
  }

  async function importBackup(obj) {
    if (!obj || obj.format !== 'trainer-backup') throw new Error('Это не резервная копия трекера');
    const result = await applyRemote(obj, { queue: true });
    return result;
  }

  // --- sync hooks ---------------------------------------------------------------------------

  // Merge records coming from the server (or a backup). Local pending edits that are
  // newer win; otherwise the newer `updatedAt` wins. With queue:true accepted records are
  // also put into the outbox (used for backups so they reach the sheet).
  async function applyRemote(data, { queue = false } = {}) {
    const ops = [];
    const outboxEntries = [];
    // If the write fails, memory goes back too: the next pull then brings these records again
    // (the cursor only moves after a successful apply) instead of finding them already "known".
    const undo = [];
    const dropOutbox = (key) => {
      undo.push(['outbox', key, state.outbox.get(key)]);
      state.outbox.delete(key);
      ops.push({ store: 'outbox', delete: key });
    };
    let changed = 0;
    // Dates whose diary entries came in (a moved entry: its old date too).
    const foodDates = new Set();
    for (const entity of ENTITIES) {
      for (const r of data?.[entity] || []) {
        if (!r || !r.id) continue;
        const local = state[entity].get(r.id);
        if (local && (local.updatedAt || 0) >= (r.updatedAt || 0)) continue;
        if (entity === 'foodLog') {
          if (r.date) foodDates.add(r.date);
          if (local?.date && local.date !== r.date) foodDates.add(local.date);
        }
        undo.push([entity, r.id, local]);
        putRecord(entity, r);
        ops.push({ store: entity, value: r });
        const key = `${entity}:${r.id}`;
        if (queue) outboxEntries.push({ entity, id: r.id, updatedAt: r.updatedAt });
        else if (state.outbox.has(key)) dropOutbox(key);
        changed++;
      }
    }
    // Diary entries from another phone (or a cell edited in App_FoodLog, or a backup): each of their
    // days is summed again by the rule saveFood uses (diaryRecord), after the day records that came
    // with them, and written in the same transaction for the sheet. A day that already says the sum
    // of its entries (the other phone sent it too) or is of another source writes nothing, so two
    // phones never send a day back and forth.
    const days = diaryDays(foodDates);
    for (const rec of days) {
      undo.push(['nutrition', rec.id, state.nutrition.get(rec.id)]);
      putRecord('nutrition', rec);
      ops.push({ store: 'nutrition', value: rec });
      outboxEntries.push({ entity: 'nutrition', id: rec.id, updatedAt: rec.updatedAt });
      changed++;
    }
    const rp = normalizeProgram(data?.program);
    const programBefore = state.program;
    if (rp && rp.updatedAt > (state.program?.updatedAt || 0)) {
      state.program = rp;
      ops.push({ store: 'kv', value: { k: 'program', v: rp } });
      if (queue) outboxEntries.push({ entity: 'program', id: 'main', updatedAt: rp.updatedAt });
      else if (state.outbox.has('program:main')) dropOutbox('program:main');
      changed++;
    }
    if (ops.length) {
      emit();
      try {
        await persist(ops, outboxEntries);
      } catch (err) {
        for (const [what, id, prev] of undo.reverse()) {
          if (what === 'outbox') state.outbox.set(id, prev);
          else if (prev) putRecord(what, prev);
          else dropRecord(what, id);
        }
        state.program = programBefore;
        emit();
        throw err;
      }
      if (days.length) onLocalChange?.();
    }
    return { changed };
  }

  // Remove outbox entries the server acknowledged — but only if the record was not
  // edited again while the request was in flight.
  async function ack(sent) {
    const ops = [];
    for (const { key, updatedAt } of sent) {
      const cur = state.outbox.get(key);
      if (cur && cur.updatedAt <= updatedAt) {
        state.outbox.delete(key);
        ops.push({ store: 'outbox', delete: key });
      }
    }
    if (ops.length) {
      await persist(ops);
      emit();
    }
  }

  return {
    state,
    load,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    set onLocalChange(fn) {
      onLocalChange = fn;
    },
    setKV,
    liveSessions,
    setsOf,
    startSession,
    updateSession,
    finishSession,
    deleteSession,
    updateItem,
    swapVariant,
    reassignVariant,
    addItem,
    logSet,
    updateSet,
    deleteSet,
    restoreSet,
    saveMetric,
    deleteMetric,
    saveRecord,
    deleteRecord,
    restoreRecord,
    setupOf,
    setupRecord,
    saveSetup,
    addBody,
    editBody,
    deleteBody: (id) => setDeleted('body')(id, true),
    restoreBody: (id) => setDeleted('body')(id, false),
    editSleep,
    deleteSleep: (id) => setDeleted('sleep')(id, true),
    restoreSleep: (id) => setDeleted('sleep')(id, false),
    savePhase,
    deletePhase: (id) => setDeleted('phases')(id, true),
    restorePhase: (id) => setDeleted('phases')(id, false),
    importBody,
    undoImport,
    saveNutrition,
    deleteNutrition: (id) => setDeleted('nutrition')(id, true),
    restoreNutrition: (id) => setDeleted('nutrition')(id, false),
    revertNutrition,
    keepNutrition,
    importNutrition,
    undoNutritionImport,
    saveNutritionGoals,
    deleteNutritionGoals: (id) => setDeleted('nutritionGoals')(id, true),
    dayStart,
    foodToday,
    foodEntries,
    saveFoodItem,
    archiveFoodItem,
    importFoodCatalog,
    undoFoodImport,
    importFoodPaste,
    savePreset,
    deletePreset,
    addFood,
    updateFood,
    deleteFood: (id) => setFoodDeleted(id, true),
    restoreFood: (id) => setFoodDeleted(id, false),
    addFoodSet,
    deleteFoods: (ids) => setFoodsDeleted(ids, true),
    restoreFoods: (ids) => setFoodsDeleted(ids, false),
    saveFoodSet,
    setFoodSetDeleted,
    recalcDay,
    closeFoodDay: (date) => setDayStatus(date, 'final'),
    openFoodDay: (date) => setDayStatus(date, 'draft'),
    closeDiaryDays,
    takeDiaryDay,
    keepDayRecord,
    diaryConflicts,
    saveProgram,
    importParsedSessions,
    exportAll,
    importBackup,
    applyRemote,
    ack,
  };
}

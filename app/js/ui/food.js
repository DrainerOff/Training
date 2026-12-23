// «Питание → дневник еды»: the today block (calories and protein against the goals, «Чем добрать» in
// the evening, what was eaten), «+ Еда» → the picker (one tap = one portion or one set, «Ещё из места»,
// «Частое», «Наборы», search, all places), the sheet of a set (its dishes and amounts, save), the
// amount sheet (amount, the configurator, «съел %», presets) for a new or an eaten dish, and the
// sheet of one diary day (close / open, «Пересчитать по каталогу»). The rules are in lib/food.js and
// the store; here only what the owner sees. Numbers with units, no advice.

import { html, useState, useRef, useNow, app, openSheet, Sheet, Icon, confirmSheet } from './core.js';
import { fmtDay, fmtNum, plural } from '../lib/util.js';
import { LABEL, UNIT, STATUS, SOURCE, nutritionId, amountOf, fmtAmount, dayLine, targets, percent, fmtTarget } from '../lib/nutrition.js';
import {
  NO_PLACE, UNIT_LABEL, liveItems, rowsOf, presetOf, choiceOf, checkChoice, needsConfig, oneTapQty, entryValues, quickAmounts, fmtQty,
  optsSummary, searchItems, frequent, morePlace, places, lastQty, daySum, recalcEntry, editEntry, optionsChanged, parseNum,
  ITEM_LIMITS, resolveParts, partsValues, pickSets, searchSets, setTitle, gymBoost, topUp,
} from '../lib/food.js';
import { openDay } from './nutrition.js';

const fail = (err) => app.ui.toast(err?.message || String(err));
const NB = '\u00a0';
const kcalText = (v, approx = false) => `${approx ? '≈' : ''}${fmtNum(v ?? 0, 0)}${NB}ккал`;
const proteinText = (v) => (v == null ? '' : `Б${NB}${fmtNum(v, 0)}`);
// «1 порция», «500 мл», «Б 25» never split at the end of a line; lines break at « · ».
const glue = (text) => String(text).replace(/(\d) (?=[^\d\s·])/g, `$1${NB}`).replace(/(^|\s)([БЖУ]) (?=≈?\d)/g, `$1$2${NB}`);
const placeName = (place) => (String(place ?? '').trim() ? place : NO_PLACE);
const rowName = (item, presetId) => {
  const p = presetOf(item, presetId);
  return p ? `${item.name} · ${p.name}` : item.name;
};
const MAX_FOUND = 40;
const MAX_MORE = 6;
const LONG_PRESS_MS = 500;
const DOUBLE_TAP_MS = 600;
const SAME_POINT_PX = 24;
const PCTS = [25, 50, 75, 100];
const TODAY_REFRESH_MS = 15000;

// ---------------------------------------------------------------- the today block

// Calories and protein as two bars against the goals of the phase, fat and carbs in one small line,
// the entries of the day and «Закрыть день». Values are the nutrition record of the day, whatever its
// source; another source than the diary is named next to the diary sum.
export function FoodToday({ date, goal }) {
  useNow(TODAY_REFRESH_MS); // «Чем добрать» appears at 18:00 on a screen left open
  const st = app.store.state;
  const rec = st.nutrition.get(nutritionId(date));
  const day = rec && !rec.deleted ? rec : null;
  const entries = app.store.foodEntries(date);
  const sum = daySum(entries);
  const t = targets(goal);
  const other = day && day.source !== 'diary' && entries.length ? day : null;
  const status = day ? `${STATUS[day.status]}${day.approx || day.ranges ? ' · приблизительно' : ''} · ${SOURCE[day.source] || day.source}` : 'записей ещё нет';
  const small = ['fat', 'carbs'].map((f) => {
    const a = amountOf(day, f);
    const goalText = t?.[f] ? ` (цель ${fmtTarget(t[f], f)})` : '';
    return `${f === 'fat' ? 'Ж' : 'У'} ${a ? shownValue(a) : 0} г${goalText}`.replace(/ /g, NB);
  });
  return html`<section class="phase nutr-today food-today" aria-label="Питание за учётный день">
    <button type="button" class="food-today__head" aria-label=${`Дневник за ${fmtDay(date)}: ${status}`} onClick=${() => openDiaryDay(date)}>
      <span class="phase__tag">${fmtDay(date)}</span>
      <span class="phase__since">${status}</span>
    </button>
    <${Bar} f="kcal" day=${day} t=${t?.kcal} />
    <${Bar} f="protein" day=${day} t=${t?.protein} />
    <p class="food-today__small num">${small.join(' · ')}</p>
    ${other
      ? html`<div class="food-other" role="status">
          <p>Итог дня — ${SOURCE[other.source] || other.source}: ${fmtAmount(other, 'kcal')}${NB}ккал. В дневнике: ${kcalText(sum.kcal)}</p>
          <button type="button" class="btn btn--small" onClick=${() => takeDiary(date)}>Взять из дневника</button>
        </div>`
      : null}
    <${TopUp} day=${day} t=${t} />
    <h3 class="section-title food-today__title">Записи дня</h3>
    ${entries.length
      ? html`<${EntryRows} entries=${entries} label="Записи дня" />`
      : html`<p class="phase__text">Записей за ${fmtDay(date)} пока нет. «Еда» внизу экрана добавляет блюдо из каталога одним касанием.</p>`}
    ${day?.source === 'diary' ? html`<${DayStatusButton} date=${date} status=${day.status} />` : null}
  </section>`;
}

// «Чем добрать» (lib/food.js topUp). Only for a day the diary sums: a day of another source stays as it
// is whatever is added, so a tap there would close nothing.
function TopUp({ day, t }) {
  const st = app.store.state;
  const r = day?.source === 'diary' ? topUp({ day, targets: t, log: st.foodLog, items: st.foodItems, now: Date.now(), dayStart: app.store.dayStart() }) : null;
  if (!r) return null;
  const { protein, kcal } = r.gap;
  const gap = [protein ? `${fmtNum(protein, 0)} г белка` : '', kcal ? `${fmtNum(kcal, 0)} ккал` : ''].filter(Boolean).join(' и ');
  const line = ({ place, values: v }) => {
    const gain = protein ? [`+${fmtNum(v.protein ?? 0, 0)} г${NB}белка`, kcalText(v.kcal, v.low)] : [`+${kcalText(v.kcal, v.low)}`, proteinText(v.protein)];
    return glue([String(place ?? '').trim(), ...gain].filter(Boolean).join(' · '));
  };
  const add = (o) => {
    // One guard for the block: after a tap its rows change, and a double tap would hit another one.
    if (repeatedTap('top-up')) return;
    if (o.set) addSet({ parts: o.set.parts, name: o.set.item ? o.title : shortList(o.set.rows, 2, ' + ') });
    else addDish({ itemId: o.row.item.id, presetId: o.row.presetId });
  };
  return html`<h3 class="section-title food-today__title">Чем добрать</h3>
    <p class="food-topup__gap">${glue(`Не хватает ${gap}`)}</p>
    <ul class="rows food-topup" aria-label="Чем добрать">
      ${r.options.map((o) => html`<li key=${o.set ? `set:${o.set.item?.id || `${o.place}|${o.title}`}` : `${o.row.item.id}:${o.row.presetId || ''}`}>
        <button type="button" class="row" onClick=${() => add(o)}>
          <span class="row__title">${o.title}</span>
          <span class="food-topup__plus"><${Icon} name="plus" /></span>
          <span class="row__sub">${line(o)}</span>
        </button>
      </li>`)}
    </ul>`;
}

// A big number: integers (a range as a range, «≈» for an approximate day).
function shownValue(a) {
  if (a.range) return `${fmtNum(a.range[0], 0)}–${fmtNum(a.range[1], 0)}`;
  return `${a.approx ? '≈' : ''}${fmtNum(a.value, 0)}`;
}

function Bar({ f, day, t }) {
  const a = amountOf(day, f);
  const pct = percent(a ? a.value : 0, t);
  return html`<div class="food-bar" data-field=${f}>
    <div class="food-bar__top">
      <span class="phase__label">${LABEL[f]}</span>
      <span class="food-bar__goal">${t ? `цель ${fmtTarget(t, f)}${pct != null ? ` · ${pct}%` : ''}` : 'цель не задана'}</span>
    </div>
    <div class="num food-bar__value">${a ? shownValue(a) : '0'} <small>${UNIT[f]}</small></div>
    ${t ? html`<div class="food-bar__rail" aria-hidden="true"><span style=${`width:${Math.min(100, Math.max(0, pct ?? 0))}%`}></span></div>` : null}
  </div>`;
}

function DayStatusButton({ date, status }) {
  const draft = status === 'draft';
  const run = () =>
    (draft ? app.store.closeFoodDay(date) : app.store.openFoodDay(date)).then(
      () => app.ui.toast(draft ? `${fmtDay(date)}: итог подтверждён` : `${fmtDay(date)}: снова черновик`),
      fail,
    );
  return html`<button type="button" class="btn btn--block food-status-btn" onClick=${run}>${draft ? 'Закрыть день' : 'Открыть день'}</button>`;
}

function takeDiary(date) {
  return app.store.takeDiaryDay(date).then(() => app.ui.toast(`${fmtDay(date)}: итог из дневника`), fail);
}

// Rows of eaten things: «13:05 · Котлета по-киевски», kcal, and «place · Б · amount · options».
function EntryRows({ entries, label }) {
  const st = app.store.state;
  return html`<ul class="rows food-entries" aria-label=${label}>
    ${entries.map((e) => {
      const item = st.foodItems.get(e.itemId);
      const live = item && !item.deleted ? item : null;
      const opts = optsSummary(live, e.opts);
      const sub = glue([placeName(e.place), proteinText(e.protein), fmtQty(live || e, e.qty), opts].filter(Boolean).join(' · '));
      return html`<li key=${e.id}><button type="button" class="row" onClick=${() => openAmount({ entry: e })}>
        <span class="row__title"><span class="food-time num">${e.time}</span> · ${e.name}</span>
        <span class="num body-value">${kcalText(e.kcal, live?.confidence === 'low')}</span>
        <span class="row__sub">${sub}</span>
      </button></li>`;
    })}
  </ul>`;
}

// ---------------------------------------------------------------- «+ Еда»

// The diary is on once the catalog has something to pick or something was eaten today; before that
// «Питание» stays as it was (the friend without a catalog sees only the «+ Еда» button).
export function diaryOn(date) {
  return liveItems(app.store.state.foodItems).length > 0 || app.store.foodEntries(date).length > 0;
}

export function FoodAddButton() {
  return html`<button type="button" class="food-add" aria-label="Добавить еду" onClick=${() => openPicker()}><${Icon} name="plus" />Еда</button>`;
}

// ---------------------------------------------------------------- the picker

// `date` null: the accounting today at the moment of each tap.
export function openPicker(date = null) {
  openSheet((close) => html`<${Picker} date=${date} onClose=${close} />`);
}

async function openCatalogForm(onSaved) {
  try {
    const { openItemForm } = await import('./catalog.js');
    openItemForm(null, { onSaved });
  } catch (err) {
    fail(err);
  }
}

function Picker({ date, onClose }) {
  const st = app.store.state;
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(() => new Set());
  const [allMore, setAllMore] = useState(false);
  const today = app.store.foodToday();
  const day = date || today;
  const items = liveItems(st.foodItems);
  const now = Date.now();
  const log = st.foodLog;
  const q = query.trim();
  const title = day === today ? 'Еда' : `Еда, ${fmtDay(day)}`;
  const setRow = (s) => html`<${SetRow} key=${`set:${s.key}`} set=${s} date=${date} />`;
  const row = (r, section) => html`<${PickRow} key=${`${section}:${r.item.id}:${r.presetId || ''}`} item=${r.item} presetId=${r.presetId} date=${date} />`;

  let body;
  if (!items.length) {
    body = html`<div class="food-empty">
      <h3>Каталог пуст</h3>
      <p class="muted">Блюда, напитки и домашняя еда с КБЖУ. Добавьте их по одному или загрузите таблицей CSV.</p>
      <div class="btn-stack">
        <button type="button" class="btn btn--primary" onClick=${() => openCatalogForm((item) => item?.name && setQuery(item.name))}>Добавить блюдо</button>
        <button type="button" class="btn" onClick=${() => app.ui.go({ view: { type: 'food-catalog' } })}>Импорт из CSV</button>
      </div>
    </div>`;
  } else if (q) {
    const counts = new Map();
    for (const e of log.values()) if (!e.deleted && e.at > now - 30 * 86400000) counts.set(e.itemId, (counts.get(e.itemId) || 0) + 1);
    const found = searchItems(items, q, { counts });
    const sets = searchSets(st.foodItems, q).map(savedView);
    body = found.length || sets.length
      ? html`<ul class="rows" aria-label="Найдено">${sets.map(setRow)}${found.slice(0, MAX_FOUND).map((r) => row(r, 'found'))}</ul>
          ${found.length > MAX_FOUND ? html`<p class="muted nutr-small">Показаны первые ${MAX_FOUND} из ${found.length} — уточните запрос.</p>` : null}`
      : html`<div class="food-empty">
          <p>Ничего не нашлось.</p>
          <button type="button" class="btn btn--block" onClick=${() => openCatalogForm((item) => item?.name && setQuery(item.name))}>Добавить блюдо</button>
        </div>`;
  } else {
    const more = morePlace(log, items, { now });
    const dayStart = app.store.dayStart();
    const freq = frequent(log, items, { now, limit: 8, boost: gymBoost([...st.sessions.values()], { now, dayStart }) });
    const picked = pickSets(log, st.foodItems, { now, dayStart });
    const sets = [...picked.saved.map(savedView), ...picked.history.map(historyView)];
    const moreRows = more ? (allMore ? more.rows : more.rows.slice(0, MAX_MORE)) : [];
    const toggle = (p) => {
      const next = new Set(open);
      if (next.has(p)) next.delete(p);
      else next.add(p);
      setOpen(next);
    };
    body = html`
      ${more
        ? html`<h3 class="section-title">Ещё из «${placeName(more.place)}»</h3>
            <ul class="rows" aria-label=${`Ещё из «${placeName(more.place)}»`}>${moreRows.map((r) => row(r, 'more'))}</ul>
            ${more.rows.length > MAX_MORE && !allMore
              ? html`<button type="button" class="btn btn--block btn--quiet" onClick=${() => setAllMore(true)}>Показать все (${more.rows.length})</button>`
              : null}`
        : null}
      ${freq.length ? html`<h3 class="section-title">Частое</h3><ul class="rows" aria-label="Частое">${freq.map((r) => row(r, 'freq'))}</ul>` : null}
      <h3 class="section-title">Наборы</h3>
      ${sets.length ? html`<ul class="rows" aria-label="Наборы">${sets.map(setRow)}</ul>` : null}
      <button type="button" class="btn btn--block btn--quiet" onClick=${() => openSet(null, date)}>Собрать набор</button>
      <h3 class="section-title">Все места</h3>
      <ul class="rows" aria-label="Все места">
        ${places(items).map(({ place, count }) => {
          const on = open.has(place);
          const own = on ? items.filter((i) => String(i.place ?? '').trim() === place).sort((a, b) => a.name.localeCompare(b.name, 'ru')).flatMap(rowsOf) : [];
          return html`<li key=${'place:' + place} class="food-place">
            <button type="button" class="row" aria-expanded=${String(on)} onClick=${() => toggle(place)}>
              <span class="row__title">${placeName(place)}</span>
              <span class="food-place__count">${count} <span aria-hidden="true">${on ? '▾' : '▸'}</span></span>
            </button>
            ${on ? html`<ul class="food-place__rows" aria-label=${placeName(place)}>${own.map((r) => row(r, 'place'))}</ul>` : null}
          </li>`;
        })}
      </ul>`;
  }

  return html`<${Sheet} title=${title} onClose=${onClose}>
    <div class="food-picker">
      <div class="food-search">
        <input class="input" type="search" enterkeyhint="search" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"
          aria-label="Поиск еды" placeholder="Блюдо или место" value=${query} onInput=${(e) => { forgetTap(); setQuery(e.currentTarget.value); }} />
      </div>
      ${body}
    </div>
  <//>`;
}

// The double-tap guard: the same row (it may move between sections after a tap), or the same point of
// the screen, where another row may be by then («Ещё из» grows above the list).
let lastTap = null;
const forgetTap = () => (lastTap = null);
function repeatedTap(key, e = null) {
  const t = performance.now();
  const at = e?.detail ? [e.clientX, e.clientY] : null; // a click from the keyboard has no point
  const was = lastTap;
  if (was && t - was.t < DOUBLE_TAP_MS && (was.key === key || (at && was.at && Math.hypot(at[0] - was.at[0], at[1] - was.at[1]) < SAME_POINT_PX))) return true;
  lastTap = { key, t, at };
  return false;
}

// Long press (500 ms without moving more than 10 px) = «…»; the click that ends it is ignored.
function useLongPress(fn) {
  const r = useRef({ timer: null, fired: false });
  const clear = () => {
    clearTimeout(r.current.timer);
    r.current.timer = null;
  };
  const handlers = {
    onPointerDown: (e) => {
      if (e.button) return;
      clear();
      r.current.fired = false;
      r.current.x = e.clientX;
      r.current.y = e.clientY;
      r.current.timer = setTimeout(() => {
        r.current.timer = null;
        r.current.fired = true;
        fn();
      }, LONG_PRESS_MS);
    },
    onPointerMove: (e) => {
      if (r.current.timer && Math.hypot(e.clientX - r.current.x, e.clientY - r.current.y) > 10) clear();
    },
    onPointerUp: clear,
    onPointerCancel: clear,
    onPointerLeave: clear,
    onContextMenu: (e) => e.preventDefault(),
  };
  const consumed = () => {
    if (!r.current.fired) return false;
    r.current.fired = false;
    return true;
  };
  return [handlers, consumed];
}

// A row of the picker: a tap, and «…» or a long press for the sheet with the amounts.
function PickLine({ name, moreLabel, tapKey, onTap, onMore, children }) {
  const [press, longPressed] = useLongPress(onMore);
  const tap = (e) => {
    if (longPressed() || repeatedTap(tapKey, e)) return;
    onTap();
  };
  return html`<li class="food-pick">
    <button type="button" class="row food-pick__main" ...${press} onClick=${tap}>
      <span class="row__title">${name}</span>
      ${children}
    </button>
    <button type="button" class="icon-btn food-pick__more" aria-label=${`${moreLabel}: ${name}`} onClick=${onMore}><${Icon} name="more" /></button>
  </li>`;
}

// What one tap gives: «Столовая · 1 порция · 512 ккал · Б 25».
function portionText(item, presetId) {
  const qty = oneTapQty(item);
  const v = entryValues(item, { qty, opts: presetId ? { choice: choiceOf(item, presetId) } : null });
  return glue([placeName(item.place), fmtQty(item, qty), kcalText(v.kcal, item.confidence === 'low'), proteinText(v.protein)].filter(Boolean).join(' · '));
}

// A dish: tap = one portion (or the configurator when a choice is required), «…» = the amount sheet.
function PickRow({ item, presetId, date }) {
  const config = needsConfig(item) && !presetId;
  const openMore = () => openAmount({ item, presetId, date });
  let sub;
  if (config) {
    const missing = (item.options?.groups || []).filter((g) => g.options.filter((o) => o.default).length < (g.min || 0)).map((g) => g.name);
    sub = `${placeName(item.place)} · выбрать: ${missing.join(', ')}`;
  } else sub = portionText(item, presetId);
  return html`<${PickLine} name=${rowName(item, presetId)} moreLabel="Количество и опции" tapKey=${`${item.id}\u0000${presetId || ''}`}
    onTap=${config ? openMore : () => addDish({ itemId: item.id, presetId, date })} onMore=${openMore}>
    <span class="row__sub">${sub}</span>
  <//>`;
}

function added(entry) {
  app.ui.toast(`Добавлено: ${entry.name}`, { action: { label: 'Отменить', fn: () => app.store.deleteFood(entry.id).catch(fail) }, ms: 5000 });
}

async function addDish(what) {
  try {
    added((await app.store.addFood(what)).entry);
  } catch (err) {
    fail(err);
  }
}

// ---------------------------------------------------------------- sets

// «Котлета, Пюре и ещё 2»
function shortList(rows, max, sep = ', ') {
  const names = rows.slice(0, max).map((r) => rowName(r.item, r.presetId));
  return `${names.join(sep)}${rows.length > max ? ` и ещё${NB}${rows.length - max}` : ''}`;
}

const partsOf = (rows) => rows.map((r) => ({ itemId: r.item.id, qty: r.qty, opts: r.opts }));

// A saved set (savedSets) and one from the diary (setsFromLog) as the picker shows them. The place is
// in the line under the name, so the title of a set from the diary goes without it.
const savedView = ({ item, rows, missing }) => ({ key: item.id, item, name: item.name, place: item.place, parts: partsOf(rows), rows, missing });
const historyView = ({ key, place, parts, rows }) => ({ key, item: null, name: setTitle('', rows), place, parts, rows, missing: [] });

// → whether it was added
async function addSet({ parts, date = null, name }) {
  try {
    const { entries } = await app.store.addFoodSet({ parts, date });
    const ids = entries.map((e) => e.id);
    app.ui.toast(`Добавлено: ${name}`, { action: { label: 'Отменить', fn: () => app.store.deleteFoods(ids).catch(fail) }, ms: 5000 });
    return true;
  } catch (err) {
    fail(err);
    return false;
  }
}

// A set: tap = all its dishes, «…» = its sheet. With a dish gone from the catalog a tap opens the sheet.
function SetRow({ set, date }) {
  const { item, rows, missing, parts } = set;
  const open = () => openSet(set, date);
  const v = partsValues(rows);
  const place = String(set.place ?? '').trim();
  const sub = missing.length
    ? `нет в каталоге: ${missing.length} — откройте набор`
    : [place, `${rows.length} ${plural(rows.length, 'блюдо', 'блюда', 'блюд')}`, kcalText(v.kcal, v.low), proteinText(v.protein)].filter(Boolean).join(' · ');
  const add = () => addSet({ parts, date, name: item ? item.name : shortList(rows, 2, ' + ') });
  return html`<${PickLine} name=${set.name} moreLabel="Состав набора" tapKey=${`set:${set.key}`} onTap=${missing.length ? open : add} onMore=${open}>
    <span class="row__sub">${glue(sub)}</span>
    ${item && rows.length ? html`<span class="row__sub">${shortList(rows, 3)}</span>` : null}
  <//>`;
}

// The sheet of a set: a saved one, one from the diary (nothing is saved until «Сохранить набор») or a
// new one (`set` null).
function openSet(set, date = null) {
  openSheet((close) => html`<${SetSheet} set=${set} date=${date} onClose=${close} />`);
}

const MAX_SET_FOUND = 20;
let partSeq = 0;
// `text`: the amount as typed; null = `qty` as it was (it may have more digits than are shown).
const draftPart = (p) => ({ key: `p${partSeq++}`, itemId: p.itemId, qty: p.qty, opts: p.opts ?? null, text: null });
const draftSig = (d) => JSON.stringify([d.name, d.place, d.parts.map(({ key, ...p }) => p)]);

function SetSheet({ set, date, onClose }) {
  const st = app.store.state;
  const id = set?.item?.id ?? null;
  const [init] = useState(() => ({
    name: set?.item?.name ?? '',
    place: set?.place ?? '',
    // A saved set with all it was saved with, the dishes gone since too.
    parts: (set?.item ? set.item.options?.items || [] : set?.parts || []).map(draftPart),
  }));
  const [d, setD] = useState(init);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const patch = (p) => setD((x) => ({ ...x, ...p }));
  const patchPart = (key, p) => setD((x) => ({ ...x, parts: x.parts.map((y) => (y.key === key ? { ...y, ...p } : y)) }));
  if (id && st.foodItems.get(id)?.deleted !== false) {
    return html`<${Sheet} title="Набор" onClose=${onClose}><p class="muted">Набор удалён.</p><//>`;
  }

  const lines = d.parts.map((p) => {
    const qty = p.text == null ? p.qty : parseNum(p.text);
    const ok = typeof qty === 'number' && qty > 0 && qty <= ITEM_LIMITS.defaultQty;
    const row = resolveParts([{ itemId: p.itemId, qty: ok ? qty : 0, opts: p.opts }], st.foodItems).rows[0] || null;
    return { p, ok, row, item: st.foodItems.get(p.itemId) };
  });
  const rows = lines.map((l) => l.row).filter(Boolean);
  const whole = rows.length === lines.length;
  const amountsOk = lines.every((l) => !l.row || l.ok);
  const values = partsValues(rows);
  const ready = whole && amountsOk && !busy;
  const dirty = draftSig(d) !== draftSig(init);
  const canSave = ready && lines.length >= 2 && !!d.name.trim() && (!id || dirty);
  const composition = setTitle('', rows);

  const add = async () => {
    setBusy(true);
    const name = d.name.trim() || shortList(rows, 2, ' + ');
    if (await addSet({ parts: partsOf(rows), date, name })) onClose();
    else setBusy(false);
  };
  const save = async () => {
    setBusy(true);
    try {
      const rec = await app.store.saveFoodSet({ id, name: d.name.trim(), place: d.place.trim(), parts: partsOf(rows) });
      app.ui.toast(`Набор «${rec.name}» сохранён`);
      onClose();
    } catch (err) {
      fail(err);
      setBusy(false);
    }
  };
  const remove = async () => {
    try {
      const rec = await app.store.setFoodSetDeleted(id, true);
      app.ui.toast(`Удалён набор «${rec.name}»`, { action: { label: 'Вернуть', fn: () => app.store.setFoodSetDeleted(id, false).catch(fail) } });
      onClose();
    } catch (err) {
      fail(err);
    }
  };
  // One more portion of a dish that is already in the set goes to its row.
  const addPart = ({ item, presetId }) => {
    // One guard for the list: the rows move down when a dish is added.
    if (repeatedTap('set-part')) return;
    const opts = presetId ? { choice: choiceOf(item, presetId), preset: presetId } : null;
    const same = lines.find((l) => l.row && l.ok && l.row.item.id === item.id && !optionsChanged(item, { opts: l.row.opts }, opts));
    if (same) patchPart(same.p.key, { qty: Math.round((same.row.qty + oneTapQty(item)) * 1000) / 1000, text: null });
    else patch({ parts: [...d.parts, draftPart({ itemId: item.id, qty: oneTapQty(item), opts })] });
  };

  const q = query.trim();
  const found = q ? searchItems(st.foodItems, q) : [];
  const footer = html`<button type="button" class="btn btn--primary" disabled=${!ready || !lines.length} onClick=${add}>Добавить в дневник</button>
    <button type="button" class="btn" disabled=${!canSave} onClick=${save}>${id ? 'Сохранить' : 'Сохранить набор'}</button>`;
  return html`<${Sheet} title=${id || !set ? (id ? 'Набор' : 'Новый набор') : 'Набор из дневника'} onClose=${onClose} footer=${footer} dirty=${dirty}>
    <div class="food-set">
      <div class="sheet__section">
        <label class="sheet__label" for="food-set-name">Название</label>
        <input id="food-set-name" class="input" maxlength="120" autocomplete="off" placeholder=${composition || 'например, Обед'} value=${d.name}
          onInput=${(e) => patch({ name: e.currentTarget.value })} />
      </div>
      <div class="sheet__section">
        <label class="sheet__label" for="food-set-place">Место, необязательно</label>
        <input id="food-set-place" class="input" maxlength="60" autocomplete="off" value=${d.place} onInput=${(e) => patch({ place: e.currentTarget.value })} />
      </div>
      <div class="sheet__label">Состав</div>
      ${lines.length
        ? html`<ul class="rows" aria-label="Состав">${lines.map((l) => html`<${PartRow} key=${l.p.key} line=${l}
            onText=${(text) => patchPart(l.p.key, { text })} onRemove=${() => patch({ parts: d.parts.filter((p) => p.key !== l.p.key) })} />`)}</ul>`
        : html`<p class="muted nutr-small">Пока пусто. Найдите блюда ниже.</p>`}
      ${amountsOk ? null : html`<p class="warn-line" role="alert">Количество — число больше 0 и не больше 5000.</p>`}
      <div class="sheet__section">
        <label class="sheet__label" for="food-set-search">Добавить блюдо</label>
        <input id="food-set-search" class="input" type="search" enterkeyhint="search" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"
          placeholder="Блюдо или место" value=${query} onInput=${(e) => setQuery(e.currentTarget.value)} />
        ${found.length
          ? html`<ul class="rows food-set__found" aria-label="Найденные блюда">${found.slice(0, MAX_SET_FOUND).map((r) => {
              const config = needsConfig(r.item) && !r.presetId;
              return html`<li key=${`${r.item.id}:${r.presetId || ''}`}><button type="button" class="row" disabled=${config} onClick=${() => addPart(r)}>
                <span class="row__title">${rowName(r.item, r.presetId)}</span>
                <span class="row__sub">${config ? `${placeName(r.item.place)} · сначала сохраните пресет` : portionText(r.item, r.presetId)}</span>
              </button></li>`;
            })}</ul>
            ${found.length > MAX_SET_FOUND ? html`<p class="muted nutr-small">Показаны первые ${MAX_SET_FOUND} из ${found.length} — уточните запрос.</p>` : null}`
          : q ? html`<p class="muted nutr-small">Ничего не нашлось.</p>` : null}
      </div>
      <p class="food-total num" aria-live="polite">${rows.length ? `Итого: ${glue(dayLine({ ...values, approx: values.low }))}` : ''}</p>
      ${id ? html`<button type="button" class="btn btn--block btn--danger food-remove" onClick=${remove}>Удалить набор</button>` : null}
    </div>
  <//>`;
}

// One dish of the set: its amount in ml/g or in portions, what it gives, «убрать».
function PartRow({ line: { p, ok, row, item }, onText, onRemove }) {
  const name = row ? rowName(row.item, row.presetId) : item?.name || p.itemId;
  const unit = row?.item.per === '100' ? UNIT_LABEL[row.item.unit] : 'порц.';
  let sub;
  if (!row) sub = item && !item.deleted ? 'варианты изменились — уберите и добавьте снова' : 'нет в каталоге — уберите из набора';
  else if (ok) {
    const v = partsValues([row]);
    const opts = optsSummary(row.item, row.opts);
    sub = glue([row.item.per === '100' ? '' : fmtQty(row.item, row.qty), kcalText(v.kcal, v.low), proteinText(v.protein), opts].filter(Boolean).join(' · '));
  } else sub = 'укажите количество';
  return html`<li class="food-part">
    <span class="row__title">${name}</span>
    <button type="button" class="icon-btn food-part__remove" aria-label=${`Убрать: ${name}`} onClick=${onRemove}><${Icon} name="close" /></button>
    <span class=${'row__sub' + (row ? '' : ' food-part__gone')}>${sub}</span>
    ${row
      ? html`<label class="food-part__qty"><input class="input num" inputmode="decimal" autocomplete="off" aria-label=${`Количество, ${unit}: ${name}`} aria-invalid=${ok ? null : 'true'}
          value=${p.text ?? fmtNum(p.qty, 2)} onInput=${(e) => onText(e.currentTarget.value)} /><span>${unit}</span></label>`
      : null}
  </li>`;
}

// ---------------------------------------------------------------- the amount sheet

// Add mode: { item, presetId, date }; edit mode: { entry } (its catalog element if it still exists).
export function openAmount({ item = null, presetId = null, date = null, entry = null }) {
  openSheet((close) => html`<${AmountSheet} itemId=${entry ? entry.itemId : item.id} presetId=${presetId} date=${date} entryId=${entry?.id || null} onClose=${close} />`);
}

const groupsOf = (item) => (Array.isArray(item?.options?.groups) ? item.options.groups : []);
const presetsOf = (item) => (Array.isArray(item?.options?.presets) ? item.options.presets : []);
const idsOf = (v) => (v == null || v === '' ? [] : Array.isArray(v) ? v : [v]);
const sameQty = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-9;

// An entry carries no `per`: ml/g of 10 or more are taken as ml/g (as fmtQty does).
function entryAsItem(e) {
  const unit = e.unit || 'portion';
  return { unit, per: (unit === 'ml' || unit === 'g') && Number(e.qty) >= 10 ? '100' : 'portion' };
}

function AmountSheet({ itemId, presetId, date, entryId, onClose }) {
  const st = app.store.state;
  const logged = entryId ? st.foodLog.get(entryId) : null;
  const entry = logged && !logged.deleted ? logged : null;
  const found = st.foodItems.get(itemId);
  const item = found && !found.deleted ? found : null;
  const shape = item || (entry ? entryAsItem(entry) : null);
  const init = useRef(null);
  if (!init.current) {
    if (entry) {
      const o = entry.opts || {};
      const preset = item && o.preset && presetOf(item, o.preset) ? o.preset : null;
      init.current = { qty: entry.qty, own: null, choice: item ? { ...choiceOf(item, preset), ...(o.choice || {}) } : {}, eaten: { ...(o.eaten || {}) }, pct: o.pct ?? 100, preset };
    } else {
      init.current = { qty: oneTapQty(item), own: null, choice: choiceOf(item, presetId), eaten: {}, pct: 100, preset: presetId || null };
    }
  }
  const [s, setS] = useState(init.current);
  const set = (patch) => setS((x) => ({ ...x, ...patch }));
  if (entryId && !entry) {
    return html`<${Sheet} title="Запись" onClose=${onClose}><p class="muted">Запись удалена.</p><//>`;
  }
  if (!entry && !item) {
    return html`<${Sheet} title="Блюдо" onClose=${onClose}><p class="muted">Этого блюда больше нет в каталоге.</p><//>`;
  }
  const title = entry ? entry.name : item.name;
  const per100 = shape.per === '100';
  const unitWord = per100 ? UNIT_LABEL[shape.unit] : 'порций';
  const amounts = quickAmounts(shape, entry ? entry.qty : item ? lastQty(st.foodLog, item.id) : null);
  // A default amount of a drink or a powder outside the usual ones is a chip too.
  if (per100 && !amounts.some((a) => sameQty(a.qty, init.current.qty))) amounts.push({ qty: init.current.qty, label: fmtQty(shape, init.current.qty) });
  if (per100) amounts.sort((a, b) => a.qty - b.qty);
  const ownMode = s.own != null || !amounts.some((a) => sameQty(a.qty, s.qty));
  const qty = s.own != null ? parseNum(s.own) : s.qty;
  const qtyOk = typeof qty === 'number' && Number.isFinite(qty) && qty > 0 && qty <= 10000;
  const groups = groupsOf(item);
  const selected = new Set(groups.flatMap((g) => idsOf(s.choice[g.id]).map((id) => `${g.id}\u0000${id}`)));
  const eatenIds = new Set(groups.flatMap((g) => (g.scale ? [] : g.options.filter((o) => o.eaten && selected.has(`${g.id}\u0000${o.id}`)).map((o) => o.id))));
  const eaten = Object.fromEntries(Object.entries(s.eaten).filter(([id, v]) => eatenIds.has(id) && v < 100));
  const opts = { choice: s.choice, eaten, pct: s.pct };
  // An eaten entry: what «Сохранить» writes (store.updateFood → editEntry), shown before it is pressed.
  // The amount and «съел %» scale what was eaten; other options are priced by the catalog as it is now.
  const sent = !entry ? opts : item ? { ...opts, ...(s.preset ? { preset: s.preset } : {}) } : { ...(entry.opts || {}), pct: s.pct };
  const changed = !!(entry && item && optionsChanged(item, entry, sent));
  // A choice is checked when it is made: an entry left as it was is saved even if its dish changed since.
  const choiceErrors = item ? checkChoice(item, s.choice) : [];
  const errors = !entry || changed ? choiceErrors : [];
  const amount = qtyOk ? qty : 0;
  const values = entry ? editEntry(entry, item, { qty: amount, opts: sent }) : entryValues(item, { qty: amount, opts });
  const repriced = changed && !!recalcEntry(entry, item)?.changed;
  const valid = qtyOk && !errors.length;
  const dirty = JSON.stringify(s) !== JSON.stringify(init.current);

  const pickOne = (g, id) => {
    const cur = idsOf(s.choice[g.id])[0] ?? null;
    set({ choice: { ...s.choice, [g.id]: cur === id && !g.min ? null : id } });
  };
  const toggleMany = (g, id) => {
    const cur = idsOf(s.choice[g.id]);
    set({ choice: { ...s.choice, [g.id]: cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id] } });
  };
  const applyPreset = (p) => {
    if (s.preset === p.id) set({ preset: null });
    else set({ preset: p.id, choice: choiceOf(item, p.id) });
  };

  const submit = async () => {
    try {
      if (entry) {
        await app.store.updateFood(entry.id, { qty, opts: sent });
        app.ui.toast('Сохранено');
      } else {
        const r = await app.store.addFood({ itemId: item.id, qty, opts, presetId: s.preset, date });
        added(r.entry);
      }
      onClose();
    } catch (err) {
      fail(err);
    }
  };
  const remove = async () => {
    try {
      await app.store.deleteFood(entry.id);
      app.ui.toast(`Удалено: ${entry.name}`, { action: { label: 'Вернуть', fn: () => app.store.restoreFood(entry.id).catch(fail) } });
      onClose();
    } catch (err) {
      fail(err);
    }
  };
  const savePreset = (preset = null) =>
    openSheet((close) => html`<${PresetNameSheet} name=${preset?.name || ''} title=${preset ? 'Изменить пресет' : 'Новый пресет'} onClose=${close}
      onSave=${async (name) => {
        const rec = await app.store.savePreset(item.id, { id: preset?.id ?? null, name, choice: s.choice });
        const list = presetsOf(rec);
        const mine = preset ? list.find((p) => p.id === preset.id) : list[list.length - 1];
        if (mine) set({ preset: mine.id });
        app.ui.toast(preset ? `Пресет «${name}» изменён` : `Пресет «${name}» сохранён`);
      }} />`);
  const dropPreset = async () => {
    const p = presetOf(item, s.preset);
    if (!p) return;
    const ok = await confirmSheet({ title: `Удалить пресет «${p.name}»?`, text: 'Записи, уже сделанные с ним, не изменятся.', okLabel: 'Удалить', danger: true });
    if (!ok) return;
    try {
      await app.store.deletePreset(item.id, p.id);
      set({ preset: null });
    } catch (err) {
      fail(err);
    }
  };

  const pctChips = html`<div class="sheet__section">
    <div class="sheet__label">Съел</div>
    <div class="seg" role="group" aria-label="Съел, %">
      ${PCTS.map((p) => html`<button type="button" aria-pressed=${String(s.pct === p)} onClick=${() => set({ pct: p })}>${p}%</button>`)}
    </div>
  </div>`;
  const sauce = item?.kind === 'sauce';
  const presets = presetsOf(item);
  const applied = presetOf(item, s.preset);

  const footer = html`<button type="button" class="btn btn--primary" disabled=${!valid} onClick=${submit}>${entry ? 'Сохранить' : 'Добавить'}</button>`;
  return html`<${Sheet} title=${title} onClose=${onClose} footer=${footer} dirty=${dirty}>
    <div class="food-config">
      ${sauce ? pctChips : null}
      ${presets.length
        ? html`<div class="sheet__section">
            <div class="sheet__label">Пресеты</div>
            <div class="seg" role="group" aria-label="Пресеты">
              ${presets.map((p) => html`<button type="button" aria-pressed=${String(s.preset === p.id)} onClick=${() => applyPreset(p)}>${p.name}</button>`)}
            </div>
          </div>`
        : null}
      <div class="sheet__section">
        <div class="sheet__label">Количество${per100 ? '' : ', порций'}</div>
        <div class="seg" role="group" aria-label="Количество">
          ${amounts.map((a) => html`<button type="button" aria-pressed=${String(!ownMode && sameQty(a.qty, s.qty))} onClick=${() => set({ qty: a.qty, own: null })}>${a.label}</button>`)}
          <button type="button" aria-pressed=${String(ownMode)} onClick=${() => set({ own: s.own ?? (ownMode ? fmtNum(s.qty, 2) : '') })}>Своё</button>
        </div>
        ${ownMode
          ? html`<input class="input food-own" inputmode="decimal" autocomplete="off" aria-label=${`Своё количество, ${unitWord}`}
              placeholder=${per100 ? `например 400 ${unitWord}` : 'порций, например 0,7'} value=${s.own ?? fmtNum(s.qty, 2)} onInput=${(e) => set({ own: e.currentTarget.value })} />`
          : null}
        ${!item ? html`<p class="muted nutr-small">Этого блюда нет в каталоге: меняются только количество и «съел %», КБЖУ пересчитывается от записанного.</p>` : null}
      </div>
      ${groups.map((g) => html`<${GroupPicker} key=${g.id} g=${g} choice=${s.choice} eaten=${s.eaten} onOne=${pickOne} onMany=${toggleMany}
        onEaten=${(id, v) => set({ eaten: { ...s.eaten, [id]: v } })} />`)}
      ${sauce ? null : pctChips}
      <p class="food-total num" aria-live="polite">${glue(dayLine(values))}</p>
      ${repriced ? html`<p class="muted nutr-small food-repriced">Варианты изменены — пересчёт по текущему каталогу</p>` : null}
      ${!qtyOk ? html`<p class="warn-line">Количество — число больше 0 и не больше 10 000.</p>` : null}
      ${errors.length ? html`<p class="warn-line" role="alert">${errors.join('; ')}</p>` : null}
      ${groups.length
        ? html`<div class="btn-row food-presets">
            ${applied
              ? html`<button type="button" class="btn btn--small" onClick=${() => savePreset(applied)} disabled=${!!choiceErrors.length}>Изменить пресет</button>
                  <button type="button" class="btn btn--small btn--danger" onClick=${dropPreset}>Удалить пресет</button>`
              : html`<button type="button" class="btn btn--small" onClick=${() => savePreset()} disabled=${!!choiceErrors.length}>Сохранить как пресет</button>`}
          </div>`
        : null}
      ${entry ? html`<button type="button" class="btn btn--block btn--danger food-remove" onClick=${remove}>Удалить запись</button>` : null}
    </div>
  <//>`;
}

function deltaText(o, g) {
  if (g.scale) return o.factor && o.factor !== 1 ? `×${fmtNum(o.factor, 2)}` : '';
  const k = Number(o.kcal);
  if (!k) return '';
  return `${k > 0 ? '+' : '−'}${fmtNum(Math.abs(k), 0)}`;
}

// One modifier group: 'one' as chips, 'many' as toggles up to `max`; a chosen option that can be
// eaten in part gets «съел %» chips under the group.
function GroupPicker({ g, choice, eaten, onOne, onMany, onEaten }) {
  const ids = idsOf(choice[g.id]);
  const full = g.type === 'many' && g.max != null && ids.length >= g.max;
  const hint = g.type === 'many' ? (g.max != null ? ` · до ${g.max}` : '') : g.min ? '' : ' · можно без';
  const partial = g.scale ? [] : g.options.filter((o) => o.eaten && ids.includes(o.id));
  return html`<div class="sheet__section">
    <div class="sheet__label">${g.name}${hint}</div>
    <div class="seg food-group" role="group" aria-label=${g.name}>
      ${g.options.map((o) => {
        const on = ids.includes(o.id);
        const d = deltaText(o, g);
        return g.type === 'many'
          ? html`<button type="button" class="food-many" aria-pressed=${String(on)} disabled=${!on && full} onClick=${() => onMany(g, o.id)}>${o.name}${d ? html`<small class="food-opt">${d}</small>` : null}</button>`
          : html`<button type="button" aria-pressed=${String(on)} onClick=${() => onOne(g, o.id)}>${o.name}${d ? html`<small class="food-opt">${d}</small>` : null}</button>`;
      })}
    </div>
    ${partial.map((o) => {
      const v = Number(eaten[o.id] ?? 100);
      return html`<div class="food-eaten">
        <span class="food-eaten__name">${o.name}, съел</span>
        <div class="seg" role="group" aria-label=${`${o.name}: съел %`}>
          ${PCTS.map((p) => html`<button type="button" aria-pressed=${String(v === p)} onClick=${() => onEaten(o.id, p)}>${p}%</button>`)}
        </div>
      </div>`;
    })}
  </div>`;
}

function PresetNameSheet({ name: initial, title, onSave, onClose }) {
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const ok = name.trim().length > 0 && name.trim().length <= 60;
  const save = async () => {
    setBusy(true);
    try {
      await onSave(name.trim());
      onClose();
    } catch (err) {
      fail(err);
      setBusy(false);
    }
  };
  const footer = html`<button type="button" class="btn btn--primary" disabled=${!ok || busy} onClick=${save}>Сохранить</button>`;
  return html`<${Sheet} title=${title} onClose=${onClose} footer=${footer}>
    <p class="muted nutr-small">Пресет — выбранные варианты под именем, например «Мой саб». В выборе еды он появится отдельной строкой и добавляется одним касанием.</p>
    <div class="sheet__section">
      <label class="sheet__label" for="food-preset-name">Название</label>
      <input id="food-preset-name" class="input" maxlength="60" autocomplete="off" value=${name} onInput=${(e) => setName(e.currentTarget.value)} />
    </div>
  <//>`;
}

// ---------------------------------------------------------------- one diary day

export function openDiaryDay(date) {
  openSheet((close) => html`<${DiaryDaySheet} date=${date} onClose=${close} />`);
}

function DiaryDaySheet({ date, onClose }) {
  const st = app.store.state;
  const entries = app.store.foodEntries(date);
  const rec = st.nutrition.get(nutritionId(date));
  const day = rec && !rec.deleted ? rec : null;
  const sum = daySum(entries);
  const status = day ? `${STATUS[day.status]} · ${SOURCE[day.source] || day.source}` : 'итога дня нет';
  return html`<${Sheet} title=${`Дневник, ${fmtDay(date)}`} onClose=${onClose}>
    <div class="food-day">
      <p class="food-day__status">${status}</p>
      <p class="food-day__total num">${entries.length ? `В дневнике: ${glue(dayLine(sum))}` : 'В дневнике за этот день записей нет.'}</p>
      ${day && day.source !== 'diary'
        ? html`<div class="food-other" role="status">
            <p>Итог дня — ${SOURCE[day.source] || day.source}: ${glue(dayLine(day))}.</p>
            ${entries.length ? html`<button type="button" class="btn btn--small" onClick=${() => takeDiary(date)}>Взять из дневника</button>` : null}
          </div>`
        : null}
      ${entries.length ? html`<${EntryRows} entries=${entries} label=${`Записи, ${fmtDay(date)}`} />` : null}
      <div class="btn-stack food-day__actions">
        <button type="button" class="btn btn--primary" onClick=${() => openPicker(date)}>+ Еда в этот день</button>
        ${day?.source === 'diary' ? html`<${DayStatusButton} date=${date} status=${day.status} />` : null}
        ${entries.length ? html`<button type="button" class="btn" onClick=${() => recalc(date)}>Пересчитать по каталогу</button>` : null}
        <button type="button" class="btn" onClick=${() => openDay(date)}>Итог дня вручную</button>
      </div>
      <p class="muted nutr-small">Записи хранят КБЖУ на момент записи: правка каталога прошлые дни не меняет, пока не нажать «Пересчитать по каталогу».${day?.source === 'diary' ? ' Итог дня вручную заменит сумму дневника.' : ''}</p>
    </div>
  <//>`;
}

// «Пересчитать по каталогу»: what would change, then the change after a confirmation.
function recalc(date) {
  const st = app.store.state;
  const entries = app.store.foodEntries(date);
  const changes = [];
  let missing = 0;
  const after = entries.map((e) => {
    const r = recalcEntry(e, st.foodItems.get(e.itemId));
    if (!r) missing++;
    if (!r?.changed) return e;
    changes.push({ e, r });
    return { ...e, ...r.after };
  });
  if (!changes.length) {
    app.ui.toast(missing ? 'Всё совпадает с каталогом (кроме блюд, которых в нём больше нет)' : 'Всё совпадает с каталогом');
    return;
  }
  const before = daySum(entries).kcal;
  const then = daySum(after).kcal;
  openSheet((close) => {
    const run = async () => {
      try {
        const { changed } = await app.store.recalcDay(date);
        app.ui.toast(`Пересчитано записей: ${changed}`);
        close();
      } catch (err) {
        fail(err);
      }
    };
    return html`<${Sheet} title="Пересчитать по каталогу" onClose=${close}>
      <ul class="rows food-recalc" aria-label="Что изменится">
        ${changes.map(({ e, r }) => html`<li class="row"><span class="row__title">${e.name}: ${fmtNum(r.before.kcal ?? 0, 0)} → ${kcalText(r.after.kcal)}</span>
          <span></span><span class="row__sub">${glue(dayLine(r.before))} → ${glue(dayLine(r.after))}</span></li>`)}
      </ul>
      <p class="food-recalc__day num">День: ${fmtNum(before ?? 0, 0)} → ${kcalText(then)}</p>
      ${missing ? html`<p class="muted nutr-small">Блюд, которых больше нет в каталоге: ${missing}. Они остаются как были.</p>` : null}
      <div class="btn-row">
        <button type="button" class="btn" onClick=${close}>Отмена</button>
        <button type="button" class="btn btn--primary" onClick=${run}>Пересчитать</button>
      </div>
    <//>`;
  });
}

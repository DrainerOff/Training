// «Дневник еды»: the catalog of dishes, drinks and home food (foodItems, sheet App_FoodCatalog) and
// what was eaten (foodLog, sheet App_FoodLog). Pure functions — no storage, no DOM, no clock: the
// time always comes in through parameters.
//
//  * the catalog: validation of one item, CSV import/export (RFC 4180, «,», «;» or tab), the plan of
//    an import (new / the same / changed);
//  * the configurator: modifier groups (bread, sauces), a size that scales everything, presets
//    («Мой саб»), «съел %» of the whole thing or of one sauce;
//  * an entry: its values (a snapshot), an edit (the snapshot scaled, or made again when other
//    options are chosen), recalculation by the current catalog;
//  * the day: the sum of the diary → a nutrition record (source 'diary') with the same rules as the
//    other sources (lib/nutrition.js), auto-final of past drafts;
//  * search and ranking: «Частое» (by count and time of day), «Ещё из места» (the place eaten at);
//  * sets: things eaten together (from the diary) and saved ones (kind 'set'), «после зала»,
//    «Чем добрать»;
//  * App_FoodInbox: a dish written by ChatGPT → the catalog (apps-script/Code.gs repeats these rules).

import { uid, fmtNum, fmtTime, plural, slugify, isoDate } from './util.js';
import { FIELDS, nutritionId, fnv1a, accountingDate, amountOf } from './nutrition.js';

export const KINDS = ['dish', 'drink', 'snack', 'sauce', 'side', 'home', 'set'];
export const KIND_LABEL = { dish: 'блюдо', drink: 'напиток', snack: 'перекус', sauce: 'соус', side: 'гарнир', home: 'домашнее', set: 'набор' };
export const UNITS = ['portion', 'ml', 'g', 'pcs'];
export const UNIT_LABEL = { portion: 'порц.', ml: 'мл', g: 'г', pcs: 'шт' };
export const SOURCES = ['restaurant', 'chain', 'label', 'estimate', 'chatgpt', 'manual'];
export const SOURCE_LABEL = {
  restaurant: 'ресторан', chain: 'официальная таблица сети', label: 'этикетка', estimate: 'оценка по составу', chatgpt: 'ChatGPT', manual: 'вручную',
};
export const CONFIDENCE = ['high', 'medium', 'low'];
export const CONFIDENCE_LABEL = { high: 'высокая', medium: 'средняя', low: 'низкая' };
export const CSV_COLUMNS = ['id', 'name', 'place', 'kind', 'unit', 'portion', 'per', 'kcal', 'protein', 'fat', 'carbs', 'defaultQty', 'options', 'source', 'confidence', 'note', 'tags', 'archived'];
export const ITEM_LIMITS = { kcal: 5000, protein: 500, fat: 500, carbs: 500, portion: 5000, defaultQty: 5000 };
export const ID_RE = /^[A-Za-z0-9_:\-]{1,80}$/;
export const NO_PLACE = 'Без места';
export const INBOX_ACTION = { create: 'создан', update: 'обновлён', same: 'без изменений' };

const OPT_ID_RE = /^[A-Za-z0-9_\-]{1,40}$/;
const FIELD_LABEL = { kcal: 'калории', protein: 'белки', fat: 'жиры', carbs: 'углеводы', portion: 'порция', defaultQty: 'количество по умолчанию' };
const DAY = 86400000;
const NUMERIC = ['portion', 'kcal', 'protein', 'fat', 'carbs', 'defaultQty'];

// ---------------------------------------------------------------- small helpers

// kcal → integer, macros → 0.1; a tiny nudge so that 45.599999… is 45.6 and 0.15×10 rounds up.
function round(x, digits = 0) {
  const p = 10 ** digits;
  const v = x * p;
  return Math.round(v + (v >= 0 ? 1e-6 : -1e-6)) / p;
}

const listOf = (items) => (items instanceof Map ? [...items.values()] : [...(items || [])]);
const str = (v) => String(v ?? '').trim();
const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const quoteName = (x, i) => (x?.name ? `«${str(x.name)}»` : x?.id ? `«${str(x.id)}»` : `№${i + 1}`);

function yes(raw) {
  if (raw === true || raw === false) return raw;
  return /^(да|yes|true|1|y|в архиве|архив)/.test(str(raw).toLowerCase());
}

// Lower case, «ё» = «е», quotes dropped, any run of other non-letters/digits → one space.
export function normText(s) {
  return String(s ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[«»"']/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

// '12,5' / ' 12.5 ' / 12.5 → 12.5; '' / '-' / null → null; anything else → NaN.
export function parseNum(raw) {
  if (raw == null) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  const s = String(raw).replace(/[\s ]+/g, '');
  if (!s || s === '-' || s === '—' || s === '–') return null;
  if (!/^[-+]?(\d+([.,]\d*)?|[.,]\d+)$/.test(s)) return NaN;
  return Number(s.replace(',', '.'));
}

export function tagsOf(item) {
  return str(item?.tags).split(/[,;]/).map((t) => t.trim()).filter(Boolean);
}

function pickWord(list, labels, raw, dflt) {
  const s = str(raw).toLowerCase();
  if (!s) return dflt;
  if (list.includes(s)) return s;
  return list.find((k) => labels[k] === s) ?? null;
}

const UNIT_ALIAS = {
  portion: 'portion', порция: 'portion', порции: 'portion', порц: 'portion', 'порц.': 'portion',
  ml: 'ml', мл: 'ml', g: 'g', г: 'g', гр: 'g', 'гр.': 'g', pcs: 'pcs', pc: 'pcs', шт: 'pcs', 'шт.': 'pcs',
};
function parseUnit(raw) {
  const s = str(raw).toLowerCase();
  return s ? UNIT_ALIAS[s] ?? null : 'portion';
}

// 'portion' | '100' («100», «100г», «100 мл», «на 100», «на 100 г»); null for anything else.
function parsePer(raw) {
  const s = str(raw).toLowerCase().replace(/\s+/g, ' ');
  if (!s || /^(portion|порция|порц\.?|на порцию)$/.test(s)) return 'portion';
  if (/^(на ?)?100 ?(г|гр|g|мл|ml)?\.?$/.test(s)) return '100';
  return null;
}

// ---------------------------------------------------------------- options (the configurator)

// raw: null / '' / an object / its JSON. → { ok: true, options } (null when empty) | { ok: false, errors }.
// Groups and presets for a dish; { items: [{ itemId, qty, opts }] } for a 'set'.
export function validateOptions(raw, { kind } = {}) {
  if (raw == null || (typeof raw === 'string' && !raw.trim())) return { ok: true, options: null };
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return { ok: false, errors: ['Опции: не JSON'] };
    }
  }
  if (obj == null) return { ok: true, options: null };
  if (!isObj(obj)) return { ok: false, errors: [kind === 'set' ? 'Набор: нужен объект { items }' : 'Опции: нужен объект { groups, presets }'] };
  return kind === 'set' ? validateSet(obj) : validateGroups(obj);
}

function validateSet(obj) {
  const errors = [];
  if (!Array.isArray(obj.items) || !obj.items.length) return { ok: false, errors: ['Набор: нет блюд (items)'] };
  const items = obj.items.map((x, i) => {
    const itemId = str(x?.itemId);
    const qty = parseNum(x?.qty);
    if (!ID_RE.test(itemId)) errors.push(`Набор: позиция ${i + 1}: нет id блюда`);
    if (qty == null || Number.isNaN(qty) || qty <= 0 || qty > ITEM_LIMITS.defaultQty) errors.push(`Набор: позиция ${i + 1}: количество — число больше 0`);
    if (x?.opts != null && !isObj(x.opts)) errors.push(`Набор: позиция ${i + 1}: opts — объект`);
    return { itemId, qty, opts: isObj(x?.opts) ? x.opts : null };
  });
  return errors.length ? { ok: false, errors } : { ok: true, options: { items } };
}

function intOrNull(raw) {
  const v = parseNum(raw);
  return v === null ? null : Number.isInteger(v) && v >= 0 ? v : NaN;
}

function validateGroups(obj) {
  const errors = [];
  const rawGroups = obj.groups ?? [];
  const rawPresets = obj.presets ?? [];
  if (!Array.isArray(rawGroups)) errors.push('Опции: groups — список групп');
  if (!Array.isArray(rawPresets)) errors.push('Опции: presets — список');
  if (errors.length) return { ok: false, errors };
  const groups = [];
  const gIds = new Set();
  rawGroups.forEach((g, gi) => {
    const where = `Опции: группа ${quoteName(g, gi)}`;
    if (!isObj(g)) {
      errors.push(`${where}: нужен объект`);
      return;
    }
    const id = str(g.id);
    const name = str(g.name);
    if (!OPT_ID_RE.test(id)) errors.push(`${where}: id — латиница, цифры, _ и - (до 40)`);
    else if (gIds.has(id)) errors.push(`Опции: две группы с id «${id}»`);
    gIds.add(id);
    if (!name) errors.push(`${where}: нет названия`);
    else if (name.length > 60) errors.push(`${where}: название длиннее 60 символов`);
    const type = g.type == null || g.type === '' ? 'one' : str(g.type).toLowerCase();
    if (type !== 'one' && type !== 'many') errors.push(`${where}: тип one или many`);
    const scale = yes(g.scale ?? false);
    if (scale && type !== 'one') errors.push(`${where}: размер (scale) — только с типом one`);
    let min = intOrNull(g.min);
    let max = intOrNull(g.max);
    if (min === null) min = 0;
    if (max === null) max = type === 'one' ? 1 : null;
    const rangeOk = !(Number.isNaN(min) || Number.isNaN(max) || (max != null && min > max));
    if (!rangeOk) errors.push(`${where}: min и max — целые, 0 ≤ min ≤ max`);
    else if (type === 'one' && max > 1) errors.push(`${where}: для типа one max не больше 1`);
    const rawOpts = Array.isArray(g.options) ? g.options : [];
    if (!rawOpts.length) errors.push(`${where} без вариантов`);
    const oIds = new Set();
    const options = rawOpts.map((o, oi) => {
      const at = `Опции: ${quoteName(g, gi)} → ${quoteName(o, oi)}`;
      const out = { id: str(o?.id), name: str(o?.name) };
      if (!isObj(o)) {
        errors.push(`${at}: нужен объект`);
        return out;
      }
      if (!OPT_ID_RE.test(out.id)) errors.push(`${at}: id — латиница, цифры, _ и - (до 40)`);
      else if (oIds.has(out.id)) errors.push(`${where}: два варианта с id «${out.id}»`);
      oIds.add(out.id);
      if (!out.name) errors.push(`${at}: нет названия`);
      else if (out.name.length > 60) errors.push(`${at}: название длиннее 60 символов`);
      // Values are deltas to the base: a lighter bread or «без сыра» may be negative.
      for (const f of FIELDS) {
        const v = parseNum(o[f]);
        const lim = ITEM_LIMITS[f];
        if (v === null) out[f] = null;
        else if (Number.isNaN(v) || v < -lim || v > lim) errors.push(`${at}: ${FIELD_LABEL[f]}: нужно число от −${lim} до ${lim}`);
        else out[f] = v;
      }
      out.default = yes(o.default ?? false);
      out.eaten = yes(o.eaten ?? false);
      if (scale) {
        const f = parseNum(o.factor);
        if (f == null || Number.isNaN(f) || f <= 0 || f > 10) errors.push(`${at}: множитель (factor) больше 0 и не больше 10`);
        else out.factor = f;
      }
      return out;
    });
    const group = { id, name, type, min: Number.isNaN(min) ? 0 : min, max: Number.isNaN(max) ? null : max, scale, options };
    const defaults = options.filter((o) => o.default).length;
    if (group.max != null && defaults > group.max) errors.push(`${where}: по умолчанию выбрано больше ${group.max}`);
    if (rangeOk && options.length && group.min > options.length) errors.push(`${where}: min больше, чем вариантов`);
    groups.push(group);
  });
  const presets = [];
  if (!errors.length) {
    const pIds = new Set();
    const holder = { options: { groups } };
    const defaults = defaultChoice(holder);
    rawPresets.forEach((p, pi) => {
      const where = `Опции: пресет ${quoteName(p, pi)}`;
      if (!isObj(p)) {
        errors.push(`${where}: нужен объект`);
        return;
      }
      const id = str(p.id);
      const name = str(p.name);
      if (!OPT_ID_RE.test(id)) errors.push(`${where}: id — латиница, цифры, _ и - (до 40)`);
      else if (pIds.has(id)) errors.push(`Опции: два пресета с id «${id}»`);
      pIds.add(id);
      if (!name) errors.push(`${where}: нет названия`);
      else if (name.length > 60) errors.push(`${where}: название длиннее 60 символов`);
      const rawChoice = p.choice ?? {};
      if (!isObj(rawChoice)) {
        errors.push(`${where}: choice — объект`);
        return;
      }
      const choice = {};
      let bad = false;
      for (const [gid, v] of Object.entries(rawChoice)) {
        const g = groups.find((x) => x.id === gid);
        if (!g) {
          errors.push(`${where}: нет группы «${gid}»`);
          bad = true;
          continue;
        }
        const ids = v == null || v === '' ? [] : Array.isArray(v) ? v.map(str) : [str(v)];
        const unknown = ids.find((x) => !g.options.some((o) => o.id === x));
        if (unknown != null) {
          errors.push(`${where}: в группе «${g.name}» нет варианта «${unknown}»`);
          bad = true;
          continue;
        }
        if (g.type === 'one') {
          if (ids.length > 1) {
            errors.push(`${where}: «${g.name}» — только один вариант`);
            bad = true;
            continue;
          }
          choice[gid] = ids[0] ?? null;
        } else choice[gid] = [...new Set(ids)];
      }
      if (!bad) for (const e of checkChoice(holder, { ...defaults, ...choice })) errors.push(`${where}: ${e}`);
      presets.push({ id, name, choice });
    });
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, options: groups.length || presets.length ? { groups, presets } : null };
}

const groupsOf = (item) => (Array.isArray(item?.options?.groups) ? item.options.groups : []);
const presetsOf = (item) => (Array.isArray(item?.options?.presets) ? item.options.presets : []);

// The ids of a choice value that exist in the group, without repeats ('one' → at most one).
function picked(g, v) {
  const raw = v == null || v === '' ? [] : Array.isArray(v) ? v : [v];
  const ids = [...new Set(raw.filter((id) => g.options.some((o) => o.id === id)))];
  return g.type === 'many' ? ids : ids.slice(0, 1);
}

export function defaultChoice(item) {
  const out = {};
  for (const g of groupsOf(item)) {
    const ids = g.options.filter((o) => o.default).map((o) => o.id);
    if (g.type === 'many') out[g.id] = ids;
    else if (ids.length) out[g.id] = ids[0];
  }
  return out;
}

export function presetOf(item, presetId) {
  if (presetId == null) return null;
  return presetsOf(item).find((p) => p.id === presetId) || null;
}

// The preset's choice over the defaults; a group the preset does not name keeps its defaults, an
// explicit null / [] in the preset means «nothing» for that group.
export function choiceOf(item, presetId = null) {
  const out = defaultChoice(item);
  const p = presetOf(item, presetId);
  if (!p) return out;
  for (const g of groupsOf(item)) {
    if (!has(p.choice, g.id)) continue;
    const ids = picked(g, p.choice[g.id]);
    out[g.id] = g.type === 'many' ? ids : ids[0] ?? null;
  }
  return out;
}

// What is wrong with a choice: «Хлеб: выберите 1», «Соусы: не больше 3». A group the choice does
// not name counts with its defaults.
export function checkChoice(item, choice) {
  const errors = [];
  const c = { ...defaultChoice(item), ...(choice || {}) };
  for (const g of groupsOf(item)) {
    const v = c[g.id];
    const raw = v == null || v === '' ? [] : Array.isArray(v) ? v : [v];
    const unknown = raw.find((id) => !g.options.some((o) => o.id === id));
    if (unknown != null) errors.push(`${g.name}: нет варианта «${unknown}»`);
    const n = new Set(raw.filter((id) => g.options.some((o) => o.id === id))).size;
    if (n < g.min) errors.push(`${g.name}: выберите ${g.min === g.max ? '' : 'хотя бы '}${g.min}`);
    else if (g.max != null && n > g.max) errors.push(`${g.name}: не больше ${g.max}`);
  }
  return errors;
}

export function needsConfig(item) {
  return groupsOf(item).some((g) => g.options.filter((o) => o.default).length < (g.min || 0));
}

// [{ g, ids }] for every group: the choice over the defaults.
function selection(item, choice) {
  const c = { ...defaultChoice(item), ...(choice || {}) };
  return groupsOf(item).map((g) => ({ g, ids: picked(g, c[g.id]) }));
}

const pctOf = (v) => {
  const n = parseNum(v);
  return n == null || Number.isNaN(n) ? 100 : Math.min(100, Math.max(0, n));
};

// ---------------------------------------------------------------- an entry

// (base + Σ selected options × eaten%) — each field not below 0 — × size factor × amount × «съел %».
// kcal integer, macros 0.1; a macro is null only when the base and every selected option lack it.
export function entryValues(item, { qty = 1, opts = null } = {}) {
  const sum = {};
  const known = {};
  for (const f of FIELDS) {
    const v = Number(item?.[f]);
    known[f] = item?.[f] != null && Number.isFinite(v);
    sum[f] = known[f] ? v : 0;
  }
  let factor = 1;
  for (const { g, ids } of selection(item, opts?.choice)) {
    for (const id of ids) {
      const o = g.options.find((x) => x.id === id);
      if (g.scale) {
        const k = Number(o.factor);
        if (k > 0) factor *= k;
        continue;
      }
      const eaten = o.eaten ? pctOf(opts?.eaten?.[o.id]) : 100;
      for (const f of FIELDS) {
        if (o[f] == null || !Number.isFinite(Number(o[f]))) continue;
        sum[f] += (Number(o[f]) * eaten) / 100;
        known[f] = true;
      }
    }
  }
  const q = Number(qty ?? 1);
  const m = item?.per === '100' ? q / 100 : q;
  const k = factor * m * (pctOf(opts?.pct) / 100);
  return Object.fromEntries(FIELDS.map((f) => [f, known[f] ? round(Math.max(0, sum[f]) * k, f === 'kcal' ? 0 : 1) : null]));
}

// One tap = one portion: per 'portion' → 1; per '100' → the default amount, the portion or 100.
export function oneTapQty(item) {
  return item?.per === '100' ? Number(item.defaultQty) || Number(item.portion) || 100 : 1;
}

// ½, 1, 1½, 2, ¼, ¾ as signs; anything else as a number with a comma.
function fracText(q) {
  const w = Math.floor(q + 1e-9);
  const f = q - w;
  if (f < 1e-9) return String(w);
  const sign = [[0.25, '¼'], [0.5, '½'], [0.75, '¾']].find(([v]) => Math.abs(f - v) < 1e-9);
  return sign ? `${w || ''}${sign[1]}` : fmtNum(q, 2);
}

export function quickAmounts(item, lastQty = null) {
  const per100 = item?.per === '100';
  const list = per100 && item.unit === 'ml' ? [330, 500, 1000, 1500] : per100 && item.unit === 'g' ? [25, 50, 75, 100] : [0.5, 1, 1.5, 2];
  const label = (q) => (per100 ? fmtQty(item, q) : fracText(q));
  const out = list.map((qty) => ({ qty, label: label(qty) }));
  const last = Number(lastQty);
  if (lastQty != null && last > 0 && !list.some((q) => Math.abs(q - last) < 1e-9)) out.push({ qty: last, label: label(last), last: true });
  return out;
}

// '500 мл', '50 г', '½ порции', '1 порция', '1½ порции', '2 порции', '0,7 порции', '6 шт'. An entry
// carries no `per`: an amount in ml/g of 10 or more is then taken as ml/g, not as portions.
export function fmtQty(x, qty) {
  const q = Number(qty);
  const unit = x?.unit || 'portion';
  const per = x?.per ?? ((unit === 'ml' || unit === 'g') && q >= 10 ? '100' : 'portion');
  if (per === '100') return `${fmtNum(q, 1)} ${UNIT_LABEL[unit] || ''}`.trim();
  if (unit === 'pcs') return `${fmtNum(q * (Number(x?.portion) || 1), 1)} шт`;
  if (Number.isInteger(q)) return `${q} ${plural(q, 'порция', 'порции', 'порций')}`;
  return `${fracText(q)} порции`;
}

// «30 см, Пармезан, Ранч 50%, съел 50%»: the size first, then the groups whose choice differs from
// the defaults (or from the preset when the entry was made from one), sauces eaten in part, «съел».
export function optsSummary(item, opts) {
  const parts = [];
  const pct = pctOf(opts?.pct);
  if (item) {
    const base = selection(item, choiceOf(item, opts?.preset ?? null));
    const now = selection(item, opts?.choice);
    const eatenText = (g, o) => {
      const e = o.eaten && !g.scale ? pctOf(opts?.eaten?.[o.id]) : 100;
      return e < 100 ? `${o.name} ${fmtNum(e, 0)}%` : o.name;
    };
    const shown = new Set();
    const order = [...now.filter((s) => s.g.scale), ...now.filter((s) => !s.g.scale)];
    for (const { g, ids } of order) {
      const was = base.find((s) => s.g.id === g.id)?.ids || [];
      const same = was.length === ids.length && was.every((id) => ids.includes(id));
      if (same) continue;
      if (!ids.length) parts.push(`${g.name}: нет`);
      for (const id of ids) {
        const o = g.options.find((x) => x.id === id);
        parts.push(eatenText(g, o));
        shown.add(`${g.id}\u0000${id}`);
      }
    }
    for (const { g, ids } of now) {
      if (g.scale) continue;
      for (const id of ids) {
        const o = g.options.find((x) => x.id === id);
        if (shown.has(`${g.id}\u0000${id}`) || !o.eaten || pctOf(opts?.eaten?.[o.id]) >= 100) continue;
        parts.push(eatenText(g, o));
      }
    }
  }
  if (pct < 100) parts.push(`съел ${fmtNum(pct, 0)}%`);
  return parts.join(', ');
}

// Drop what says nothing: an empty choice, «съел 100%», sauces eaten whole.
function cleanOpts(o) {
  if (!isObj(o)) return null;
  const out = { ...o };
  if (!isObj(out.choice) || !Object.keys(out.choice).length) delete out.choice;
  const eaten = isObj(out.eaten) ? Object.fromEntries(Object.entries(out.eaten).filter(([, v]) => pctOf(v) < 100)) : {};
  if (Object.keys(eaten).length) out.eaten = eaten;
  else delete out.eaten;
  if (pctOf(out.pct) < 100) out.pct = pctOf(out.pct);
  else delete out.pct;
  if (!out.preset) delete out.preset;
  return Object.keys(out).length ? out : null;
}

// The opts an entry keeps: with a preset its choice under the one made in the sheet, then cleaned.
function entryOpts(item, opts, presetId) {
  const preset = presetOf(item, presetId);
  let o = opts ? { ...opts } : null;
  if (preset) o = { ...(o || {}), choice: { ...choiceOf(item, preset.id), ...(opts?.choice || {}) }, preset: preset.id };
  return cleanOpts(o);
}

// A foodLog record (without updatedAt / deleted): the name, place and values are a snapshot.
export function makeEntry(item, { qty, opts = null, presetId = null, date, at, id } = {}) {
  const preset = presetOf(item, presetId);
  const o = entryOpts(item, opts, presetId);
  const amount = qty ?? oneTapQty(item);
  return {
    id: id || uid('fl'),
    date: date || accountingDate(new Date(at)),
    at,
    time: fmtTime(at),
    itemId: item.id,
    name: preset ? `${item.name} · ${preset.name}` : item.name,
    place: item.place || '',
    unit: item.unit || 'portion',
    qty: amount,
    opts: o,
    ...entryValues(item, { qty: amount, opts: o }),
  };
}

const valuesOfEntry = (e) => Object.fromEntries(FIELDS.map((f) => [f, e?.[f] ?? null]));

// An entry against the current catalog: what it says and what it would say now.
export function recalcEntry(entry, item) {
  if (!item || item.deleted) return null;
  const before = valuesOfEntry(entry);
  const after = entryValues(item, { qty: entry.qty, opts: entry.opts });
  return { before, after, changed: FIELDS.some((f) => before[f] !== after[f]) };
}

// An entry whose catalog item is gone: only the amount and «съел %» can change, and the snapshot is
// scaled by (qty × pct) / (old qty × old pct). The name, place and choice stay. `pct` left out =
// as it was.
export function scaleEntry(entry, { qty = entry?.qty, pct } = {}) {
  const oldPct = pctOf(entry?.opts?.pct);
  const newPct = pct === undefined ? oldPct : pctOf(pct);
  const q = Number(qty);
  const base = Number(entry?.qty) * oldPct;
  const k = base > 0 ? (q * newPct) / base : 1;
  const values = Object.fromEntries(
    FIELDS.map((f) => [f, entry?.[f] == null || !Number.isFinite(Number(entry[f])) ? null : round(Number(entry[f]) * k, f === 'kcal' ? 0 : 1)]),
  );
  return { ...entry, qty: q, opts: cleanOpts({ ...(entry?.opts || {}), pct: newPct }), ...values };
}

// What the options of an entry choose, as the catalog element sees it: per group the chosen ids
// (the choice over the preset's and the defaults) and «съел %» of each chosen option that can be
// eaten in part. The amount and «съел %» of the whole thing are not options.
function configKey(item, opts) {
  const choice = { ...choiceOf(item, opts?.preset ?? null), ...(isObj(opts?.choice) ? opts.choice : {}) };
  return selection(item, choice)
    .map(({ g, ids }) => {
      const sorted = [...ids].sort();
      const eaten = g.scale ? [] : sorted.filter((id) => g.options.find((o) => o.id === id)?.eaten).map((id) => pctOf(opts?.eaten?.[id]));
      return `${g.id}:${sorted.join(',')}:${eaten.join(',')}`;
    })
    .join('|');
}

// Whether `opts` chooses other options than the entry did (a size, a bread, a sauce, how much of a
// sauce was eaten).
export function optionsChanged(item, entry, opts) {
  return configKey(item, entry?.opts) !== configKey(item, opts);
}

// An eaten entry edited in the amount sheet → its next version (without updatedAt / deleted). It stays
// what was eaten: id, date, time, name and place are kept. The amount and «съел %» scale the snapshot
// by (qty × pct) / (old qty × old pct); only other options (optionsChanged) make the values again by
// the current catalog element. Without the element only the amount and «съел %» can change.
export function editEntry(entry, item, { qty = entry?.qty, opts = entry?.opts } = {}) {
  const live = item && !item.deleted ? item : null;
  const keep = { id: entry.id, date: entry.date, at: entry.at, time: entry.time, itemId: entry.itemId, name: entry.name, place: entry.place, unit: entry.unit };
  const pct = opts?.pct ?? 100;
  if (!live) return { ...scaleEntry(entry, { qty, pct }), ...keep };
  if (!optionsChanged(live, entry, opts)) return { ...scaleEntry(entry, { qty, pct }), ...keep, opts: entryOpts(live, opts, opts?.preset || null) };
  return { ...makeEntry(live, { qty, opts, presetId: opts?.preset || null, date: entry.date, at: entry.at, id: entry.id }), ...keep };
}

// ---------------------------------------------------------------- the day

// The sum of live entries: kcal integer, macros 0.1, a field null when no entry has it.
export function daySum(entries) {
  const live = [...(entries || [])].filter((e) => e && !e.deleted);
  const out = {};
  for (const f of FIELDS) {
    const vals = live.map((e) => e[f]).filter((v) => v != null && Number.isFinite(Number(v)));
    out[f] = vals.length ? round(vals.reduce((s, v) => s + Number(v), 0), f === 'kcal' ? 0 : 1) : null;
  }
  out.count = live.length;
  return out;
}

export function diarySig(sum) {
  return FIELDS.map((f) => sum?.[f] ?? '').join('|');
}

const sameSum = (a, b) => FIELDS.every((f) => (a?.[f] ?? null) === (b?.[f] ?? null));
const dayEntries = (entries, date) => [...(entries || [])].filter((e) => e && !e.deleted && e.date === date);

// The values entered by hand that the diary replaced (`prev`, kept by «Взять из дневника») put back
// as the day's record, as «Вернуть мои» does; null when `prev` holds no value.
function handRecord(cur, updatedAt) {
  const p = cur?.prev;
  if (!isObj(p) || !FIELDS.some((f) => p[f] != null || p.ranges?.[f])) return null;
  return {
    ...cur,
    ...Object.fromEntries(FIELDS.map((f) => [f, p[f] ?? null])),
    ranges: p.ranges || null,
    approx: !!p.approx,
    status: p.status || 'draft',
    comment: p.comment || '',
    source: 'manual',
    prev: null,
    updatedAt,
    deleted: false,
  };
}

// The diary of date D against the nutrition record n:D. Another source is never overwritten here —
// a difference is a conflict the owner decides («Взять из дневника» → takeDiary). The last entry of
// a diary day that replaced hand values gone: those values come back ('restore').
// → { action: 'create' | 'update' | 'same' | 'conflict' | 'delete' | 'restore' | 'none', rec, sum }
export function diaryRecord(existing, entries, { date, today, at }) {
  const live = dayEntries(entries, date);
  const sum = daySum(live);
  const values = Object.fromEntries(FIELDS.map((f) => [f, sum[f]]));
  const cur = existing && !existing.deleted ? existing : null;
  const updatedAt = Math.max(at, (existing?.updatedAt || 0) + 1);
  if (cur && cur.source !== 'diary') {
    if (!live.length) return { action: 'none', rec: null, sum };
    return { action: sameSum(cur, sum) ? 'same' : 'conflict', rec: null, sum };
  }
  if (!live.length) {
    if (!cur) return { action: 'none', rec: null, sum };
    const hand = handRecord(cur, updatedAt);
    return hand ? { action: 'restore', rec: hand, sum } : { action: 'delete', rec: { ...cur, deleted: true, updatedAt }, sum };
  }
  if (cur) return sameSum(cur, sum) ? { action: 'same', rec: null, sum } : { action: 'update', rec: { ...cur, ...values, updatedAt }, sum };
  const rec = {
    id: nutritionId(date),
    date,
    ...values,
    ranges: null,
    approx: false,
    status: date < today ? 'final' : 'draft',
    source: 'diary',
    comment: '',
    extRev: existing?.extRev ?? null,
    prev: null,
    updatedAt,
    deleted: false,
  };
  return { action: 'create', rec, sum };
}

const VALUE_KEYS = [...FIELDS, 'ranges', 'approx', 'status', 'comment', 'source'];
const valuesOf = (r) => Object.fromEntries([...VALUE_KEYS, 'updatedAt'].map((k) => [k, r[k] ?? null]));

// «Взять из дневника»: the diary replaces another source; values entered by hand go to `prev`
// («Вернуть»). A diary day is a draft while it goes and final once over (a past accounting day with
// entries, as the auto-final would make it), whatever the replaced record was.
export function takeDiary(existing, entries, { date, today, at }) {
  const sum = daySum(dayEntries(entries, date));
  const cur = existing && !existing.deleted ? existing : null;
  return {
    id: nutritionId(date),
    date,
    ...Object.fromEntries(FIELDS.map((f) => [f, sum[f]])),
    ranges: null,
    approx: false,
    status: date < today ? 'final' : 'draft',
    source: 'diary',
    comment: '',
    extRev: existing?.extRev ?? null,
    prev: cur ? (cur.source === 'manual' ? valuesOf(cur) : cur.prev || null) : null,
    updatedAt: Math.max(at, (existing?.updatedAt || 0) + 1),
    deleted: false,
  };
}

// Auto-final: diary drafts of past accounting days not closed yet (after `through`, the last day
// already handled — a day reopened by hand stays open).
export function daysToClose(records, { today, through = null }) {
  return listOf(records)
    .filter((r) => r && !r.deleted && r.source === 'diary' && r.status === 'draft' && r.date < today && (through == null || r.date > through))
    .sort((a, b) => a.date.localeCompare(b.date));
}

// ---------------------------------------------------------------- lists, search, ranking

export function liveItems(items) {
  return listOf(items).filter((i) => i && !i.deleted && !i.archived && i.kind !== 'set');
}

// The item itself and one row per preset.
export function rowsOf(item) {
  return [{ item, presetId: null }, ...presetsOf(item).map((p) => ({ item, presetId: p.id }))];
}

const rowName = (r) => {
  const p = presetOf(r.item, r.presetId);
  return p ? `${r.item.name} · ${p.name}` : r.item.name;
};
const rowKey = (itemId, presetId) => `${itemId}\u0000${presetId || ''}`;
// The preset of a log entry, if the item still has it.
const presetKey = (item, e) => (e?.opts?.preset && presetOf(item, e.opts.preset) ? e.opts.preset : null);

export function places(items) {
  const m = new Map();
  for (const i of liveItems(items)) {
    const p = str(i.place);
    m.set(p, (m.get(p) || 0) + 1);
  }
  return [...m]
    .map(([place, count]) => ({ place, count }))
    .sort((a, b) => (a.place === '') - (b.place === '') || a.place.localeCompare(b.place, 'ru'));
}

// Every query word is a part of the name + place (+ the preset name for a preset row).
export function searchItems(items, query, { counts = null } = {}) {
  const words = normText(query).split(' ').filter(Boolean);
  if (!words.length) return [];
  const out = [];
  for (const item of liveItems(items)) {
    for (const row of rowsOf(item)) {
      const p = presetOf(item, row.presetId);
      const hay = normText(`${item.name} ${item.place || ''}${p ? ' ' + p.name : ''}`);
      if (words.every((w) => hay.includes(w))) out.push(row);
    }
  }
  const first = (r) => (normText(r.item.name).startsWith(words[0]) ? 0 : 1);
  const count = (r) => counts?.get(r.item.id) || 0;
  return out.sort(
    (a, b) => first(a) - first(b) || count(b) - count(a) || rowName(a).localeCompare(rowName(b), 'ru') || str(a.item.place).localeCompare(str(b.item.place), 'ru'),
  );
}

const hourOf = (ms) => {
  const d = new Date(ms);
  return d.getHours() + d.getMinutes() / 60;
};

// How much something eaten at `at` counts now: near this time of day up to three times
// (1 + 2 × closeness within 3 hours).
function timeScore(at, now) {
  const diff = Math.abs(hourOf(at) - hourOf(now));
  const d = Math.min(diff, 24 - diff);
  return 1 + 2 * Math.max(0, 1 - d / 3);
}

// The catalog rows (an element or its preset) eaten in the last `days` days, in no order.
function eatenRows(log, items, { now, days }) {
  const byId = new Map(liveItems(items).map((i) => [i.id, i]));
  const rows = new Map();
  for (const e of listOf(log)) {
    if (!e || e.deleted || e.at > now || e.at < now - days * DAY) continue;
    const item = byId.get(e.itemId);
    if (!item) continue;
    const presetId = presetKey(item, e);
    const key = rowKey(item.id, presetId);
    let r = rows.get(key);
    if (!r) rows.set(key, (r = { item, presetId, count: 0, score: 0, last: 0 }));
    r.count++;
    r.score += timeScore(e.at, now);
    r.last = Math.max(r.last, e.at);
  }
  return [...rows.values()];
}

// «Частое»: the rows eaten in the last `days` days by timeScore. A boosted element goes before the
// others however often they were eaten.
export function frequent(log, items, { now, limit = 8, days = 30, boost = null } = {}) {
  const out = eatenRows(log, items, { now, days }).map((r) => {
    const raw = boost ? Number(boost(r.item)) : 1;
    const b = Number.isFinite(raw) ? raw : 1;
    return { ...r, b, score: r.score * b };
  });
  out.sort((a, b) => b.b - a.b || b.score - a.score || b.count - a.count || b.last - a.last);
  return out.slice(0, limit).map(({ item, presetId, count, score }) => ({ item, presetId, count, score }));
}

// «Ещё из <места>»: something from a place was logged in the last `windowMin` minutes → the rest of
// that place's menu, the most eaten first.
export function morePlace(log, items, { now, windowMin = 90, days = 30 } = {}) {
  const live = liveItems(items);
  const entries = listOf(log).filter((e) => e && !e.deleted && e.at <= now);
  const recent = entries.filter((e) => e.at >= now - windowMin * 60000 && normText(e.place)).sort((a, b) => b.at - a.at);
  for (const e of recent) {
    const key = normText(e.place);
    const own = live.filter((i) => normText(i.place) === key);
    if (!own.length) continue;
    const byId = new Map(own.map((i) => [i.id, i]));
    const counts = new Map();
    for (const x of entries) {
      if (x.at < now - days * DAY || !byId.has(x.itemId)) continue;
      const k = rowKey(x.itemId, presetKey(byId.get(x.itemId), x));
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    const rows = own.flatMap(rowsOf).map((r) => ({ ...r, count: counts.get(rowKey(r.item.id, r.presetId)) || 0 }));
    rows.sort((a, b) => b.count - a.count || rowName(a).localeCompare(rowName(b), 'ru'));
    return { place: own[0].place, rows };
  }
  return null;
}

export function lastQty(log, itemId) {
  let best = null;
  for (const e of listOf(log)) if (e && !e.deleted && e.itemId === itemId && (!best || e.at > best.at)) best = e;
  return best ? best.qty : null;
}

const slug40 = (name) => slugify(name).replace(/-/g, '_').slice(0, 40);

// An id for an item made in the app: 'u_' + the name in Latin letters, _2, _3… when taken.
export function manualId(name, taken = new Set()) {
  const base = `u_${slug40(name)}`;
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}_${n}`)) n++;
  return `${base}_${n}`;
}

// ---------------------------------------------------------------- sets: things eaten together

// A saved set is a catalog element of kind 'set' with options { items: [part] }; a part is
// { itemId, qty, opts } with opts { choice?, preset? } or null: whole portions, without «съел %».
// The diary never holds a set: one tap writes an ordinary entry per part.

const MIN_SET_PARTS = 2;
const MAX_SET_PARTS = 10;

// Parts against the current catalog → { rows: [{ item, presetId, qty, opts }], missing: [itemId] }.
// Missing: gone from the catalog, a set itself, or its choice no longer fits the options. An archived
// element can still be eaten.
export function resolveParts(parts, items) {
  const byId = items instanceof Map ? items : new Map(listOf(items).map((i) => [i.id, i]));
  const rows = [];
  const missing = [];
  for (const p of parts || []) {
    const item = byId.get(p.itemId);
    const live = item && !item.deleted && item.kind !== 'set';
    const presetId = live ? presetKey(item, p) : null;
    const opts = live ? entryOpts(item, { choice: p.opts?.choice }, presetId) : null;
    if (!live || checkChoice(item, opts?.choice).length) missing.push(p.itemId);
    else rows.push({ item, presetId, qty: Number(p.qty ?? oneTapQty(item)), opts });
  }
  return { rows, missing };
}

// What the rows give together: { kcal, protein, fat, carbs, count, low } (low: some part is a rough
// estimate).
export function partsValues(rows) {
  return { ...daySum(rows.map((r) => entryValues(r.item, r))), low: rows.some((r) => r.item.confidence === 'low') };
}

const partsOf = (rows) => rows.map((r) => ({ itemId: r.item.id, qty: r.qty, opts: r.opts }));
const partKey = (r) => `${r.item.id}\u0000${configKey(r.item, r.opts)}`;
// The same dishes with the same options, whatever the amounts and the order.
const partsKey = (rows) => JSON.stringify([...new Set(rows.map(partKey))].sort());

// The same dish twice in one meal is one row with both amounts.
function mergeRows(rows) {
  const out = new Map();
  for (const r of rows) {
    const k = partKey(r);
    const was = out.get(k);
    out.set(k, was ? { ...was, qty: round(was.qty + r.qty, 3) } : r);
  }
  return [...out.values()];
}

// Meals of the diary: entries of one date and place within `windowMin` minutes of the first one.
// Equal meals (partsKey + place) are one group; amounts and order come from the latest. A meal with a
// dish archived since is marked: it counts for the saved set, but is not offered from the diary.
function mealGroups(log, items, { now, days = 60, windowMin = 30, dayStart = 7 }) {
  const from = now - days * DAY;
  const byId = new Map(listOf(items).filter(Boolean).map((i) => [i.id, i]));
  const byPlace = new Map();
  for (const e of listOf(log)) {
    // One more day is read, so that a meal on the edge is seen whole and then left out whole.
    if (!e || e.deleted || e.at > now || e.at < from - DAY) continue;
    const place = normText(e.place);
    // A day filled in later was typed in a minute: its times say nothing about meals.
    if (!place || e.date !== accountingDate(new Date(e.at), dayStart)) continue;
    const k = `${e.date}|${place}`;
    if (!byPlace.has(k)) byPlace.set(k, []);
    byPlace.get(k).push(e);
  }
  const meals = [];
  for (const list of byPlace.values()) {
    let meal = null;
    for (const e of list.sort((a, b) => a.at - b.at)) {
      if (!meal || e.at > meal[0].at + windowMin * 60000) meals.push((meal = []));
      meal.push(e);
    }
  }
  const groups = new Map();
  for (const meal of meals.sort((a, b) => a[0].at - b[0].at)) {
    if (meal[0].at < from) continue;
    const resolved = resolveParts(meal, byId);
    if (resolved.missing.length) continue;
    const rows = mergeRows(resolved.rows);
    if (rows.length < MIN_SET_PARTS || rows.length > MAX_SET_PARTS) continue;
    const same = partsKey(rows);
    const key = `${normText(meal[0].place)}|${same}`;
    const last = meal[meal.length - 1];
    const was = groups.get(key);
    groups.set(key, {
      key, same, place: str(last.place), parts: partsOf(rows), rows, last: last.at,
      count: (was?.count || 0) + 1, score: (was?.score || 0) + timeScore(meal[0].at, now), archived: rows.some((r) => r.item.archived),
    });
  }
  return [...groups.values()].sort((a, b) => b.score - a.score || b.count - a.count || b.last - a.last);
}

const publicGroup = ({ same, archived, ...g }) => g;

// Sets offered from the diary: [{ key, place, parts, rows, count, score, last }]; once is enough.
export function setsFromLog(log, items, { limit = 5, ...opts } = {}) {
  return mealGroups(log, items, opts).filter((g) => !g.archived).slice(0, limit).map(publicGroup);
}

// Saved sets with how often the same parts were eaten together, at any place. A set with a missing
// part matches nothing: what is left of it is another meal.
function savedGroups(items, groups) {
  return listOf(items)
    .filter((i) => i && !i.deleted && !i.archived && i.kind === 'set')
    .map((item) => {
      const { rows, missing } = resolveParts(item.options?.items, items);
      const same = missing.length ? null : partsKey(rows);
      const eaten = groups.filter((g) => g.same === same);
      const sum = (f) => eaten.reduce((s, g) => s + g[f], 0);
      return { item, rows, missing, count: sum('count'), score: sum('score'), last: Math.max(0, ...eaten.map((g) => g.last)), same };
    })
    .sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name, 'ru'));
}

const publicSaved = ({ same, last, ...s }) => s;

// [{ item, rows, missing, count, score }]
export function savedSets(items, log, { now, days = 60, dayStart = 7 } = {}) {
  return savedGroups(items, mealGroups(log, items, { now, days, dayStart })).map(publicSaved);
}

function savedAndHistory(log, items, opts) {
  const groups = mealGroups(log, items, opts);
  const saved = savedGroups(items, groups);
  const known = new Set(saved.map((s) => s.same));
  return { saved, history: groups.filter((g) => !g.archived && !known.has(g.same)) };
}

// The saved sets, and those of the diary that are not saved yet.
export function pickSets(log, items, { limit = 5, ...opts } = {}) {
  const { saved, history } = savedAndHistory(log, items, opts);
  return { saved: saved.map(publicSaved), history: history.slice(0, limit).map(publicGroup) };
}

// Saved sets with every query word in the name + place, as savedSets gives them (count and score 0).
export function searchSets(items, query) {
  const words = normText(query).split(' ').filter(Boolean);
  if (!words.length) return [];
  return savedGroups(items, []).map(publicSaved).filter(({ item }) => {
    const hay = normText(`${item.name} ${item.place || ''}`);
    return words.every((w) => hay.includes(w));
  });
}

// «Лаврушка: Котлета по-киевски + Картофельное пюре».
export function setTitle(place, rows) {
  const list = rows.map(rowName).join(' + ');
  return str(place) ? `${str(place)}: ${list}` : list;
}

// The input of normalizeItem for a saved set. Its values are the sum at this moment, for the sheet;
// the app always counts by the current elements. Missing parts are left out: the caller checks them.
export function makeSet({ name, place, parts }, items) {
  const { rows } = resolveParts(parts, items);
  const { count, low, ...values } = partsValues(rows);
  return {
    name, place, kind: 'set', unit: 'portion', per: 'portion', ...values,
    options: { items: partsOf(rows) }, source: 'manual', confidence: low ? 'low' : 'medium',
  };
}

// ---------------------------------------------------------------- after the gym, «Чем добрать»

// A workout finished at most `hours` ago, on this accounting day. An imported old workout is
// «finished» when it was imported: its date gives it away.
export function afterGym(sessions, { now, dayStart = 7, hours = 3 } = {}) {
  const today = accountingDate(new Date(now), dayStart);
  return listOf(sessions).some((s) => {
    if (!s || s.deleted || s.status !== 'done' || !s.finishedAt) return false;
    if (s.finishedAt > now || now > s.finishedAt + hours * 3600000) return false;
    if (accountingDate(new Date(s.finishedAt), dayStart) !== today) return false;
    return s.date === isoDate(new Date(s.finishedAt)) || (!!s.startedAt && s.date === isoDate(new Date(s.startedAt)));
  });
}

const GYM_TAG = normText('после зала');

// The `boost` of frequent after a workout: elements tagged «после зала» go first; null otherwise.
export function gymBoost(sessions, opts) {
  if (!afterGym(sessions, opts)) return null;
  return (item) => (tagsOf(item).some((t) => normText(t) === GYM_TAG) ? 100 : 1);
}

const TOP_UP_HOUR = 18;
const GAP_SHARE = 0.2;
const CLOSE_SHARE = 0.8;
// 157 − 125.6 is 31.400000000000006: without this a share met exactly would miss its border.
const EPS = 1e-6;

// «Чем добрать»: in the evening of an open day, what already eaten things would close the gap to the
// lower bound of the goal (protein first, else kcal) without going over the upper kcal bound.
// → null | { gap: { protein?, kcal? }, options: [{ row, set, title, place, values, count }] }:
// `row` { item, presetId } or `set` { item (null: from the diary), parts, rows }; `values` as partsValues.
export function topUp({ day, targets, log, items, now, dayStart = 7, days = 90, limit = 3 }) {
  const hour = new Date(now).getHours();
  if (hour < TOP_UP_HOUR && hour >= dayStart) return null;
  if (!day || day.deleted || day.status === 'final' || !targets) return null;
  const eaten = (f) => amountOf(day, f)?.value ?? null;
  const lack = {};
  for (const f of ['protein', 'kcal']) {
    const lo = targets[f]?.[0];
    if (lo > 0 && eaten(f) != null && lo - eaten(f) > GAP_SHARE * lo + EPS) lack[f] = lo - eaten(f);
  }
  const field = ['protein', 'kcal'].find((f) => lack[f]);
  if (!field) return null;
  const maxKcal = targets.kcal?.[1] ?? null;
  const fits = (v) => (v[field] ?? 0) >= CLOSE_SHARE * lack[field] - EPS && (maxKcal == null || eaten('kcal') + (v.kcal ?? 0) <= maxKcal);

  const found = [];
  for (const { item, presetId, count, last } of eatenRows(log, items, { now, days })) {
    if (needsConfig(item) && !presetId) continue;
    const row = { item, presetId };
    const values = partsValues([{ item, qty: oneTapQty(item), opts: presetId ? { choice: choiceOf(item, presetId) } : null }]);
    found.push({ row, set: null, title: rowName(row), place: str(item.place), values, count, last });
  }
  const { saved, history } = savedAndHistory(log, items, { now, days, dayStart });
  for (const { item, rows, count, last } of saved) {
    if (!count) continue;
    found.push({ row: null, set: { item, parts: partsOf(rows), rows }, title: item.name, place: str(item.place), values: partsValues(rows), count, last });
  }
  for (const { place, parts, rows, count, last } of history) {
    found.push({ row: null, set: { item: null, parts, rows }, title: setTitle('', rows), place, values: partsValues(rows), count, last });
  }
  const options = found
    .filter((o) => fits(o.values))
    .sort((a, b) => b.count - a.count || b.last - a.last || a.title.localeCompare(b.title, 'ru'))
    .slice(0, limit)
    .map(({ last, ...o }) => o);
  if (!options.length) return null;
  return { gap: Object.fromEntries(Object.entries(lack).map(([f, v]) => [f, Math.round(v)])), options };
}

// ---------------------------------------------------------------- the catalog: one item, CSV

// A CSV row or a form → a catalog item (without updatedAt / deleted) or Russian errors per field.
export function normalizeItem(input, { requireId = true } = {}) {
  const errors = [];
  const id = str(input?.id);
  if (id ? !ID_RE.test(id) : requireId) errors.push('id: латиница, цифры, «_», «:» или «-», до 80 знаков');
  const name = str(input?.name);
  if (!name) errors.push('название: обязательно');
  else if (name.length > 120) errors.push('название: не длиннее 120 символов');
  const place = str(input?.place);
  if (place.length > 60) errors.push('место: не длиннее 60 символов');
  const kind = pickWord(KINDS, KIND_LABEL, input?.kind, 'dish');
  if (!kind) errors.push(`тип: ${KINDS.join(', ')}`);
  const unit = parseUnit(input?.unit);
  if (!unit) errors.push('единица: portion, ml, g или pcs');
  const per = parsePer(input?.per);
  if (!per) errors.push('на: portion или 100');
  else if (per === '100' && unit && unit !== 'ml' && unit !== 'g') errors.push('на 100: только для единиц ml или g');
  const nums = {};
  for (const f of NUMERIC) {
    const v = parseNum(input?.[f]);
    nums[f] = null;
    if (v === null) {
      if (f === 'kcal') errors.push('калории: нет значения');
    } else if (Number.isNaN(v) || v < 0 || v > ITEM_LIMITS[f]) errors.push(`${FIELD_LABEL[f]}: нужно число 0–${ITEM_LIMITS[f]}`);
    else nums[f] = v;
  }
  const opt = validateOptions(input?.options, { kind: kind || 'dish' });
  if (!opt.ok) errors.push(...opt.errors);
  else if (kind === 'set' && !opt.options) errors.push('Набор: нет блюд (items)');
  const source = pickWord(SOURCES, SOURCE_LABEL, input?.source, 'manual');
  if (!source) errors.push(`источник: ${SOURCES.join(', ')}`);
  const confidence = pickWord(CONFIDENCE, CONFIDENCE_LABEL, input?.confidence, 'medium');
  if (!confidence) errors.push('точность: high, medium или low');
  const note = str(input?.note);
  if (note.length > 300) errors.push('заметка: не длиннее 300 символов');
  const tags = str(input?.tags);
  if (tags.length > 200) errors.push('теги: не длиннее 200 символов');
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    item: {
      id, name, place, kind, unit, portion: nums.portion, per, kcal: nums.kcal, protein: nums.protein, fat: nums.fat, carbs: nums.carbs,
      defaultQty: nums.defaultQty, options: opt.options, source, confidence, note, tags, archived: yes(input?.archived),
    },
  };
}

// The separator of the header line (outside quotes): the most frequent of «,», «;», tab; «,» on a tie.
function detectSep(s) {
  const n = { ',': 0, ';': 0, '\t': 0 };
  let q = false;
  for (const ch of s) {
    if (ch === '"') q = !q;
    else if (!q && ch === '\n') break;
    else if (!q && ch in n) n[ch]++;
  }
  return [';', '\t'].reduce((best, c) => (n[c] > n[best] ? c : best), ',');
}

// RFC 4180: quoted cells with "" inside, separators and line breaks in quotes, CRLF or LF, a BOM.
// `line` is where the record starts (1-based); empty records are skipped.
export function parseCsv(text) {
  let s = String(text ?? '');
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  s = s.replace(/\r\n?/g, '\n');
  const sep = detectSep(s);
  const rows = [];
  let cells = [];
  let cell = '';
  let inQuotes = false;
  let quoted = false;
  let line = 1;
  let start = 1;
  const endCell = () => {
    cells.push(cell);
    cell = '';
    quoted = false;
  };
  const endRow = () => {
    endCell();
    if (cells.some((c) => c.trim() !== '')) rows.push({ line: start, cells });
    cells = [];
  };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          cell += '"';
          i++;
        } else inQuotes = false;
      } else {
        if (ch === '\n') line++;
        cell += ch;
      }
    } else if (ch === '"' && !quoted && !cell.trim()) {
      inQuotes = true;
      quoted = true;
      cell = '';
    } else if (ch === sep) endCell();
    else if (ch === '\n') {
      endRow();
      line++;
      start = line;
    } else cell += ch;
  }
  if (cell !== '' || cells.length || quoted) endRow();
  return { rows };
}

const HEADER_ALIAS = {
  protein_g: 'protein', fat_g: 'fat', carbs_g: 'carbs', default_qty: 'defaultQty', 'default qty': 'defaultQty',
  ...Object.fromEntries(CSV_COLUMNS.map((c) => [c.toLowerCase(), c])),
};

// The catalog from a CSV file: { rows: [{ line, item }], errors: [{ line, errors }] }.
export function parseCatalogCsv(text) {
  const { rows } = parseCsv(text);
  if (!rows.length) return { rows: [], errors: [{ line: 1, errors: ['файл пустой'] }] };
  const [head, ...body] = rows;
  const keys = head.cells.map((h) => HEADER_ALIAS[str(h).toLowerCase().replace(/\s+/g, ' ')] || null);
  const missing = ['id', 'name', 'kcal'].filter((k) => !keys.includes(k));
  if (missing.length) return { rows: [], errors: [{ line: head.line, errors: [`в первой строке нет столбцов: ${missing.join(', ')}`] }] };
  const out = [];
  const errors = [];
  const seen = new Set();
  for (const r of body) {
    const fields = {};
    keys.forEach((k, j) => {
      if (k && !has(fields, k)) fields[k] = r.cells[j] ?? '';
    });
    const n = normalizeItem(fields);
    const id = str(fields.id);
    const errs = n.ok ? [] : [...n.errors];
    if (id && seen.has(id)) errs.push(`id ${id} уже есть выше в файле`);
    if (id) seen.add(id);
    if (errs.length) errors.push({ line: r.line, errors: errs });
    else out.push({ line: r.line, item: n.item });
  }
  return { rows: out, errors };
}

const csvCell = (v) => {
  const s = String(v ?? '');
  return /[",;\t\r\n]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s;
};

function csvValue(item, col) {
  const v = item?.[col];
  if (col === 'options') return v ? JSON.stringify(v) : '';
  if (col === 'archived') return v ? 'да' : '';
  return v ?? '';
}

// The catalog as CSV (BOM, CRLF, a header of CSV_COLUMNS; options as JSON, archived «да»/empty).
export function catalogToCsv(items) {
  const lines = [CSV_COLUMNS.join(',')];
  for (const it of listOf(items)) if (it && !it.deleted) lines.push(CSV_COLUMNS.map((c) => csvCell(csvValue(it, c))).join(','));
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

// JSON with sorted keys: the same options written in another order are the same.
function canon(v) {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (isObj(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

function optionsKey(o, kind) {
  const v = validateOptions(o, { kind });
  return canon((v.ok ? v.options : o) ?? null);
}

// The CSV fields where `b` (incoming) differs from `a` (current).
export function itemDiff(a, b) {
  return CSV_COLUMNS.filter((f) => {
    if (NUMERIC.includes(f)) {
      const x = parseNum(a?.[f]);
      const y = parseNum(b?.[f]);
      return !(x === y || (Number.isNaN(x) && Number.isNaN(y)));
    }
    if (f === 'archived') return yes(a?.archived) !== yes(b?.archived);
    if (f === 'options') return optionsKey(a?.options, a?.kind) !== optionsKey(b?.options, b?.kind);
    return str(a?.[f]) !== str(b?.[f]);
  });
}

// Presets are made in the app: an incoming element (a row of a catalog file) keeps the presets of the
// element it replaces that the file does not name (by id) and that still fit the file's groups, after
// its own. Without groups, or a set, it stays as it is.
export function withKeptPresets(current, incoming) {
  if (!current || current.deleted || !incoming || incoming.kind === 'set') return incoming;
  const groups = groupsOf(incoming);
  if (!groups.length) return incoming;
  const own = presetsOf(incoming);
  const ids = new Set(own.map((p) => p.id));
  const kept = presetsOf(current).filter((p) => !ids.has(p.id) && validateOptions({ groups, presets: [p] }).ok);
  if (!kept.length) return incoming;
  const v = validateOptions({ groups, presets: [...own, ...kept] });
  return v.ok ? { ...incoming, options: v.options } : incoming;
}

// The catalog file against what is there: new (or deleted) / the same / changed (with the fields).
// A changed row carries what would be written: the file's element with the presets made in the app.
export function planCatalogImport(parsed, existing = new Map()) {
  const add = [];
  const same = [];
  const changed = [];
  for (const row of parsed.rows) {
    const cur = existing.get(row.item.id);
    if (!cur || cur.deleted) add.push(row);
    else {
      const item = withKeptPresets(cur, row.item);
      const fields = itemDiff(cur, item);
      if (fields.length) changed.push({ line: row.line, item, current: cur, fields });
      else same.push(row);
    }
  }
  return { add, same, changed, errors: [...(parsed.errors || [])] };
}

// ---------------------------------------------------------------- App_FoodInbox (ChatGPT → catalog)

// 'h_' + the name in Latin letters (≤ 40) + '_' + 6 hex of the name and place: the same dish from
// the same place always gets the same id.
export function inboxId(name, place) {
  return `h_${slug40(name)}_${fnv1a(`${normText(name)}|${normText(place)}`).slice(0, 6)}`;
}

// One inbox row (strings as ChatGPT wrote them) → the values of a catalog item, or the reasons it is
// refused («отклонён: » + errors.join('; ') is the caller's).
export function normalizeFoodInbox(input) {
  const errors = [];
  const name = str(input?.name);
  if (!name) errors.push('название: нет значения');
  else if (name.length > 120) errors.push('название: длиннее 120 символов');
  const place = str(input?.place) || 'Дом';
  if (place.length > 60) errors.push('место: длиннее 60 символов');
  const unit = parseUnit(input?.unit);
  if (!unit) errors.push('единица: portion, ml, g или pcs');
  const per = parsePer(input?.per);
  if (!per) errors.push('на: portion или 100');
  else if (per === '100' && unit && unit !== 'ml' && unit !== 'g') errors.push('на 100: только для ml или g');
  const num = (raw, label, max, required) => {
    const v = parseNum(raw);
    if (v === null) {
      if (required) errors.push(`${label}: нет значения`);
      return null;
    }
    if (Number.isNaN(v)) errors.push(`${label}: не число`);
    else if (v < 0 || v > max) errors.push(`${label}: вне диапазона 0–${max}`);
    else return v;
    return undefined;
  };
  const portion = num(input?.portion, 'порция', ITEM_LIMITS.portion, false);
  const kcal = num(input?.kcal, 'калории', ITEM_LIMITS.kcal, true);
  const protein = num(input?.protein_g, 'белки', ITEM_LIMITS.protein, true);
  const fat = num(input?.fat_g, 'жиры', ITEM_LIMITS.fat, true);
  const carbs = num(input?.carbs_g, 'углеводы', ITEM_LIMITS.carbs, true);
  if ([kcal, protein, fat, carbs].every((v) => typeof v === 'number')) {
    const est = 4 * protein + 9 * fat + 4 * carbs;
    const ok = kcal === 0 ? est <= 20 : Math.abs(est - kcal) <= 0.15 * kcal;
    if (!ok) errors.push(`ккал не сходятся с БЖУ (по БЖУ ≈${Math.round(est)} ккал)`);
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, entry: { name, place, unit, portion, per, kcal, protein, fat, carbs, note: str(input?.comment).slice(0, 300) } };
}

const bare = (item) => {
  const { updatedAt, deleted, ...rest } = item;
  return rest;
};

// A normalized inbox entry against the catalog: the same name + place (ignoring case and «ё»,
// archived items too) → that item is updated; otherwise a new 'home' item. A live element keeps its
// id, so a new dish whose id is taken gets the next free «_2», «_3»…; the id of a deleted element is
// used again (as applyFoodInbox_ in Code.gs). A set is never matched, unlike in Code.gs: a pasted
// «Обед» would otherwise overwrite the values of the set «Обед» and no dish would appear.
// The returned item has no updatedAt — the caller stamps it (`at` is accepted for symmetry with the
// other rules).
export function applyFoodInbox(items, entry, { at } = {}) {
  const key = `${normText(entry.name)}|${normText(entry.place)}`;
  const live = listOf(items).filter((i) => i && !i.deleted);
  const cur = live.find((i) => i.kind !== 'set' && `${normText(i.name)}|${normText(i.place)}` === key);
  const values = {
    name: entry.name, place: entry.place, unit: entry.unit, portion: entry.portion ?? null, per: entry.per,
    kcal: entry.kcal, protein: entry.protein, fat: entry.fat, carbs: entry.carbs,
    note: str(entry.note).slice(0, 300), source: 'chatgpt', confidence: 'low', archived: false,
  };
  if (cur) {
    const next = { ...bare(cur), ...values };
    return itemDiff(cur, next).length ? { action: 'update', item: next } : { action: 'same', item: bare(cur) };
  }
  const taken = new Set(live.map((i) => i.id));
  const base = inboxId(entry.name, entry.place);
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}_${n}`;
  const item = {
    id, name: entry.name, place: entry.place, kind: 'home', unit: entry.unit, portion: entry.portion ?? null,
    per: entry.per, kcal: entry.kcal, protein: entry.protein, fat: entry.fat, carbs: entry.carbs, defaultQty: null, options: null,
    source: 'chatgpt', confidence: 'low', note: values.note, tags: '', archived: false,
  };
  return { action: 'create', item };
}

// A block pasted from ChatGPT, one per dish; a new one starts at «Блюдо»:
//   Блюдо: Гречка с курицей
//   Место: Дом
//   Порция: 350 г
//   Ккал: 520 · Белки: 38 · Жиры: 14 · Углеводы: 58
//   Комментарий: 200 г гречки, 150 г грудки, 10 г масла
// «На: 100 г» / «На: 100 мл» — the values are for 100; without it, for the portion.
const BLOCK_KEYS = [
  ['name', 'блюдо|название(?: блюда)?|name|dish'],
  ['place', 'место|place'],
  ['portion', 'порция|вес порции|portion'],
  ['per', 'на|per'],
  ['kcal', 'ккал|калори[ия]|калорийность|kcal|calories'],
  ['protein_g', 'б|белки?|белок|protein(?:_g)?'],
  ['fat_g', 'ж|жиры?|fat(?:_g)?'],
  ['carbs_g', 'у|углеводы?|carbs?(?:_g)?'],
  ['comment', 'комментарий|коммент|заметка|comment|note'],
].map(([key, words]) => [key, new RegExp(`^[\\s*_]*(?:${words})(?:\\s*,\\s*(?:г|ккал)|\\s*\\((?:г|ккал)\\))?[\\s*_]*[:=][\\s*_]*`, 'iu')]);
const isKey = (s) => BLOCK_KEYS.some(([, re]) => re.test(s));
const isAnyKey = (s) => isKey(s) || /^[\s*_]*\p{L}[^:=·•;|]*[:=]/u.test(s);
const AMOUNT_RE = /^(.*?)\s*(г|гр|грамм\p{L}*|g|мл|ml|шт|штук\p{L}*|pcs)\.?$/iu;

// Where the value ends: the first separator with a key after it (a comma inside «12,5» has none).
function valueEnd(s, startsKey) {
  for (const m of s.matchAll(/[·•;|,]/g)) if (startsKey(s.slice(m.index + 1))) return m.index;
  return -1;
}

// «На 100 г:», «КБЖУ (на 100 г)», «На порцию (350 г):» — what the values after it are for, when ChatGPT
// gives them for both. A line with values of its own before these words is not a header.
const SECTION_RE = /(^|[^\p{L}])на\s+(?:100\s*(г\p{L}*|g|мл|ml)?(?![\p{L}\d])|(?:(?:1|одну|всю)\s+)?порци[юи](?!\p{L})(?:\s*\([^)]*\))?)/iu;
function sectionOf(line) {
  const m = line.match(SECTION_RE);
  if (!m || /[:=]|ккал|калори/i.test(line.slice(0, m.index))) return null;
  const rest = line.slice(m.index + m[0].length).replace(/^[\s*_):.—–-]+/, '');
  if (rest && !blockPairs(rest).length) return null;
  return { per: /100/.test(m[0]) ? `100 ${m[2] || 'г'}` : 'portion', rest };
}

// The [key, value] pairs of one line. Markdown and list marks before the first word are dropped.
function blockPairs(line) {
  const out = [];
  let rest = line.replace(/^[^\p{L}]+/u, '');
  while (rest) {
    const found = BLOCK_KEYS.find(([, re]) => re.test(rest));
    if (!found) {
      const next = valueEnd(rest, isKey);
      if (next < 0) break;
      rest = rest.slice(next + 1);
      continue;
    }
    const [key, re] = found;
    rest = rest.replace(re, '');
    if (key === 'comment') {
      out.push([key, rest.replace(/[\s*_`]+$/, '')]);
      break;
    }
    // A name may hold «·» or «соус: …»; after a number any other key ends the value («Клетчатка: 5»).
    const end = valueEnd(rest, key === 'name' || key === 'place' ? isKey : isAnyKey);
    out.push([key, (end < 0 ? rest : rest.slice(0, end)).replace(/[\s*_`·•;|,]+$/, '')]);
    rest = end < 0 ? '' : rest.slice(end + 1);
  }
  return out;
}

// The values of one block → the columns of App_FoodInbox. Only units are cut off: «~520», «500-550»
// or «350 кг» stay as they are and are refused by normalizeFoodInbox.
function blockInput(name, v) {
  const amount = (raw) => {
    const m = str(raw).match(AMOUNT_RE);
    return m ? { n: m[1], unit: /^[гg]/i.test(m[2]) ? 'g' : /^[мm]/i.test(m[2]) ? 'ml' : 'pcs' } : { n: str(raw), unit: '' };
  };
  const portion = amount(v.portion);
  const per = /порц|portion/i.test(v.per || '') ? { n: '', unit: '' } : amount(str(v.per).replace(/^на\s+/i, ''));
  // «350 г» is a portion with its weight, as in App_FoodInbox; ml must stay ml, or 330 мл reads as 330 г.
  let unit = portion.unit === 'pcs' || portion.unit === 'ml' ? portion.unit : 'portion';
  if (per.n) {
    unit = per.unit || (portion.unit === 'pcs' ? '' : portion.unit);
    // Pieces say nothing about grams: «6 шт» must not become a portion of 6 g.
    if (portion.unit === 'pcs') portion.n = str(v.portion);
  }
  const grams = (raw) => str(raw).replace(/(\d)\s*(?:г|гр|грамм\p{L}*|g)\.?$/iu, '$1');
  return {
    name, place: str(v.place), unit, portion: portion.n, per: per.n || 'portion',
    kcal: str(v.kcal).replace(/(\d)\s*(?:ккал|kcal|калори\p{L}*)\.?$/iu, '$1'),
    protein_g: grams(v.protein_g), fat_g: grams(v.fat_g), carbs_g: grams(v.carbs_g), comment: str(v.comment),
  };
}

const MACRO_KEYS = ['kcal', 'protein_g', 'fat_g', 'carbs_g'];

// The four numbers come from one section: those of the portion, or without a header, or for 100.
function withSection({ by, ...values }) {
  const order = ['portion', '', ...Object.keys(by).filter((s) => s.startsWith('100'))];
  const s = order.find((x) => by[x]?.kcal != null) ?? order.find((x) => by[x]);
  if (!s) return { ...values, ...by[''] };
  return { ...values, ...by[s], per: s };
}

// The pasted text → [{ line, name, input }], `input` for normalizeFoodInbox. The first value of a key
// counts. A comment left empty after its colon goes on as a list on the next lines, up to an empty one. Lines above the first «Блюдо» belong to it. Further on a dish starts at its «Блюдо», and
// «Место» right above it is its own when it cannot be of the dish before: that one has a place, or an
// empty line is between them.
export function parseFoodBlock(text) {
  const blocks = [];
  let values = { by: {} }; // of the current dish (of the first one before its «Блюдо»)
  let section = '';
  let list = null; // the lines of a comment written as a list
  let place = null; // a «Место» whose dish is not known yet
  let gap = false;
  const settle = () => {
    if (place != null && !has(values, 'place')) values.place = place;
    place = null;
  };
  String(text ?? '').split(/\r\n?|\n/).forEach((line, i) => {
    if (!line.trim()) {
      if (!has(values, 'place')) settle();
      if (list?.length) list = null;
      gap = true;
      return;
    }
    const head = sectionOf(line);
    if (head) section = head.per;
    const pairs = blockPairs(head ? head.rest : line);
    if (list && !head && !pairs.length) {
      const text = line.replace(/^[\s*_•·-]*(?:\d+[.)]\s+)?/, '').replace(/[\s*_`]+$/, '');
      if (text) values.comment = [...list, text].join(', ');
      if (text) list.push(text);
    } else list = null;
    for (const [key, value] of pairs) {
      if (key === 'name') {
        if (blocks.length) {
          values = { by: {}, ...(place == null ? {} : { place }) };
          section = '';
        }
        place = null;
        blocks.push({ line: i + 1, name: value, values });
      } else if (key === 'place' && blocks.length && (gap || has(values, 'place'))) place = value;
      else {
        settle();
        if (!values.by[section]) values.by[section] = {};
        const box = MACRO_KEYS.includes(key) ? values.by[section] : values;
        if (!has(box, key)) {
          box[key] = value;
          if (key === 'comment' && !value) list = [];
        }
      }
    }
    gap = false;
  });
  settle();
  return blocks.map((b) => ({ line: b.line, name: b.name, input: blockInput(b.name, withSection(b.values)) }));
}

// What the pasted text would do to the catalog, block by block on a working copy: the same dish twice
// is created, then updated or left alone. `before` is the element as it was before that block;
// `items` are the elements to write in the end (one per dish, those that differ from the catalog).
export function planFoodPaste(text, items) {
  if (!str(text)) return { rows: [], items: [] };
  const blocks = parseFoodBlock(text);
  if (!blocks.length) {
    const errors = ['нет строки «Блюдо: …»'];
    if (/^[^\p{L}\n]*(?:дата|date)[\s*_]*[:=]/imu.test(text)) errors.push('итог дня вставляется в «Питание → Вставить из ChatGPT»');
    return { rows: [{ line: 1, name: '', place: '', action: 'reject', errors, item: null, before: null }], items: [] };
  }
  const start = new Map(listOf(items).filter(Boolean).map((i) => [i.id, i]));
  const work = new Map(start);
  const touched = new Set();
  const rows = blocks.map(({ line, name, input }) => {
    const n = normalizeFoodInbox(input);
    if (!n.ok) return { line, name, place: input.place || 'Дом', action: 'reject', errors: n.errors, item: null, before: null };
    const { action, item } = applyFoodInbox(work, n.entry);
    const before = action === 'create' ? null : work.get(item.id);
    if (action !== 'same') {
      work.set(item.id, { ...item, deleted: false });
      touched.add(item.id);
    }
    return { line, name: item.name, place: item.place, action, errors: [], item, before };
  });
  const write = [...touched].filter((id) => !start.has(id) || start.get(id).deleted || itemDiff(start.get(id), work.get(id)).length).map((id) => bare(work.get(id)));
  return { rows, items: write };
}

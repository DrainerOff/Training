// «Питание → Каталог еды»: the dishes, drinks and home food the diary picks from (foodItems,
// lib/food.js). Places → items, search, an item's card (values, source, confidence, note, options),
// the add/edit form, archive, a CSV import that shows its plan first (new / the same / different,
// nothing written before «Записать», undo right after), a dish pasted from ChatGPT (the rules of
// App_FoodInbox, shown before writing) and a CSV copy of the whole catalog.
// Archiving hides an item from choosing; entries already in the diary keep their snapshot.

import { html, useState, useEffect, useMemo, app, Icon, Sheet, Seg, Toggle, openSheet, copyText } from './core.js';
import { fmtNum, plural, keepUnits } from '../lib/util.js';
import {
  KINDS, KIND_LABEL, UNITS, UNIT_LABEL, SOURCES, SOURCE_LABEL, CONFIDENCE, CONFIDENCE_LABEL, NO_PLACE, CSV_COLUMNS,
  normalizeItem, validateOptions, parseCatalogCsv, planCatalogImport, catalogToCsv, places, liveItems, searchItems,
  fmtQty, oneTapQty, itemDiff, planFoodPaste, INBOX_ACTION,
} from '../lib/food.js';

const fail = (err) => app.ui.toast(err?.message || String(err));
const LIST_LIMIT = 50; // long lists (search, the changes of an import) show this many first
const ERROR_LIMIT = 8;

// Items of the catalog lists: not deleted, not a saved combo ('set', v1.10).
const catalogItems = (st) => [...st.foodItems.values()].filter((i) => i && !i.deleted && i.kind !== 'set');
const placeName = (p) => p || NO_PLACE;
const byName = (a, b) => a.name.localeCompare(b.name, 'ru') || placeName(a.place).localeCompare(placeName(b.place), 'ru');
const massUnit = (u) => u === 'ml' || u === 'g';
const unitWord = (u) => (u === 'ml' ? 'мл' : u === 'pcs' ? 'шт' : 'г');

// «на 100 мл» or «1 порция, 250 г» / «6 шт» — what the values are for.
export function amountText(item) {
  if (item.per === '100') return `на 100 ${UNIT_LABEL[item.unit] || ''}`.trim();
  const one = fmtQty(item, 1);
  const p = Number(item.portion);
  return item.unit !== 'pcs' && p > 0 ? `${one}, ${fmtNum(p, 1)} ${unitWord(item.unit)}` : one;
}

// «≈512 ккал · Б 25,1 · Ж 30 · У 18,4»: «≈» when the confidence is low, unknown macros left out.
export function valuesText(item) {
  const parts = [`${item.confidence === 'low' ? '≈' : ''}${fmtNum(item.kcal, 1)} ккал`];
  for (const [f, l] of [['protein', 'Б'], ['fat', 'Ж'], ['carbs', 'У']]) if (item[f] != null) parts.push(`${l}\u00a0${fmtNum(item[f], 1)}`);
  return parts.join(' · ');
}

function optionsText(item) {
  const groups = item.options?.groups || [];
  const presets = item.options?.presets || [];
  if (!groups.length && !presets.length) return '';
  return [groups.map((g) => g.name).join(', '), presets.length ? `пресеты: ${presets.map((p) => p.name).join(', ')}` : ''].filter(Boolean).join(' · ');
}

// The search over live items, and over archived ones too when the archive is shown; one row per item.
function findItems(all, query, withArchived) {
  const out = [];
  const seen = new Set();
  const take = (rows, map = (i) => i) => {
    for (const r of rows) {
      if (seen.has(r.item.id)) continue;
      seen.add(r.item.id);
      out.push(map(r.item));
    }
  };
  take(searchItems(all, query));
  if (withArchived) {
    const archived = all.filter((i) => i.archived);
    const byId = new Map(archived.map((i) => [i.id, i]));
    take(searchItems(archived.map((i) => ({ ...i, archived: false })), query), (i) => byId.get(i.id));
  }
  return out;
}

// ---------------------------------------------------------------- the screen

export function Catalog() {
  const st = app.store.state;
  const all = catalogItems(st);
  const live = liveItems(all);
  const archived = all.filter((i) => i.archived).sort(byName);
  const list = places(all);
  const [query, setQuery] = useState('');
  const [showArchive, setShowArchive] = useState(false);
  const [open, setOpen] = useState(() => new Set());
  const [allFound, setAllFound] = useState(false);
  const toggle = (p) => {
    const n = new Set(open);
    n.has(p) ? n.delete(p) : n.add(p);
    setOpen(n);
  };
  const found = query.trim() ? findItems(all, query, showArchive) : null;

  const topbar = html`<header class="topbar">
    <button type="button" class="icon-btn" aria-label="Назад" onClick=${() => app.ui.back()}><${Icon} name="back" /></button>
    <h1>Каталог еды</h1>
    <button type="button" class="add-btn" aria-label="Добавить блюдо" onClick=${() => openItemForm()}><${Icon} name="plus" /></button>
  </header>`;

  if (!all.length) {
    return html`<main class="screen">
      ${topbar}
      <div class="empty food-cat__empty">
        <h2>Каталог пуст</h2>
        <p>Каталог — ваши блюда, напитки и домашняя еда с уже посчитанными ккал и БЖУ: из него блюдо записывается в дневник одним касанием.</p>
        <p>Заполнить: загрузите CSV, собранный на компьютере, добавьте блюдо вручную или вставьте домашнее блюдо, которое посчитал ChatGPT. Если ChatGPT запишет его в лист App_FoodInbox, оно появится здесь после синхронизации.</p>
        <div class="btn-stack food-cat__empty-actions">
          <button type="button" class="btn btn--primary" onClick=${() => openCatalogImport()}>Импорт CSV</button>
          <button type="button" class="btn" onClick=${() => openFoodPaste()}>Вставить из ChatGPT</button>
          <button type="button" class="btn" onClick=${() => openItemForm()}><${Icon} name="plus" />Добавить вручную</button>
        </div>
      </div>
    </main>`;
  }

  return html`<main class="screen">
    ${topbar}
    <p class="muted food-cat__summary">${live.length} ${plural(live.length, 'блюдо', 'блюда', 'блюд')} в ${list.length} ${plural(list.length, 'месте', 'местах', 'местах')}${archived.length ? ` · в архиве ${archived.length}` : ''}</p>
    <div class="btn-row food-cat__actions">
      <button type="button" class="btn btn--small" onClick=${() => openCatalogImport()}>Импорт CSV</button>
      <button type="button" class="btn btn--small" onClick=${() => openFoodPaste()}>Вставить из ChatGPT</button>
      <button type="button" class="btn btn--small" onClick=${() => copyText(catalogToCsv([...st.foodItems.values()]).replace(/^\uFEFF/, ''))}>Скопировать CSV</button>
    </div>
    <div class="food-cat__search">
      <input class="input" type="search" enterkeyhint="search" autocomplete="off" aria-label="Поиск по каталогу" placeholder="Название или место"
        value=${query} onInput=${(e) => { setQuery(e.currentTarget.value); setAllFound(false); }} />
    </div>
    ${archived.length
      ? html`<div class="btn-row food-cat__toggles"><${Toggle} on=${showArchive} onChange=${setShowArchive}>Показать архив (${archived.length})<//></div>`
      : null}

    ${found
      ? html`<h2 class="section-title">${found.length ? `Найдено: ${found.length}` : 'Ничего не найдено'}</h2>
        ${found.length
          ? html`<ul class="rows" aria-label="Найдено в каталоге">${(allFound ? found : found.slice(0, LIST_LIMIT)).map((i) => html`<${ItemRow} key=${i.id} item=${i} showPlace=${true} />`)}</ul>
            ${found.length > LIST_LIMIT && !allFound ? html`<button type="button" class="btn btn--block nutr-more" onClick=${() => setAllFound(true)}>Показать все (${found.length})</button>` : null}`
          : html`<p class="muted food-cat__none">${showArchive || !archived.length ? 'Поиск идёт по названию и месту, по части слова.' : 'Поиск идёт по названию и месту. Архив не просматривается — включите «Показать архив».'}</p>`}`
      : html`<h2 class="section-title">Места</h2>
        ${list.length
          ? html`<ul class="rows" aria-label="Места">${list.map(({ place, count }) => {
              const isOpen = open.has(place);
              const items = isOpen ? live.filter((i) => (i.place || '') === place).sort(byName) : [];
              return html`<li key=${place}>
                <button type="button" class="row food-cat__place" aria-expanded=${String(isOpen)} onClick=${() => toggle(place)}>
                  <span class="row__title">${placeName(place)}</span>
                  <span class="food-cat__count"><span class="num">${count}</span><span class=${'food-cat__chev' + (isOpen ? ' food-cat__chev--open' : '')}><${Icon} name="back" /></span></span>
                </button>
                ${isOpen
                  ? html`<ul class="food-cat__items" aria-label=${placeName(place)}>
                      ${items.map((i) => html`<${ItemRow} key=${i.id} item=${i} />`)}
                      <li><button type="button" class="link food-cat__add-here" onClick=${() => openItemForm(null, { place })}>+ Добавить сюда</button></li>
                    </ul>`
                  : null}
              </li>`;
            })}</ul>`
          : html`<p class="muted food-cat__none">Все блюда в архиве.</p>`}
        ${showArchive && archived.length
          ? html`<h2 class="section-title">Архив</h2>
            <ul class="rows" aria-label="Архив">${archived.map((i) => html`<${ItemRow} key=${i.id} item=${i} showPlace=${true} />`)}</ul>
            <p class="muted nutr-small food-cat__note">Блюда из архива не предлагаются при записи еды. Прошлые записи дневника с ними не меняются.</p>`
          : null}`}
  </main>`;
}

function ItemRow({ item, showPlace = false }) {
  const sub = [showPlace ? placeName(item.place) : null, KIND_LABEL[item.kind] || item.kind, amountText(item), valuesText(item)].filter(Boolean).join(' · ');
  return html`<li><button type="button" class="row food-cat__item" onClick=${() => openItemCard(item.id)}>
    <span class="row__title">${item.name}</span>
    ${item.archived ? html`<span class="tag">архив</span>` : html`<span></span>`}
    <span class="row__sub">${keepUnits(sub)}</span>
  </button></li>`;
}

// ---------------------------------------------------------------- one item

export function openItemCard(id) {
  openSheet((close) => html`<${ItemCard} id=${id} onClose=${close} />`);
}

function ItemCard({ id, onClose }) {
  const item = app.store.state.foodItems.get(id);
  if (!item || item.deleted) {
    return html`<${Sheet} title="Блюдо" onClose=${onClose}><p class="muted">Этого блюда больше нет в каталоге.</p><//>`;
  }
  const per100 = item.per === '100';
  const facts = [
    ['Место', placeName(item.place)],
    ['Тип', KIND_LABEL[item.kind] || item.kind],
    [per100 ? `На 100 ${UNIT_LABEL[item.unit]}` : 'На порцию', valuesText(item)],
    item.portion != null ? ['Порция', `${fmtNum(item.portion, 1)} ${unitWord(item.unit)}`] : null,
    per100 ? ['Одним касанием', fmtQty(item, oneTapQty(item))] : null,
    ['Источник', SOURCE_LABEL[item.source] || item.source],
    ['Точность', `${item.confidence === 'low' ? '≈ ' : ''}${CONFIDENCE_LABEL[item.confidence] || item.confidence}`],
    item.note ? ['Заметка', item.note] : null,
    item.tags ? ['Теги', item.tags] : null,
    optionsText(item) ? ['Опции', optionsText(item)] : null,
  ].filter(Boolean);
  const archive = async () => {
    try {
      await app.store.archiveFoodItem(id, !item.archived);
      app.ui.toast(item.archived ? `«${item.name}» снова в каталоге` : `«${item.name}» в архиве. Прошлые записи не изменятся`);
    } catch (err) {
      fail(err);
    }
  };
  // The actions in the footer: a toast («Сохранено», «в архиве») never covers them.
  const footer = html`<button type="button" class="btn btn--primary" onClick=${() => openItemForm(item)}><${Icon} name="edit" />Изменить</button>
    <button type="button" class="btn" onClick=${archive}>${item.archived ? 'Вернуть из архива' : 'В архив'}</button>`;
  return html`<${Sheet} title=${item.name} onClose=${onClose} footer=${footer}>
    ${item.archived ? html`<p class="food-cat__flag"><span class="tag">архив</span> не предлагается при записи еды</p>` : null}
    <dl class="food-cat__facts">
      ${facts.map(([k, v]) => html`<div><dt>${k}</dt><dd>${keepUnits(v)}</dd></div>`)}
    </dl>
    <p class="muted nutr-small food-cat__id">id: ${item.id}</p>
    <p class="muted nutr-small">${item.archived
      ? 'Вернувшись, блюдо снова будет предлагаться при записи еды.'
      : 'Архив скрывает блюдо из выбора и из списка мест. Прошлые записи не изменятся.'} Правка значений тоже не меняет уже записанные дни.</p>
  <//>`;
}

// ---------------------------------------------------------------- add / edit

const KIND_CHOICES = KINDS.filter((k) => k !== 'set');
const UNIT_CHOICE_LABEL = { portion: 'порция', ml: 'мл', g: 'г', pcs: 'шт' };
const numText = (v) => (v == null ? '' : String(v).replace('.', ','));

function formValues(item, place) {
  return {
    name: item?.name || '',
    place: item?.place ?? place ?? '',
    kind: KIND_CHOICES.includes(item?.kind) ? item.kind : 'dish',
    unit: UNITS.includes(item?.unit) ? item.unit : 'portion',
    per: item?.per === '100' ? '100' : 'portion',
    portion: numText(item?.portion),
    kcal: numText(item?.kcal),
    protein: numText(item?.protein),
    fat: numText(item?.fat),
    carbs: numText(item?.carbs),
    defaultQty: numText(item?.defaultQty),
    source: SOURCES.includes(item?.source) ? item.source : 'manual',
    confidence: CONFIDENCE.includes(item?.confidence) ? item.confidence : 'medium',
    note: item?.note || '',
    tags: item?.tags || '',
    options: item?.options ? JSON.stringify(item.options, null, 2) : '',
  };
}

// `item` with an id of the catalog: an edit; null or an item without one (a prefilled name, place…):
// a new element. onSaved(rec) after the save.
export function openItemForm(item = null, { onSaved = null, place = '' } = {}) {
  openSheet((close) => html`<${ItemForm} item=${item} place=${place} onSaved=${onSaved} onClose=${close} />`);
}

function ItemForm({ item, place, onSaved, onClose }) {
  const st = app.store.state;
  const cur = item?.id ? st.foodItems.get(item.id) : null;
  const editing = !!(cur && !cur.deleted);
  const [init] = useState(() => formValues(editing ? cur : item, place));
  const [v, setV] = useState(init);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setV({ ...v, [k]: e.currentTarget.value });
  const setUnit = (e) => {
    const unit = e.currentTarget.value;
    setV({ ...v, unit, per: massUnit(unit) ? v.per : 'portion' });
  };
  const per = massUnit(v.unit) ? v.per : 'portion';
  const optionsSame = v.options === init.options;
  const opt = optionsSame && editing ? { ok: true, options: cur.options ?? null } : validateOptions(v.options, { kind: v.kind });
  const values = {
    name: v.name, place: v.place, kind: v.kind, unit: v.unit, per, portion: v.portion, kcal: v.kcal, protein: v.protein, fat: v.fat, carbs: v.carbs,
    defaultQty: per === '100' ? v.defaultQty : editing ? v.defaultQty : '', options: opt.ok ? opt.options : v.options,
    source: v.source, confidence: v.confidence, note: v.note, tags: v.tags,
  };
  const check = normalizeItem({ ...values, id: editing ? cur.id : '' }, { requireId: false });
  const dirty = JSON.stringify(v) !== JSON.stringify(init);
  const errors = check.ok ? [] : check.errors.filter((e) => !(opt.errors || []).includes(e));
  const showMore = more || !opt.ok;
  const save = async () => {
    setBusy(true);
    try {
      const rec = await app.store.saveFoodItem(values, { id: editing ? cur.id : null });
      app.ui.toast('Сохранено');
      onClose();
      onSaved?.(rec);
    } catch (err) {
      fail(err);
      setBusy(false);
    }
  };
  const placeList = places(st.foodItems).map((p) => p.place).filter(Boolean);
  const unitName = UNIT_CHOICE_LABEL[v.unit];
  const valuesFor = per === '100' ? `на 100 ${UNIT_LABEL[v.unit]}` : 'на порцию';
  const field = (k, label, attrs = {}) => html`<div>
    <label class="sheet__label" for=${'food-' + k}>${label}</label>
    <input id=${'food-' + k} class="input" inputmode="decimal" autocomplete="off" value=${v[k]} onInput=${set(k)} ...${attrs} />
  </div>`;
  const footer = html`<button type="button" class="btn btn--primary" disabled=${!check.ok || !opt.ok || busy || (editing && !dirty)} onClick=${save}>Сохранить</button>`;
  return html`<${Sheet} title=${editing ? 'Изменить блюдо' : 'Новое блюдо'} onClose=${onClose} footer=${footer} dirty=${dirty}>
    <div class="sheet__section">
      <label class="sheet__label" for="food-name">Название *</label>
      <input id="food-name" class="input" autocomplete="off" placeholder="как в меню или на упаковке" value=${v.name} onInput=${set('name')} />
    </div>
    <div class="sheet__section">
      <label class="sheet__label" for="food-place">Место</label>
      <input id="food-place" class="input" autocomplete="off" list="food-cat-places" placeholder="ресторан, магазин или «Дом»" value=${v.place} onInput=${set('place')} />
      <datalist id="food-cat-places">${placeList.map((p) => html`<option value=${p} />`)}</datalist>
    </div>
    <div class="form-grid">
      <div>
        <label class="sheet__label" for="food-kind">Тип</label>
        <select id="food-kind" class="input" value=${v.kind} onChange=${set('kind')}>
          ${KIND_CHOICES.map((k) => html`<option value=${k}>${KIND_LABEL[k]}</option>`)}
        </select>
      </div>
      <div>
        <label class="sheet__label" for="food-unit">Единица</label>
        <select id="food-unit" class="input" value=${v.unit} onChange=${setUnit}>
          ${UNITS.map((u) => html`<option value=${u}>${UNIT_CHOICE_LABEL[u]}</option>`)}
        </select>
      </div>
    </div>
    ${massUnit(v.unit)
      ? html`<div class="sheet__section">
          <div class="sheet__label">Значения</div>
          <${Seg} label="Значения" fill=${true} value=${per} onChange=${(p) => setV({ ...v, per: p })}
            options=${[{ value: 'portion', label: 'на порцию' }, { value: '100', label: `на 100 ${unitName}` }]} />
        </div>`
      : null}
    <div class="form-grid food-cat__nums">
      ${field('kcal', `Ккал ${valuesFor} *`)}
      ${field('portion', v.unit === 'pcs' ? 'Штук в порции' : `Порция, ${unitWord(v.unit)}`)}
      ${field('protein', 'Белки, г')}
      ${field('fat', 'Жиры, г')}
      ${field('carbs', 'Углеводы, г')}
      ${per === '100' ? field('defaultQty', `Одним касанием, ${unitName}`, { placeholder: v.portion || '100' }) : null}
    </div>
    <p class="muted nutr-small">${per === '100'
      ? `Белки, жиры и углеводы — тоже на 100 ${unitName}. «Одним касанием» — сколько добавлять сразу, например 500 мл.`
      : 'Неизвестное оставьте пустым — оно не превратится в ноль.'}</p>
    <div class="form-grid">
      <div>
        <label class="sheet__label" for="food-source">Источник</label>
        <select id="food-source" class="input" value=${v.source} onChange=${set('source')}>
          ${SOURCES.map((s) => html`<option value=${s}>${SOURCE_LABEL[s]}</option>`)}
        </select>
      </div>
      <div>
        <label class="sheet__label" for="food-confidence">Точность</label>
        <select id="food-confidence" class="input" value=${v.confidence} onChange=${set('confidence')}>
          ${CONFIDENCE.map((c) => html`<option value=${c}>${c === 'low' ? '≈ ' : ''}${CONFIDENCE_LABEL[c]}</option>`)}
        </select>
      </div>
    </div>
    <div class="sheet__section">
      <label class="sheet__label" for="food-note">Заметка</label>
      <input id="food-note" class="input" autocomplete="off" placeholder="откуда цифры, что предположено" value=${v.note} onInput=${set('note')} />
    </div>
    <div class="sheet__section">
      <label class="sheet__label" for="food-tags">Теги</label>
      <input id="food-tags" class="input" autocomplete="off" placeholder="через запятую, например: после зала" value=${v.tags} onInput=${set('tags')} />
    </div>
    <button type="button" class="link food-cat__more" aria-expanded=${String(showMore)} onClick=${() => setMore(!showMore)}>${showMore ? 'Скрыть' : 'Ещё'}: опции (JSON)</button>
    ${showMore
      ? html`<div class="sheet__section">
          <label class="sheet__label" for="food-options">Опции (JSON): группы вариантов и пресеты</label>
          <textarea id="food-options" class="input food-cat__json" spellcheck="false" autocomplete="off" autocapitalize="off"
            placeholder='{"groups": [{"id": "size", "name": "Размер", "type": "one", "scale": true, "options": […]}]}' value=${v.options} onInput=${set('options')}></textarea>
          ${opt.ok
            ? html`<p class="muted nutr-small">${opt.options ? `Групп: ${opt.options.groups?.length || 0}, пресетов: ${opt.options.presets?.length || 0}. Пресеты сохраняются вместе с опциями.` : 'Пусто — у блюда нет вариантов.'}</p>`
            : html`<div class="warn-line" role="alert">${opt.errors.map((e) => html`<div>${e}</div>`)}</div>`}
          ${editing ? html`<p class="muted nutr-small">id: ${cur.id} — по нему импорт CSV узнаёт блюдо.</p>` : null}
        </div>`
      : null}
    ${dirty && errors.length ? html`<div class="warn-line" role="alert">${errors.map((e) => html`<div>${e}</div>`)}</div>` : null}
  <//>`;
}

// ---------------------------------------------------------------- CSV import

export function openCatalogImport() {
  openSheet((close) => html`<${ImportSheet} onClose=${close} />`);
}

const DIFF_LABEL = {
  id: 'id', name: 'название', place: 'место', kind: 'тип', unit: 'единица', portion: 'порция', per: 'на', kcal: 'ккал', protein: 'Б', fat: 'Ж',
  carbs: 'У', defaultQty: 'одним касанием', options: 'опции', source: 'источник', confidence: 'точность', note: 'заметка', tags: 'теги', archived: 'архив',
};
const WORDS = { kind: KIND_LABEL, unit: UNIT_CHOICE_LABEL, source: SOURCE_LABEL, confidence: CONFIDENCE_LABEL, per: { portion: 'порцию', 100: '100' } };
const NUMERIC = new Set(['portion', 'kcal', 'protein', 'fat', 'carbs', 'defaultQty']);
const numOr = (v) => (v == null || v === '' ? '–' : fmtNum(Number(v), 1));

// «ккал 512 → 540, заметка, в архив»
export function diffText(cur, next, fields) {
  return fields
    .map((f) => {
      if (NUMERIC.has(f)) return `${DIFF_LABEL[f]} ${numOr(cur?.[f])} → ${numOr(next?.[f])}`;
      if (f === 'archived') return next?.archived ? 'в архив' : 'из архива';
      if (WORDS[f]) return `${DIFF_LABEL[f]}: ${WORDS[f][cur?.[f]] || cur?.[f] || '–'} → ${WORDS[f][next?.[f]] || next?.[f] || '–'}`;
      return DIFF_LABEL[f] || f;
    })
    .join(', ');
}

// «Отменить» leaves alone what was changed after the write (undoFoodImport), and says so.
const undoWrite = (batch, written, done) => () =>
  app.store.undoFoodImport(batch).then((n) => {
    const left = written - n;
    app.ui.toast(left ? `Отменено: ${n} из ${written}. Изменённые после записи остались` : done);
  }, fail);

function ImportSheet({ onClose }) {
  const st = app.store.state;
  const [text, setText] = useState('');
  const [file, setFile] = useState('');
  const [parsed, setParsed] = useState({ text: '', result: null });
  const [ticked, setTicked] = useState(() => new Set());
  const [allChanged, setAllChanged] = useState(false);
  const [allErrors, setAllErrors] = useState(false);
  const [busy, setBusy] = useState(false);

  // Parse a little after typing stops: a 600-row file is not parsed on every key.
  useEffect(() => {
    if (parsed.text === text) return undefined;
    const t = setTimeout(() => setParsed({ text, result: text.trim() ? parseCatalogCsv(text) : null }), 300);
    return () => clearTimeout(t);
  }, [text]);
  const pending = parsed.text !== text;
  // The plan again only when the file or the catalog changes (a write, a sync): ~20 ms for 600 rows
  // with options, too much for every key typed in the text.
  let sig = st.foodItems.size;
  for (const i of st.foodItems.values()) sig = (sig * 31 + (i.updatedAt || 0)) % 2147483647;
  const plan = useMemo(() => (parsed.result ? planCatalogImport(parsed.result, st.foodItems) : null), [parsed, sig]);
  const tickedNow = plan ? plan.changed.filter((c) => ticked.has(c.item.id)) : [];
  const count = plan ? plan.add.length + tickedNow.length : 0;

  const readFile = async (e) => {
    const input = e.currentTarget;
    const f = input.files?.[0];
    if (!f) return;
    const t = await f.text();
    input.value = ''; // the same file again is read again
    setFile(f.name);
    setText(t);
    setParsed({ text: t, result: t.trim() ? parseCatalogCsv(t) : null });
  };
  const tick = (id, on) => {
    const n = new Set(ticked);
    on ? n.add(id) : n.delete(id);
    setTicked(n);
  };
  const run = async () => {
    setBusy(true);
    try {
      const r = await app.store.importFoodCatalog([...plan.add.map((x) => x.item), ...tickedNow.map((c) => c.item)], { file });
      const n = r.added + r.replaced;
      app.ui.toast(`Записано блюд: ${n}`, {
        action: n ? { label: 'Отменить', fn: undoWrite(r.batch, n, 'Импорт отменён') } : null,
        ms: 8000,
      });
      onClose();
    } catch (err) {
      fail(err);
      setBusy(false);
    }
  };

  const addPlaces = plan ? places(plan.add.map((x) => ({ ...x.item, archived: false }))) : [];
  const addArchived = plan ? plan.add.filter((x) => x.item.archived).length : 0;
  const changed = plan ? (allChanged ? plan.changed : plan.changed.slice(0, LIST_LIMIT)) : [];
  const errors = plan ? plan.errors : [];
  const footer = html`<button type="button" class="btn btn--primary" disabled=${!count || busy || pending} onClick=${run}>${count ? `Записать ${count}` : 'Нечего записывать'}</button>`;

  return html`<${Sheet} title="Импорт каталога" onClose=${onClose} footer=${footer} dirty=${!!text}>
    <p class="muted nutr-small">CSV с первой строкой-заголовком: ${CSV_COLUMNS.join(', ')}. Блюдо узнаётся по id. Сначала план — новые, совпадающие и отличающиеся; ничего не записывается до «Записать», отличающиеся заменяются только отмеченные. Пресеты, сделанные в приложении, сохраняются.</p>
    <label class="btn btn--block nutr-file">Выбрать файл CSV<input type="file" accept=".csv,text/csv,text/plain" class="sr-only" onChange=${readFile} /></label>
    <textarea class="input food-cat__csv" aria-label="Текст CSV" spellcheck="false" autocomplete="off" autocapitalize="off"
      placeholder=${'id,name,place,kind,unit,portion,per,kcal,protein,fat,carbs,…\nst_kiev,Котлета по-киевски,Столовая,dish,portion,250,portion,512,25,30,18,…'}
      value=${text} onInput=${(e) => { setText(e.currentTarget.value); setFile(''); }}></textarea>
    ${pending && text.trim() ? html`<p class="muted nutr-small">Разбираю…</p>` : null}
    ${plan
      ? html`<p class="nutr-small nutr-plan" aria-live="polite">Новых: ${plan.add.length} · совпадают: ${plan.same.length} · отличаются: ${plan.changed.length} · ошибок: ${plan.errors.length}</p>
        ${addPlaces.length
          ? html`<p class="muted nutr-small food-cat__new">Новые: ${addPlaces.map((p) => `${placeName(p.place)} — ${p.count}`).join(', ')}${addArchived ? ` (из них в архив: ${addArchived})` : ''}.</p>`
          : null}
        ${plan.changed.length
          ? html`<div class="food-cat__changed-head">
              <p class="sheet__label">Отличаются от каталога — заменить только отмеченные:</p>
              <button type="button" class="link" onClick=${() => setTicked(tickedNow.length === plan.changed.length ? new Set() : new Set(plan.changed.map((c) => c.item.id)))}>${tickedNow.length === plan.changed.length ? 'Снять все' : 'Отметить все'}</button>
            </div>
            <ul class="rows nutr-preview food-cat__changed" aria-label="Отличаются от каталога">${changed.map((c) => html`<li class="row" key=${c.item.id}>
              <label class="nutr-check"><input type="checkbox" checked=${ticked.has(c.item.id)} onChange=${(e) => tick(c.item.id, e.currentTarget.checked)} />
                <span><b>${c.item.name}</b> · ${placeName(c.item.place)} — ${diffText(c.current, c.item, c.fields)}</span></label>
            </li>`)}</ul>
            ${plan.changed.length > changed.length ? html`<button type="button" class="btn btn--block nutr-more" onClick=${() => setAllChanged(true)}>Показать все (${plan.changed.length})</button>` : null}`
          : null}`
      : null}
    ${errors.length
      ? html`<div class="warn-line" role="alert">${(allErrors ? errors : errors.slice(0, ERROR_LIMIT)).map((e) => html`<div>Строка ${e.line}: ${e.errors.join('; ')}</div>`)}
          ${errors.length > ERROR_LIMIT && !allErrors ? html`<button type="button" class="link food-cat__all-errors" onClick=${() => setAllErrors(true)}>…и ещё ${errors.length - ERROR_LIMIT}</button>` : null}</div>`
      : null}
  <//>`;
}

// ---------------------------------------------------------------- a dish from ChatGPT

// The same text is in docs/NUTRITION_CHATGPT.md (a test compares them).
export const CHATGPT_FOOD_INSTRUCTION = `Когда я прошу «добавь блюдо в каталог», посчитай КБЖУ блюда по составу на одну порцию и:
1) если можешь добавлять строки в мою Google Таблицу «Тренировки - прогресс и плато» — добавь ОДНУ новую строку в конец листа App_FoodInbox (другие листы и строки не трогай, ничего не удаляй и не исправляй): name = название, place = Дом (или где это едят), unit = portion, portion = вес порции в граммах, per = portion, kcal, protein_g, fat_g, carbs_g — числа на порцию, comment = состав с граммовками и что ты предположил (до 300 знаков), written_at = текущие дата и время;
2) в любом случае выведи блок для вставки в приложение:
Блюдо: …
Место: Дом
Порция: … г
Ккал: … · Белки: … · Жиры: … · Углеводы: …
Комментарий: …
В «Место» — где это едят, в «Комментарий» — состав с граммовками и что ты предположил, одной строкой до 300 знаков. КБЖУ — все четыре, одним числом каждое, без «~» и диапазонов. Штучное — «Порция: 6 шт». Если значения не на порцию, а на 100 г или 100 мл, добавь строку «На: 100 г» или «На: 100 мл». Несколько блюд — такие блоки подряд, каждый начинается с «Блюдо:»;
3) проверь сам: 4×белки + 9×жиры + 4×углеводы должны отличаться от ккал не больше чем на 15%;
4) если пересчитываешь то же блюдо — то же название и место, новые числа.
Не придумывай состав: если не знаешь граммовки — спроси.`;

const PASTE_ACTION = { ...INBOX_ACTION, reject: 'отклонён' };

export function openFoodPaste() {
  openSheet((close) => html`<${PasteSheet} onClose=${close} />`);
}

function PasteRow({ row }) {
  const { item, before } = row;
  return html`<li class="row">
    <span class="row__title">${row.name || `Строка ${row.line}`}${row.place ? ` · ${row.place}` : ''}</span><span class="nutr-tag" data-action=${row.action}>${PASTE_ACTION[row.action]}</span>
    ${item ? html`<span class="row__sub">${keepUnits(`${amountText(item)} · ${valuesText(item)}`)}</span>` : null}
    ${row.action === 'update' ? html`<span class="row__sub">Изменится: ${keepUnits(diffText(before, item, itemDiff(before, item)))}</span>` : null}
    ${row.errors.length ? html`<span class="warn-line food-cat__reject">${row.errors.join('; ')}</span>` : null}
  </li>`;
}

function PasteSheet({ onClose }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const plan = planFoodPaste(text, app.store.state.foodItems);
  const count = plan.items.length;
  const run = async () => {
    setBusy(true);
    try {
      const r = await app.store.importFoodPaste(text);
      app.ui.toast(`Записано блюд: ${r.written}`, {
        action: r.written ? { label: 'Отменить', fn: undoWrite(r.batch, r.written, 'Вставка отменена') } : null,
        ms: 8000,
      });
      onClose();
    } catch (err) {
      fail(err);
      setBusy(false);
    }
  };
  const footer = html`<button type="button" class="btn btn--primary" disabled=${!count || busy} onClick=${run}>${count ? `Записать ${count} ${plural(count, 'блюдо', 'блюда', 'блюд')}` : 'Нечего записывать'}</button>`;
  return html`<${Sheet} title="Блюдо из ChatGPT" onClose=${onClose} footer=${footer} dirty=${!!text}>
    <p class="muted nutr-small">Вставьте блок с блюдом, можно несколько подряд. То же название и место — блюдо обновится, второго не появится. До «Записать» ничего не меняется.</p>
    <textarea class="input food-cat__paste" aria-label="Текст из ChatGPT" autocomplete="off"
      placeholder=${'Блюдо: Гречка с курицей\nМесто: Дом\nПорция: 350 г\nКкал: 520 · Белки: 38 · Жиры: 14 · Углеводы: 58\nКомментарий: 200 г гречки, 150 г грудки'}
      value=${text} onInput=${(e) => setText(e.currentTarget.value)}></textarea>
    ${plan.rows.length
      ? html`<ul class="rows nutr-preview food-cat__pasted" aria-label="Что будет записано" aria-live="polite">${plan.rows.map((row) => html`<${PasteRow} key=${row.line} row=${row} />`)}</ul>`
      : null}
    <div class="sheet__section">
      <label class="sheet__label" for="food-instr">Инструкция для ChatGPT</label>
      <p class="muted nutr-small">Отправьте её один раз в чат, где считаете еду. На «добавь блюдо в каталог» ChatGPT ответит блоком для вставки.</p>
      <textarea id="food-instr" class="input nutr-instr food-cat__instr" readonly value=${CHATGPT_FOOD_INSTRUCTION}></textarea>
      <button type="button" class="btn btn--block" onClick=${() => copyText(CHATGPT_FOOD_INSTRUCTION)}>Скопировать инструкцию</button>
    </div>
  <//>`;
}

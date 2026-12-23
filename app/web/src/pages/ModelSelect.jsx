import React, { useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Settings } from "../icons.js";
import { ModelSelector } from "../ui/AiModelSelector.jsx";
import { GENERIC_MARK, SITE_MARK } from "../ui/brandPaths.js";
import { isEnter } from "../ui/keys.js";
import { useLayer } from "../ui/layers.js";
import { brandIcon } from "../ui/ModelBrand.jsx";
import { MarksLegend, ModelMarks, PRICE_TEXT, columnOrder, markKinds, markWords } from "../ui/ModelMarks.jsx";
import { bareProviderName } from "../ui/modelBrands.js";
import { useMediaQuery } from "../ui/pointer.js";
import { asset } from "../ui/primitives.jsx";

/** What the owner's selector says, in the page's words (its `labels`; the placeholder is the button's own words, below). */
export const SELECTOR_LABELS = {
  models: "模型",
  providers: "模型来源",
  search: "搜索模型",
  empty: "没有匹配的模型",
  emptyProvider: "没有可选的模型",
  emptyCatalog: "没有可选的模型",
  close: "关闭",
  effort: "思考程度",
  more: "更多模型",
  low: "更快",
  high: "想得更深",
};
/** Where the menu is a sheet at the bottom of the screen: the selector's own rule (`presentation: 'auto'`), said again for the page's part. */
export const SHEET_QUERY = "(max-width: 600px)";
/** A zero-width space: what makes two rows (or two sources) of the same name two ids — the selector's search reads its ids too, so a key
 * (a provider's UUID, "site") is never one: it would be found by what is typed. */
const APART = "​";
/** The site's own source: the app's mark (its picture, else the selector's speech bubble). */
const SITE_ICON = { iconUrl: asset("assets/agent-family-mark-v2.png"), mark: SITE_MARK };

/** A source without a logo: the first character of its name, a leading 我的 aside (so 「我的中转站」 shows 中, not the 我 of every 我的…). */
const tabInitial = (name) => [...bareProviderName(name)][0] ?? "";

/**
 * What stands under a row's name: why it cannot be chosen (its marks are icons in the row: `decorate` below); else, for a site model, who
 * processes what is said to it (`processor`: docs/design/2026-12-16-admin-models-and-services.md — the picker says who processes it; without
 * a name to say, nothing of it), and that the words may train a model;
 * none.
 */
const processedLine = (row) =>
  [
    row.processor && `由 ${row.processor} 处理`,
    row.processor && row.standInVendor && `出故障时由 ${row.standInVendor} 处理`,
    row.trains && "内容可能用于训练",
  ]
    .filter(Boolean)
    .join("，") || undefined;
export const rowDescription = (row) => (row.disabled && row.reason ? row.reason : processedLine(row));

/** Ids from names: each name once, a second of the same name with a zero-width space more. */
function namer() {
  const used = new Set();
  return (name) => {
    let id = name;
    while (used.has(id)) id += APART;
    used.add(id);
    return id;
  };
}

/**
 * Our groups and rows as the selector's providers and models: one source a group (named by the group's `name`, else its `label`; its logo
 * the app's own for `logo: "site"`, else its brand's, else none — its first character), one model a row (its name, why it cannot be chosen
 * under it, its `terms` as keywords, its brand's logo, else a chip; its levels with `effort`, at the level it would run at; none: no level
 * to choose, and choosing it closes the menu). A group without rows is a source without models (the selector says so: its own words are
 * put back by `decorate`). `status`: no sources, the selector's empty catalogue saying it. Beside them, for the page's decoration: the
 * group of each source and each model's row and the columns its marks take. → {providers, models, groupOf, rowOf: id → row, idOf: key → id}.
 */
function catalogueOf(groups, status, levelsOf, levelOf) {
  const rowOf = new Map();
  const idOf = new Map();
  const groupOf = new Map();
  const columnsOf = new Map();
  if (status) return { providers: [], models: [], groupOf, rowOf, idOf, columnsOf };
  const sourceId = namer();
  const modelId = namer();
  // The columns: the abilities some row has are columns of the whole list (the marks line up from source to source); the money's only where a group has a price.
  const kindsOf = (options) => options.filter((o) => !o.disabled).flatMap((o) => markKinds(o.marks));
  const abilityColumns = columnOrder().filter((col) => col !== "price" && kindsOf(groups.flatMap((g) => g.options)).includes(col));
  const providers = [];
  const models = [];
  for (const g of groups) {
    const name = g.name ?? g.label;
    const id = sourceId(name);
    groupOf.set(id, g);
    providers.push({ id, name, ...(g.logo === "site" ? SITE_ICON : (brandIcon(g.brand) ?? {})) });
    const columns = kindsOf(g.options).some((k) => k in PRICE_TEXT) ? ["price", ...abilityColumns] : abilityColumns;
    for (const row of g.options) {
      const mid = modelId(row.name);
      rowOf.set(mid, row);
      idOf.set(row.key, mid);
      columnsOf.set(mid, columns);
      // A single required level is still useful information. Show it where the row gives its detail,
      // without opening a slider with nowhere to move or making a choice take another press.
      const offered = levelsOf(row);
      const levels = offered?.length > 1 ? offered : null;
      const description =
        offered?.length === 1 && offered[0].id !== "none" ? [`思考：${offered[0].label}`, processedLine(row)].filter(Boolean).join(" · ") : rowDescription(row);
      models.push({
        id: mid,
        provider: id,
        name: row.name,
        ...(description ? { description } : {}),
        keywords: row.terms ?? [],
        disabled: Boolean(row.disabled),
        ...(brandIcon(row.brand) ?? { mark: GENERIC_MARK }),
        levels: levels ? levels.map((l) => ({ value: l.id, label: l.label })) : [],
        ...(levels ? { defaultEffort: levelOf(row) } : {}),
      });
    }
  }
  return { providers, models, groupOf, rowOf, idOf, columnsOf };
}

/**
 * A model picker: the owner's model selector (ui/AiModelSelector.jsx), told our groups as its sources (a rail of them, the site's first)
 * and our rows as its models. Its button says `current` (else `placeholder`): given to it as its placeholder, and written on its button
 * where it would say the chosen row's name instead (ui/AiModelSelector.jsx `text`). At most 600 px wide (`SHEET_QUERY`, the selector's own
 * rule) its menu is a sheet rising from the bottom (the selector's own, a modal dialog: the page behind inert, a mask, a close button, Esc
 * going back layer by layer) no taller than 45 % of what is visible (styles.css), and Back closes it as it closes the app's own layers.
 *
 * The page decorates the selector's open menu after each of its drawings (`decorate`; each piece a stop-gap for what the selector cannot be
 * told yet, named where it is made): each row's marks as the icons of ui/ModelMarks.jsx, before its radio mark, with their legend under the
 * list; a thin scrollbar thumb at the list's right while it can scroll; a gear for 管理供应商; a source's own words when it has no models;
 * a logoless source's first character after 我的.
 *
 * - `value`: the key of the current choice (its row is the checked one), or null; `current`: {name} the button says, or null.
 * - `groups`: [{id, label, name, logo, brand, options, empty}] — `name` its source's (else `label`), `logo` "site" for the app's own (else
 *   `brand`'s), `empty` what it says without rows. A row: {key, name, brand, marks, terms (lower-case words it is found by), disabled,
 *   reason (why it cannot be chosen)}.
 * - `id` (its button's), `labelledBy` (the field's label: the button reads "label value"), `label` (its own name instead), `describedBy`,
 *   `required` (`aria-required`).
 * - `status`: what the menu says while what can be chosen is read; `note`: what choosing here means beyond this place (the button's
 *   description and tooltip); `onManage()`: what its gear (管理供应商) does — the menu closed first.
 * - `effort` (where a thinking level is chosen with the model): {levelsOf(row) → [{id, label}] | null, levelOf(row) → the level it runs at,
 *   onChange(key, level, row)}. A row with fewer than two levels is chosen as without `effort` (`onChange`) and the menu closes. One with
 *   two or more is chosen in the menu and its levels open at once (beside its pill; on a phone a second sheet): nothing is saved yet; a
 *   level confirmed saves the model with it (`effort.onChange`, once) and closes everything; the levels put away, the model stays chosen,
 *   saved at the level it would run at when the menu closes. `reset`: a new value puts the menu back on `value` (a save refused).
 * - `disabled`: it cannot be opened (a disabled button); `busy`: its choice is being saved — it opens nothing, yet keeps the focus.
 * - `onOpen()` when it opens, `onClose()` when it closes; `onChange(key, row)` when another row is chosen.
 */
export function ModelSelect({
  id,
  labelledBy,
  label,
  describedBy,
  required = false,
  value = null,
  current = null,
  placeholder = "请选择模型",
  groups = [],
  status = null,
  note = null,
  effort = null,
  reset = 0,
  disabled = false,
  busy = false,
  onManage = null,
  onOpen,
  onClose,
  onChange,
}) {
  const ownId = useId();
  const noteId = useId();
  const triggerId = id ?? ownId;
  const phone = useMediaQuery(SHEET_QUERY);
  const [open, setOpen] = useState(false);
  // Whether the levels' slider is open: read from the selector's drawing (it says nothing of it).
  const [sliding, setSliding] = useState(false);
  // A model chosen in this opening whose level is not saved yet ({key, level}: saved when the menu closes).
  const pending = useRef(null);
  const selector = useRef(null);
  const templates = useRef(null);

  const levelsOf = (row) => effort && row && !row.disabled ? effort.levelsOf(row) : null;
  const levelOf = (row) => effort.levelOf(row);
  const catalogue = catalogueOf(groups, status, levelsOf, levelOf);
  const rowByKey = (key) => catalogue.rowOf.get(catalogue.idOf.get(key)) ?? null;
  const currentRow = rowByKey(value);
  const text = current?.name ?? placeholder;
  // (Told again only where something changed: a model chosen in the menu stays the selector's own until it is saved.)
  const options = {
    providers: catalogue.providers,
    models: catalogue.models,
    value: catalogue.idOf.get(value),
    effort: levelsOf(currentRow)?.length > 1 ? levelOf(currentRow) : undefined,
    disabled,
    variant: "plain",
    labels: { ...SELECTOR_LABELS, ...(status ? { emptyCatalog: status } : {}), placeholder: text },
  };
  const latest = useRef(null);
  // (The rows last shown: what a choice made in the menu is found in, also once it closed and is told it is reading again.)
  const shown = useRef(catalogue);
  if (!status) shown.current = catalogue;
  latest.current = { catalogue, shown: shown.current, value, effort, onChange, onManage, options };

  // A save refused: the menu back on what is saved.
  const [resetSeen, setResetSeen] = useState(reset);
  if (reset !== resetSeen) {
    setResetSeen(reset);
    pending.current = null;
  }
  useLayoutEffect(() => {
    if (reset === 0) return;
    const { value: saved, effort: level } = latest.current.options;
    selector.current?.update({ value: saved, effort: level });
  }, [reset]);

  /** The selector's open menu, and its levels (a menu closing stays a moment, its ids taken away: never that one). */
  const liveMenu = () => selector.current?.el.querySelector(':scope > .ams-popup[id$="-main"]') ?? null;
  const liveSlider = () => selector.current?.el.querySelector(':scope > .ams-popup[id$="-sub"]') ?? null;

  /**
   * The page's decoration of the open menu, after each of the selector's drawings (and React's): made once on each element it draws, so it
   * changes nothing the second time; gone with the menu.
   */
  const decorate = () => {
    const sel = selector.current;
    const menu = liveMenu();
    const kept = templates.current;
    setSliding(Boolean(liveSlider()));
    if (!sel || !menu || !kept) return;
    const { catalogue: cat, onManage: manage } = latest.current;
    const template = (key) => kept.querySelector(`[data-template="${key}"]`);
    // Upstream gap (a source without a logo shows its name's first character): the one after 我的.
    for (const tab of menu.querySelectorAll('[role="tab"]')) {
      // Give the rail's pictures the same data-brand as on the providers page, so the two deep violets can be
      // lightened on a dark surface. Read the bundled picture: two providers can be named alike at different addresses.
      const icon = tab.querySelector(".ams-icon");
      if (icon) {
        if (icon.tagName === "IMG" && !icon.dataset.brand) {
          const source = cat.providers.find((p) => p.iconUrl === icon.getAttribute("src"));
          const brand = cat.groupOf.get(source?.id)?.brand;
          if (brand) icon.dataset.brand = brand;
        }
        continue;
      }
      const initial = tabInitial(tab.title);
      if (initial && tab.textContent !== initial) tab.textContent = initial;
    }
    // Use the same id as onValueChange, including when a search leaves just one of two
    // identically named models or the tab itself shares its name with another provider.
    const rows = [...menu.querySelectorAll('.ams-list > [role="option"]')];
    const kinds = new Set();
    for (const row of rows) {
      const id = row.dataset.modelId;
      const entry = cat.rowOf.get(id);
      if (!entry) continue;
      if (!entry.disabled) for (const kind of markKinds(entry.marks)) kinds.add(kind);
      if (row.dataset.decorated === id) continue;
      row.dataset.decorated = id;
      // Upstream gap (no slot in a row for more than its logo): the marks go after the name and its level pill, before the radio mark.
      const marks = template(`marks-${cat.models.findIndex((m) => m.id === id)}`);
      if (marks && !row.querySelector(":scope > .model-marks")) row.insertBefore(marks.firstElementChild.cloneNode(true), row.querySelector(":scope > .ams-dot"));
      // The selector knows only the name. A compact row must still disclose every ability to
      // keyboard and screen-reader users, including the two behind the count.
      if (!entry.disabled && entry.marks?.length) {
        const words = markWords(entry.marks);
        row.title = [entry.name, ...words].join(" · ");
        if (words.length > 4) row.setAttribute("aria-label", row.title);
      }
      const reason = row.querySelector(".ams-text > .ams-small");
      if (reason && entry.reason) reason.title = entry.reason;
    }
    // Upstream gap (one `emptyProvider` for every source): a source without models says its own words (尚未开放, 还没有添加供应商…).
    const tab = menu.querySelector('.ams-rail > [role="tab"][aria-selected="true"]');
    const sources = tab ? cat.providers.filter((p) => p.name === tab.title).map((p) => p.id) : [];
    const search = menu.querySelector('input[role="combobox"]');
    const empty = menu.querySelector('.ams-list > .ams-empty[role="status"]');
    const own = sources.length === 1 ? cat.groupOf.get(sources[0])?.empty : null;
    if (empty && own && !search?.value.trim() && empty.textContent !== own) empty.textContent = own;
    // Their legend, under the list: the abilities of the rows shown.
    const legendKinds = [...kinds].filter((k) => !(k in PRICE_TEXT)).join(" ");
    const legend = menu.querySelector(":scope > .model-legend");
    if ((legend?.dataset.kinds ?? null) !== (legendKinds || null)) {
      legend?.remove();
      const full = template("legend")?.firstElementChild;
      if (full && legendKinds) {
        const fresh = full.cloneNode(true);
        for (const word of fresh.querySelectorAll("[data-kind]")) if (!kinds.has(word.dataset.kind)) word.remove();
        fresh.dataset.kinds = legendKinds;
        menu.append(fresh);
      }
    }
    // Upstream gap (the list hides its scrollbar): a thin thumb at the list's right while it can scroll.
    const list = menu.querySelector(".ams-pane > .ams-list");
    if (list) {
      let thumb = list.parentElement.querySelector(":scope > .model-select-thumb");
      if (!thumb) {
        thumb = document.createElement("span");
        thumb.className = "model-select-thumb";
        thumb.setAttribute("aria-hidden", "true");
        list.after(thumb);
        const place = () => {
          const over = list.scrollHeight - list.clientHeight;
          thumb.hidden = over <= 1;
          if (over <= 1) return;
          const height = Math.max(24, (list.clientHeight * list.clientHeight) / list.scrollHeight);
          thumb.style.setProperty("--thumb-h", `${height}px`);
          thumb.style.setProperty("--thumb-top", `${list.offsetTop + (list.scrollTop / over) * (list.clientHeight - height)}px`);
        };
        list.addEventListener("scroll", place, { passive: true });
        thumb.place = place;
      }
      thumb.place();
    }
    // Upstream gap (no place for an action): the gear for 管理供应商, at the foot of the rail (on a phone, at the end of its row).
    const grid = menu.querySelector(":scope > .ams-grid");
    if (grid && manage && !grid.querySelector(":scope > .model-select-manage")) {
      const gear = template("manage").cloneNode(true);
      gear.removeAttribute("data-template");
      gear.addEventListener("click", () => {
        sel.close();
        latest.current.onManage?.();
      });
      // (Enter and Space press the gear itself: the selector, which hears every key in its menu, would take them for its row.)
      gear.addEventListener("keydown", (event) => {
        if (isEnter(event) || event.key === " ") event.stopPropagation();
      });
      grid.append(gear);
    }
  };
  // (Once more after this render: the templates it copies from are drawn by now.)
  useLayoutEffect(() => {
    if (open) decorate();
  });

  // Back closes the levels' sheet first, then the model sheet, as it closes the app's own layers (ui/layers.js). Upstream gap: Back is the
  // page's. That is all these layers do: the sheets are the selector's own modal dialogs — the page behind inert by the browser, their mask,
  // their Esc — and the page makes nothing inert itself. (It once did, around the menu a layer had been given: the selector draws its menu
  // anew when told something while open — the reading, then the rows — and the page then made the live menu inert beside the levels, so a
  // tap on it fell through to the dimmed page and closed everything: the owner's report, a tap on the level chip closing the picker.)
  const sheetRef = useRef(null);
  const sliderRef = useRef(null);
  useLayoutEffect(() => {
    sheetRef.current = liveMenu();
    sliderRef.current = liveSlider();
  });
  useLayer(sheetRef, { active: phone && open, onClose: () => selector.current?.close(), returnTo: () => selector.current?.trigger, autofocus: false });
  useLayer(sliderRef, { active: phone && open && sliding, onClose: () => selector.current?.closeSub(), returnTo: () => liveMenu()?.querySelector(".ams-pill"), autofocus: false });

  // Upstream gap (a press in the menu beside the levels puts them away, `closeSub(false)`, leaving the focus on the slider it takes away —
  // then nowhere, and the page would put it back somewhere, maybe outside the menu, which closes it): such a press first puts the focus on
  // the pill. (A popover's only: a sheet's levels cover the menu, and a press on their mask puts them away with the focus on the pill.)
  useLayoutEffect(() => {
    if (!open || phone) return undefined;
    const keep = (event) => {
      const menu = liveMenu();
      const slider = liveSlider();
      if (!menu || !slider || slider.contains(event.target) || !menu.contains(event.target)) return;
      menu.querySelector(".ams-pill")?.focus({ preventScroll: true });
    };
    window.addEventListener("pointerdown", keep, true);
    return () => window.removeEventListener("pointerdown", keep, true);
  }, [open, phone]);

  const onValueChange = (chosenId, model, level) => {
    const { shown: now, value: saved, onChange: changed } = latest.current;
    const row = now.rowOf.get(chosenId);
    if (!row) return;
    if (!model.levels?.length) {
      // No level to choose: the selector has closed; chosen, saved.
      pending.current = null;
      if (row.key !== saved) changed?.(row.key, row);
      return;
    }
    // Its levels open at once: the selector keeps the menu open with the model chosen and waits for a press on its pill. Nothing is
    // saved until a level is confirmed, or the menu closes.
    pending.current = { key: row.key, level, row };
    liveMenu()?.querySelector('[aria-checked="true"] .ams-pill')?.click();
  };
  const onEffortChange = (level) => {
    const { shown: now, effort: levelled } = latest.current;
    const row = now.rowOf.get(selector.current?.value);
    pending.current = null;
    if (row) levelled?.onChange(row.key, level, row);
  };
  const onOpenChange = (nowOpen) => {
    setOpen(nowOpen);
    if (nowOpen) {
      onOpen?.();
      return;
    }
    setSliding(false);
    onClose?.();
    // (After the selector's own say: a level confirmed closes the menu first and is told just after, and that one is the one saved.)
    queueMicrotask(() => {
      const left = pending.current;
      pending.current = null;
      const { value: saved, effort: levelled } = latest.current;
      const row = left && levelled ? left.row : null;
      if (row && !(left.key === saved && left.level === levelled.levelOf(row))) levelled.onChange(left.key, left.level, row);
    });
  };

  return (
    <>
      <ModelSelector
        handle={selector}
        options={options}
        text={text}
        busy={busy}
        decorate={decorate}
        trigger={{
          id: triggerId,
          "aria-labelledby": labelledBy ? `${labelledBy} ${triggerId}` : null,
          "aria-label": labelledBy ? null : label ?? null,
          "aria-describedby": [describedBy, note ? noteId : null].filter(Boolean).join(" ") || null,
          "aria-required": required ? "true" : null,
          title: [current?.name, note].filter(Boolean).join("\n") || null,
        }}
        onValueChange={onValueChange}
        onEffortChange={onEffortChange}
        onOpenChange={onOpenChange}
      />
      {/* What the decoration copies from, while the menu is open (drawn by React, hidden): each model's marks, the legend, the gear. */}
      {open &&
        createPortal(
          <span ref={templates} className="model-select-templates" hidden>
            {catalogue.models.map((m, i) => {
              const row = catalogue.rowOf.get(m.id);
              const columns = catalogue.columnsOf.get(m.id);
              return !row.disabled && columns.length > 0 ? (
                <span key={m.id} data-template={`marks-${i}`}>
                  <ModelMarks marks={row.marks ?? []} columns={columns} />
                </span>
              ) : null;
            })}
            <span data-template="legend">
              <MarksLegend kinds={columnOrder()} />
            </span>
            <button type="button" data-template="manage" className="model-select-manage" aria-label="管理供应商" title="管理供应商">
              <Settings size={16} aria-hidden="true" />
            </button>
          </span>,
          document.body,
        )}
      {/* (The note, the button's description: kept out of the line the button stands in, whose words a reader may copy.) */}
      {note && createPortal(<span id={noteId} hidden>{note}</span>, document.body)}
    </>
  );
}

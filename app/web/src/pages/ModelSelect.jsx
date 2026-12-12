import React, { useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Settings } from "../icons.js";
import { ModelSelector } from "../ui/AiModelSelector.jsx";
import { brandPath } from "../ui/brandPaths.js";
import { useLayer } from "../ui/layers.js";
import { ModelBrand } from "../ui/ModelBrand.jsx";
import { isEnter } from "../ui/keys.js";
import { MarksLegend, ModelMarks, PRICE_TEXT, columnOrder, markKinds } from "../ui/ModelMarks.jsx";
import { bareProviderName } from "../ui/modelBrands.js";
import { COARSE_QUERY, useMediaQuery } from "../ui/pointer.js";
import { BrandMark } from "../ui/primitives.jsx";
import { sheetFrameFor } from "../ui/visualViewport.js";

/** What the owner's selector says, in the page's words (its `labels`; the placeholder is the button's own words, below). */
export const SELECTOR_LABELS = { models: "模型", providers: "模型来源", search: "搜索模型", empty: "没有匹配的模型", effort: "思考程度", more: "更多模型", low: "更快", high: "想得更深" };
/** The mark of a row whose brand has none the selector can draw: an empty one (its place kept; the page lays its own logo over it). */
const NO_MARK = "M0 0";
/** Where the menu is a sheet at the bottom of the screen (the width the plain Select's sheet starts at too: ui/popover.js). */
export const SHEET_QUERY = "(max-width: 480px)";
/** A zero-width space: what makes two rows of the same name two ids (the selector's search reads its ids too; this adds nothing to find). */
const APART = "​";
/** The logo of the site's own tab (the app's mark): a key of the templates, beside the brands'. */
const SITE_LOGO = "site";

/** A tab without a logo: the first character of its name, a leading 我的 aside (so 「我的中转站」 shows 中, not the 我 of every 我的…). */
const tabInitial = (name) => [...bareProviderName(name)][0] ?? "";

/** What stands under a row's name: why it cannot be chosen (its marks are icons in the row: `decorate` below); none. */
export const rowDescription = (row) => (row.disabled && row.reason ? row.reason : undefined);

/**
 * Our groups and rows as the selector's providers and models: one provider a group (its tab named by the group's `name`, else its `label`;
 * its `mark` (one path) or its brand's), one model a row (its name, why it cannot be chosen under it, its `terms` as keywords, its own
 * brand's mark), and a group without rows one row that cannot be chosen, saying its `empty`. `status`: the one row, and no tabs. Beside them,
 * for the page's own decoration of the selector's menu: each tab's logo (`logo`: the site's, a brand, or none) and each model's `entry` (its
 * row, its brand, the columns its marks take). → {providers, models, entries, rowOf: id → row, idOf: key → id}.
 */
function catalogueOf(groups, status) {
  const used = new Set();
  const take = (name) => {
    let id = name;
    while (used.has(id)) id += APART;
    used.add(id);
    return id;
  };
  const rowOf = new Map();
  const idOf = new Map();
  if (status) return { providers: [], models: [{ id: take(status), name: status, disabled: true }], entries: [{ row: null }], rowOf, idOf };
  // The columns: the abilities some row has are columns of the whole list (the marks line up from tab to tab); the money's only where a group has a price.
  const kindsOf = (options) => options.filter((o) => !o.disabled).flatMap((o) => markKinds(o.marks));
  const all = groups.flatMap((g) => g.options);
  const abilityColumns = columnOrder().filter((col) => col !== "price" && kindsOf(all).includes(col));
  const providers = groups.map((g) => {
    const mark = g.mark ?? brandPath(g.brand);
    return { id: g.id, name: g.name ?? g.label, ...(mark ? { mark } : {}), logo: g.logo ?? g.brand ?? null };
  });
  const entries = [];
  const models = groups.flatMap((g) => {
    if (g.options.length === 0) {
      entries.push({ row: null });
      return [{ id: take(g.empty), provider: g.id, name: g.empty, disabled: true, mark: NO_MARK }];
    }
    const columns = kindsOf(g.options).some((k) => k in PRICE_TEXT) ? ["price", ...abilityColumns] : abilityColumns;
    return g.options.map((row) => {
      const id = take(row.name);
      rowOf.set(id, row);
      idOf.set(row.key, id);
      entries.push({ row, columns });
      const description = rowDescription(row);
      return { id, provider: g.id, name: row.name, ...(description ? { description } : {}), keywords: row.terms ?? [], disabled: Boolean(row.disabled), mark: brandPath(row.brand) ?? NO_MARK };
    });
  });
  return { providers, models, entries, rowOf, idOf };
}

/** The selector's search: the letters typed, in order, in a model's id, name or keywords (its own `matches`, said again to know its rows). */
const matches = (model, query) => {
  const text = [model.id, model.name, ...(model.keywords || [])].join(" ").toLowerCase();
  let at = 0;
  for (const c of query) {
    const pos = text.indexOf(c, at);
    if (pos < 0) return false;
    at = pos + 1;
  }
  return true;
};
/** The models the selector's list shows now, by their place in `models` (its own rule: the matches of what is typed, else the tab shown's). */
const shownOf = (catalogue, provider, query) =>
  catalogue.models.flatMap((m, i) => ((catalogue.providers.length === 0 || (query ? matches(m, query) : m.provider === provider)) ? [i] : []));

/** Makes `row` the row the keyboard is on (its mark and the search's pointer to it; none: nothing). */
function markActive(menu, row) {
  for (const other of menu.querySelectorAll('.ams-list > [role="option"][aria-selected="true"]')) if (other !== row) other.setAttribute("aria-selected", "false");
  const search = menu.querySelector('input[role="combobox"]');
  if (!row) {
    search?.removeAttribute("aria-activedescendant");
    return;
  }
  row.setAttribute("aria-selected", "true");
  search?.setAttribute("aria-activedescendant", row.id);
  row.scrollIntoView?.({ block: "nearest" });
}

/**
 * A model picker: the owner's model selector (ui/AiModelSelector.jsx), told our groups as its providers (a rail of tabs, the site's first)
 * and our rows as its models. Its button says `current` (else `placeholder`): given to it as its placeholder, and written on its button
 * where it would say the chosen row's name instead (ui/AiModelSelector.jsx `text`). Under 480 px wide (`SHEET_QUERY`) its menu is a sheet
 * at the bottom of the screen over the page dimmed and made inert (styles.css `.model-select`: our rules over its placement), the rail of
 * tabs on top, Back closing it (ui/layers.js).
 *
 * The page decorates the selector's open menu after each of its drawings (`decorate`; each piece a stop-gap for what the selector cannot be
 * told yet, named where it is made): the logos of the rail (the app's own mark for the site's tab, a provider's brand, else the first
 * character of its name) and of the rows; each row's marks as the icons of ui/ModelMarks.jsx, after its name and its level pill, before its
 * radio mark, with their legend under the list; a thin scrollbar thumb at the list's right while it can scroll; a gear for 管理供应商.
 *
 * - `value`: the key of the current choice (its row is the checked one), or null; `current`: {name} the button says, or null.
 * - `groups`: [{id, label, name, mark, logo, brand, options, empty}] — `name` its tab's (else `label`), `mark` its tab's for the selector (one
 *   path on a 24 × 24 canvas, else `brand`'s), `logo` "site" for the app's own (else `brand`'s), `empty` what it says without rows. A row:
 *   {key, name, brand, marks, terms (lower-case words it is found by), disabled, reason (why it cannot be chosen)}.
 * - `id` (its button's), `labelledBy` (the field's label: the button reads "label value"), `label` (its own name instead), `describedBy`,
 *   `required` (`aria-required`).
 * - `status`: the one row while what can be chosen is read; `note`: what choosing here means beyond this place (the button's description
 *   and tooltip); `onManage()`: what its gear (管理供应商) does — the menu closed first.
 * - `effort` (where a thinking level is chosen with the model): {levelsOf(row) → [{id, label}] | null, levelOf(row) → the level it runs at,
 *   onChange(key, level, row)}. A row with fewer than two levels is chosen as without `effort` (`onChange`) and the menu closes. One with
 *   two or more: on a desktop, as the selector has it — chosen at once (`onChange`), the menu staying open with that row's levels on its
 *   pill (the selector has one set: they are told it for the row checked), a level confirmed there (`effort.onChange`) closing it; on a
 *   phone, nothing is saved yet: its levels' slider rises at once as a second sheet over the model sheet, a level confirmed there is saved
 *   with the model (`effort.onChange`) and closes both; put away (Esc, Back, a tap on the dimmed model sheet), the model stays chosen at the
 *   level it would run at, saved so when the menu closes. `reset`: a new value puts the menu back on `value` (a save refused).
 * - `disabled`: it cannot be opened (a disabled button); `busy`: its choice is being saved — it opens nothing, yet keeps the focus.
 * - `onOpen()` when it opens; `onChange(key, row)` when another row is chosen.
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
  onChange,
}) {
  const ownId = useId();
  const noteId = useId();
  const triggerId = id ?? ownId;
  const phone = useMediaQuery(SHEET_QUERY);
  const finger = useMediaQuery(COARSE_QUERY);
  const [open, setOpen] = useState(false);
  // Whether the selector's levels (its slider) are open: read from its drawing (it says nothing of it).
  const [sliding, setSliding] = useState(false);
  // In this opening (with `effort`): the row checked in the menu and its level; on a phone, a model chosen whose level is not saved yet
  // ({key, level}: saved when the menu closes), and whether its slider is to rise once the menu shows that row.
  const [chosen, setChosen] = useState(null);
  const [level, setLevel] = useState(null);
  const pending = useRef(null);
  const rise = useRef(false);
  const [resetSeen, setResetSeen] = useState(reset);
  if (reset !== resetSeen) {
    setResetSeen(reset);
    setChosen(null);
    setLevel(null);
    pending.current = null;
    rise.current = false;
  }
  const selector = useRef(null);
  const templates = useRef(null);
  // While something is typed: the tab browsed before the search (put back when it is cleared), and whether rows are hidden (the keys then ours).
  const searchFrom = useRef(null);
  const scoped = useRef(false);

  const catalogue = catalogueOf(groups, status);
  const rowByKey = (key) => catalogue.rowOf.get(catalogue.idOf.get(key)) ?? null;
  const levelsOf = (row) => {
    const offered = effort && row && !row.disabled ? effort.levelsOf(row) : null;
    return offered && offered.length > 1 ? offered : null;
  };
  const panelKey = chosen ?? value;
  const panelRow = rowByKey(panelKey);
  const panelLevels = levelsOf(panelRow);
  const levels = panelLevels ? panelLevels.map((l) => ({ value: l.id, label: l.label })) : [];
  const text = current?.name ?? placeholder;
  const options = {
    providers: catalogue.providers.map(({ logo: _logo, ...p }) => p),
    models: catalogue.models,
    value: catalogue.idOf.get(panelKey),
    levels,
    effort: levels.length ? (level ?? effort.levelOf(panelRow)) : undefined,
    // With levels to choose, a row chosen keeps the menu open whatever the row before had (the page closes it for a row without).
    closeOnSelect: effort && levels.length === 0 ? false : undefined,
    disabled,
    variant: "plain",
    labels: { ...SELECTOR_LABELS, placeholder: text },
  };
  const latest = useRef(null);
  latest.current = { catalogue, value, effort, onChange, onManage, phone, panelKey, rowByKey };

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
    // Upstream gap (image marks): a mark is one path; the app's logos are pictures. The logo is laid over the selector's own mark (styles.css).
    const putLogo = (where, key, size) => {
      if (where.dataset.logo === key) return;
      const node = template(`logo-${size}-${key}`);
      if (!node) return;
      where.querySelector(":scope > .model-select-logo")?.remove();
      // (A tab the selector wrote a first character in, having no mark of it: the logo stands instead.)
      for (const child of [...where.childNodes]) if (child.nodeType === Node.TEXT_NODE) child.remove();
      const logo = node.cloneNode(true);
      logo.className = "model-select-logo";
      logo.removeAttribute("data-template");
      where.prepend(logo);
      where.dataset.logo = key;
    };
    menu.querySelectorAll('[role="tab"]').forEach((tab, i) => {
      const p = cat.providers[i];
      if (!p) return;
      if (p.logo && template(`logo-tab-${p.logo}`)) putLogo(tab, p.logo, "tab");
      // (A tab without a mark is the selector's first character of the whole name: the one after 我的 instead.)
      else if (!tab.querySelector("svg") && tab.textContent !== tabInitial(p.name)) tab.textContent = tabInitial(p.name);
    });
    // The rows: the selector's own, in its order — matched by place and name to the models shown (none decorated where they disagree).
    const search = menu.querySelector('input[role="combobox"]');
    const shown = shownOf(cat, sel.provider, (search?.value ?? "").trim().toLowerCase());
    const rows = [...menu.querySelectorAll('.ams-list > [role="option"]')];
    rows.forEach((row, i) => {
      const at = shown[i];
      const model = cat.models[at];
      const entry = cat.entries[at];
      if (!model || row.querySelector(".ams-name")?.textContent !== model.name || !entry?.row) return;
      if (row.dataset.decorated === String(at)) return;
      row.dataset.decorated = String(at);
      putLogo(row, entry.row.brand ?? "generic", "row");
      // Upstream gap (no slot in a row): the marks go after the name and its level pill, before the radio mark.
      const marks = template(`marks-${at}`);
      if (marks && !row.querySelector(":scope > .model-marks")) row.insertBefore(marks.firstElementChild.cloneNode(true), row.querySelector(":scope > .ams-dot"));
      const reason = row.querySelector(".ams-text > .ams-small");
      if (reason && entry.row.reason) reason.title = entry.row.reason;
    });
    // Upstream gap (search results are not scoped per provider): while something is typed the menu looks as when browsing, filtered — the
    // rail keeps the sources with a match (in their order; the gear stays), the list the matches of the source shown (the first source with
    // one when the one shown has none); cleared, every tab is back and the one shown before the search. The selector lists every match:
    // the others are hidden here, and the keys that move over its rows are the page's meanwhile (`onScopedKey` below).
    const tabs = [...menu.querySelectorAll('[role="tab"]')];
    const query = (search?.value ?? "").trim();
    const hide = (el, hidden) => (hidden ? el.setAttribute("data-search-hidden", "") : el.removeAttribute("data-search-hidden"));
    scoped.current = Boolean(query) && cat.providers.length > 0;
    if (scoped.current) {
      searchFrom.current ??= sel.provider;
      const sources = new Set(shown.map((at) => cat.models[at].provider));
      if (!sources.has(sel.provider)) {
        const first = cat.providers.findIndex((p) => sources.has(p.id));
        if (first >= 0) {
          // (Its press draws the menu again, which decorates it again.)
          tabs[first]?.click();
          return;
        }
      }
      tabs.forEach((tab, i) => hide(tab, !sources.has(cat.providers[i]?.id)));
      rows.forEach((row, i) => hide(row, cat.models[shown[i]]?.provider !== sel.provider));
      // The keyboard's row: never a hidden one.
      const here = rows.find((row) => row.getAttribute("aria-selected") === "true");
      if (!here || here.hasAttribute("data-search-hidden")) markActive(menu, rows.find((row) => !row.hasAttribute("data-search-hidden")));
    } else {
      for (const el of [...tabs, ...rows]) if (el.hasAttribute("data-search-hidden")) hide(el, false);
      const before = searchFrom.current;
      searchFrom.current = null;
      if (before && before !== sel.provider) {
        const back = cat.providers.findIndex((p) => p.id === before);
        if (back >= 0) {
          tabs[back]?.click();
          return;
        }
      }
    }

    // Their legend, under the list: the abilities of the rows shown.
    const kinds = new Set();
    rows.forEach((row, i) => {
      const entry = cat.entries[shown[i]];
      if (!row.hasAttribute("data-search-hidden") && entry?.row && !entry.row.disabled) for (const kind of markKinds(entry.row.marks)) kinds.add(kind);
    });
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
    // Upstream gap (hidden scrollbars): a thin thumb at the list's right while it can scroll.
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
    // A phone: a model chosen with levels has its slider rise (its pill pressed) once the menu shows it.
    if (rise.current && !liveSlider()) {
      const pill = menu.querySelector('[aria-checked="true"] .ams-pill');
      if (pill) {
        rise.current = false;
        pill.click();
      }
    }
  };

  // (Its decoration once more after this render: the templates it copies from are drawn by now, after the selector's own effects ran.)
  useLayoutEffect(() => {
    if (open) decorate();
  });

  // A sheet stands on the visible part of the screen (above the keyboard, whatever dvh says): its place and height, on the selector's element.
  useLayoutEffect(() => {
    const root = selector.current?.el;
    if (!phone || !open || !root) return undefined;
    const vars = ["--sheet-h", "--sheet-bottom", "--sheet-inset"];
    const place = () => {
      const frame = sheetFrameFor(window.visualViewport, window.innerHeight, null);
      const values = [frame && `${frame.height}px`, frame && `${frame.bottom}px`, frame?.keyboard ? "0px" : null];
      vars.forEach((name, i) => (values[i] ? root.style.setProperty(name, values[i]) : root.style.removeProperty(name)));
    };
    place();
    window.visualViewport?.addEventListener("resize", place);
    window.visualViewport?.addEventListener("scroll", place);
    return () => {
      window.visualViewport?.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("scroll", place);
      for (const name of vars) root.style.removeProperty(name);
    };
  }, [phone, open]);

  // Upstream gap (a menu inside the page, no layer): on a phone the sheets are the app's layers — Back closes the levels' sheet first, then
  // the model sheet (ui/layers.js) — and everything around the menu is inert while the sheet is up.
  const sheetRef = useRef(null);
  const sliderRef = useRef(null);
  useLayoutEffect(() => {
    sheetRef.current = liveMenu();
    sliderRef.current = liveSlider();
  });
  useLayer(sheetRef, { active: phone && open, inPage: true, onClose: () => selector.current?.close(), returnTo: () => selector.current?.trigger, autofocus: false });
  useLayer(sliderRef, { active: phone && open && sliding, inPage: true, onClose: () => selector.current?.closeSub(), returnTo: () => liveMenu()?.querySelector(".ams-pill"), autofocus: false });

  // While rows and tabs are hidden by a search (above), the keys that move over them go over those shown only — ↑ / ↓ / Home / End in the
  // search over its rows (Enter takes the one the keyboard is on), and on a tab over the tabs — and the selector, which would go over all of
  // them, never hears them (in the capture phase, before its own handler: it leaves a key already spent alone).
  useLayoutEffect(() => {
    const root = selector.current?.el;
    if (!open || !root) return undefined;
    const onScopedKey = (event) => {
      const menu = liveMenu();
      const search = menu?.querySelector('input[role="combobox"]');
      if (!scoped.current || !search || event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
      const shownIn = (selector) => [...menu.querySelectorAll(selector)].filter((el) => !el.hasAttribute("data-search-hidden"));
      const step = (list, at) => {
        const last = list.length - 1;
        return { ArrowDown: at < 0 || at === last ? 0 : at + 1, ArrowUp: at <= 0 ? last : at - 1, Home: 0, End: last }[event.key];
      };
      if (event.target.getAttribute("role") === "tab") {
        const tabs = shownIn('[role="tab"]');
        const to = step(tabs, tabs.indexOf(event.target));
        if (to === undefined || tabs.length === 0) return;
        event.preventDefault();
        tabs[to].focus({ preventScroll: true });
        tabs[to].click();
        return;
      }
      if (event.target !== search) return;
      const rows = shownIn('.ams-list > [role="option"]');
      const at = rows.findIndex((row) => row.getAttribute("aria-selected") === "true");
      const to = step(rows, at);
      // (Home and End move in what is typed.)
      if (to !== undefined && event.key !== "Home" && event.key !== "End") {
        event.preventDefault();
        if (rows.length) markActive(menu, rows[to]);
      } else if (isEnter(event)) {
        event.preventDefault();
        rows[at]?.click();
      }
    };
    root.addEventListener("keydown", onScopedKey, true);
    return () => root.removeEventListener("keydown", onScopedKey, true);
  }, [open]);

  // Upstream gap (a press in the menu puts the levels away, `closeSub(false)`, leaving the focus on the slider it takes away — then nowhere,
  // and the page would put it back somewhere, maybe outside the menu, which closes it): such a press first puts the focus on the pill.
  useLayoutEffect(() => {
    if (!open) return undefined;
    const keep = (event) => {
      const menu = liveMenu();
      const slider = liveSlider();
      if (!menu || !slider || slider.contains(event.target) || !menu.contains(event.target)) return;
      menu.querySelector(".ams-pill")?.focus({ preventScroll: true });
    };
    window.addEventListener("pointerdown", keep, true);
    return () => window.removeEventListener("pointerdown", keep, true);
  }, [open]);

  // On a phone's touch screen no keyboard rises over the sheet: the selector puts the focus in its search each time it opens or is told
  // something new while open (what can be chosen, read at each opening), so it goes to the tab shown then (a tap on the search focuses it).
  // Upstream gap (autofocus).
  const signature = JSON.stringify(options);
  useLayoutEffect(() => {
    if (!open || !phone || !finger || sliding) return;
    const menu = liveMenu();
    if (menu && document.activeElement === menu.querySelector('input[role="combobox"]')) menu.querySelector('[role="tab"][aria-selected="true"]')?.focus({ preventScroll: true });
  }, [open, phone, finger, signature]);

  const onValueChange = (chosenId) => {
    const { catalogue: now, panelKey: before, value: saved, effort: levelled, onChange: changed, phone: sheet } = latest.current;
    const row = now.rowOf.get(chosenId);
    if (!row) return;
    const choices = levelsOf(row);
    if (levelled && !choices) {
      // No level to choose: chosen, saved, closed (against what is saved or on its way: on a phone nothing chosen before was).
      pending.current = null;
      selector.current?.close();
      if (row.key !== (sheet ? saved : before)) changed?.(row.key, row);
      return;
    }
    if (levelled && sheet) {
      // A phone: its levels' slider rises; nothing is saved until a level is confirmed (or the menu closes).
      const at = levelled.levelOf(row);
      pending.current = row.key === saved ? null : { key: row.key, level: at };
      rise.current = true;
      setChosen(row.key);
      setLevel(null);
      return;
    }
    if (levelled) {
      setChosen(row.key);
      setLevel(null);
    }
    if (row.key !== before) changed?.(row.key, row);
  };
  const onEffortChange = (next) => {
    const { panelKey: key, effort: levelled, rowByKey: find } = latest.current;
    pending.current = null;
    setLevel(next);
    levelled?.onChange(key, next, find(key));
  };
  const onOpenChange = (nowOpen) => {
    setOpen(nowOpen);
    if (nowOpen) {
      onOpen?.();
      return;
    }
    rise.current = false;
    searchFrom.current = null;
    scoped.current = false;
    setChosen(null);
    setLevel(null);
    setSliding(false);
    // (After the selector's own say: a level confirmed closes the menu first and is told just after, and that one is the one saved.)
    queueMicrotask(() => {
      const left = pending.current;
      pending.current = null;
      if (left) latest.current.effort?.onChange(left.key, left.level, latest.current.rowByKey(left.key));
    });
  };

  // What the decoration copies from (drawn by React, hidden): each model's marks, the logos of the rail and the rows, the legend, the gear.
  const tabLogos = new Set(catalogue.providers.map((p) => p.logo).filter(Boolean));
  const rowLogos = new Set(catalogue.entries.flatMap((e) => (e.row ? [e.row.brand ?? "generic"] : [])));
  const logoOf = (key, size) => (key === SITE_LOGO ? <BrandMark size={size + 2} /> : <ModelBrand brand={key === "generic" ? null : key} size={size} />);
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
      {/* What the decoration copies from, while the menu is open: kept out of the line the button stands in (its words), as the note is. */}
      {open &&
        createPortal(
          <span ref={templates} className="model-select-templates" hidden>
            {catalogue.entries.map((entry, i) =>
              entry.row && !entry.row.disabled && entry.columns.length > 0 ? (
                <span key={i} data-template={`marks-${i}`}>
                  <ModelMarks marks={entry.row.marks ?? []} columns={entry.columns} />
                </span>
              ) : null,
            )}
            {[...tabLogos].map((key) => (
              <span key={`tab-${key}`} data-template={`logo-tab-${key}`}>
                {logoOf(key, 18)}
              </span>
            ))}
            {[...rowLogos].map((key) => (
              <span key={`row-${key}`} data-template={`logo-row-${key}`}>
                {logoOf(key, 16)}
              </span>
            ))}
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
      {/* The page dimmed under a phone's sheet: a press on it is a press outside the menu, which closes it. */}
      {phone && open && createPortal(<div className="model-select-scrim" aria-hidden="true" />, document.body)}
    </>
  );
}

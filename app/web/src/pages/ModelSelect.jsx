import React, { useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check } from "../icons.js";
import { ModelSelector } from "../ui/AiModelSelector.jsx";
import { brandPath } from "../ui/brandPaths.js";
import { bareProviderName } from "../ui/modelBrands.js";
import { composing, isEnter, isEscape } from "../ui/keys.js";
import { markWords } from "../ui/ModelMarks.jsx";
import { COARSE_QUERY, useMediaQuery } from "../ui/pointer.js";
import { sheetFrameFor } from "../ui/visualViewport.js";

/** What the owner's selector says, in the page's words (its `labels`; the placeholder is the button's own words, below). */
export const SELECTOR_LABELS = { models: "模型", providers: "模型来源", search: "搜索模型", empty: "没有匹配的模型", effort: "思考程度", more: "更多模型", low: "更快", high: "想得更深" };
/** The mark of a row whose brand has none the selector can draw: an empty one (its place kept, so the names line up; the selector would draw its provider's). */
const NO_MARK = "M0 0";
/** Where the menu is a sheet at the bottom of the screen (the width the plain Select's sheet starts at too: ui/popover.js). */
export const SHEET_QUERY = "(max-width: 480px)";
/** A zero-width space: what makes two rows of the same name two ids (the selector's search reads its ids too; this adds nothing to find). */
const APART = "​";

/** A tab without a mark: the first character of its name, a leading 我的 aside (so 「我的中转站」 shows 中, not the 我 of every 我的…). */
const tabInitial = (name) => [...bareProviderName(name)][0] ?? "";

/** What stands under a row's name: why it cannot be chosen, else its marks in words (免费 · 看图 · 思考 · 工具); none. */
export const rowDescription = (row) => (row.disabled && row.reason ? row.reason : markWords(row.marks ?? []).join(" · ")) || undefined;

/**
 * Our groups and rows as the selector's providers and models: one provider a group (its tab named by the group's `name`, else its `label`;
 * its `mark` (one path) or its brand's, else its first character — `tabInitial`), one model a row (its name, `rowDescription` under it, its
 * `terms` as keywords, its own brand's mark), and a group without rows one row that cannot be chosen, saying its `empty`. `status`: the one
 * row, and no tabs. → {providers, models, rowOf: id → row, idOf: key → id}.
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
  if (status) return { providers: [], models: [{ id: take(status), name: status, disabled: true }], rowOf, idOf };
  const providers = groups.map((g) => {
    const mark = g.mark ?? brandPath(g.brand);
    return { id: g.id, name: g.name ?? g.label, ...(mark ? { mark } : {}) };
  });
  const models = groups.flatMap((g) => {
    if (g.options.length === 0) return [{ id: take(g.empty), provider: g.id, name: g.empty, disabled: true, mark: NO_MARK }];
    return g.options.map((row) => {
      const id = take(row.name);
      rowOf.set(id, row);
      idOf.set(row.key, id);
      const description = rowDescription(row);
      return { id, provider: g.id, name: row.name, ...(description ? { description } : {}), keywords: row.terms ?? [], disabled: Boolean(row.disabled), mark: brandPath(row.brand) ?? NO_MARK };
    });
  });
  return { providers, models, rowOf, idOf };
}

/**
 * The levels of a model chosen on a phone: a second sheet risen over the model sheet (which stays beneath, dimmed), the model's
 * levels as a plain list, the one it runs at marked, each a finger's height. It lives in the selector's own element (`container`), so
 * that a press or the focus in it is no press "outside" for the selector; and in the top layer above the selector's menu (a popover of
 * its own) where the browser has one. Its keys are its own: none reaches the selector. A level chosen (a tap, Enter) → `onChoose(id)`;
 * the dimmed part, Esc → `onDismiss()`.
 */
function LevelSheet({ container, model, levels, current, onChoose, onDismiss }) {
  const listId = useId();
  const layer = useRef(null);
  const list = useRef(null);
  const [at, setAt] = useState(current);
  const latest = useRef(null);
  latest.current = { at, levels, onChoose, onDismiss };
  useLayoutEffect(() => {
    const el = layer.current;
    try {
      el.showPopover?.();
    } catch {
      // (Already shown, or no top layer: it stands above the menu by its z-index.)
    }
    list.current?.focus({ preventScroll: true });
    const onKey = (event) => {
      event.stopPropagation();
      if (composing(event)) return;
      const { at: now, levels: all } = latest.current;
      const i = Math.max(0, all.findIndex((l) => l.id === now));
      const to = { ArrowDown: Math.min(all.length - 1, i + 1), ArrowUp: Math.max(0, i - 1), Home: 0, End: all.length - 1 }[event.key];
      if (to !== undefined) {
        event.preventDefault();
        setAt(all[to].id);
      } else if (isEnter(event) || event.key === " ") {
        event.preventDefault();
        latest.current.onChoose(now);
      } else if (isEscape(event)) {
        event.preventDefault();
        latest.current.onDismiss();
      } else if (event.key === "Tab") {
        event.preventDefault();
      }
    };
    el.addEventListener("keydown", onKey);
    return () => el.removeEventListener("keydown", onKey);
  }, []);
  return createPortal(
    <div ref={layer} className="model-level-layer" popover="manual">
      <div className="model-level-scrim" aria-hidden="true" onClick={onDismiss} />
      <div className="model-level-sheet" role="dialog" aria-label={`思考程度：${model}`}>
        <p className="model-level-title">
          思考程度<span className="model-level-model">{model}</span>
        </p>
        <div ref={list} className="model-level-list" role="listbox" aria-label="思考程度" tabIndex={-1} aria-activedescendant={`${listId}-${at}`}>
          {levels.map((l) => (
            <div
              key={l.id}
              id={`${listId}-${l.id}`}
              role="option"
              aria-selected={l.id === current}
              className={`model-level-option${l.id === at ? " active" : ""}`}
              onClick={() => onChoose(l.id)}
            >
              <span>{l.label}</span>
              {l.id === current && <Check size={18} aria-hidden="true" />}
            </div>
          ))}
        </div>
      </div>
    </div>,
    container,
  );
}

/**
 * A model picker: the owner's model selector (ui/AiModelSelector.jsx), told our groups as its providers (a rail of tabs, the site's first)
 * and our rows as its models. Its button says `current` (else `placeholder`): given to it as its placeholder, and written on its button
 * where it would say the chosen row's name instead (ui/AiModelSelector.jsx `text`). Under 480 px wide (`SHEET_QUERY`) its menu is a sheet
 * at the bottom of the screen over the page dimmed (styles.css `.model-select`: our rules over its placement), the rail of tabs on top.
 *
 * - `value`: the key of the current choice (its row is the checked one), or null; `current`: {name} the button says, or null.
 * - `groups`: [{id, label, name, mark, brand, options, empty}] — `name` its tab's (else `label`), `mark` its tab's (one path on a 24 × 24
 *   canvas), else `brand`'s, `empty` what it says without rows. A row: {key, name, brand, marks, terms (lower-case words it is found by), disabled, reason (why it cannot be chosen)}.
 * - `id` (its button's), `labelledBy` (the field's label: the button reads "label value"), `label` (its own name instead), `describedBy`,
 *   `required` (`aria-required`).
 * - `status`: the one row while what can be chosen is read; `footer`: what stands under the button (outside the selector); `note`: what
 *   choosing here means beyond this place (the button's description and tooltip).
 * - `effort` (where a thinking level is chosen with the model): {levelsOf(row) → [{id, label}] | null, levelOf(row) → the level it runs at,
 *   onChange(key, level, row)}. A row with fewer than two levels is chosen as without `effort` (`onChange`) and the menu closes. One with
 *   two or more: on a desktop, as the selector has it — chosen at once (`onChange`), the menu staying open with that row's levels on its
 *   pill (the selector has one set: they are told it for the row checked), a level confirmed there (`effort.onChange`) closing it; on a
 *   phone, nothing is saved yet: its levels rise as a second sheet (`LevelSheet`), a level chosen there is saved with the model
 *   (`effort.onChange`) and closes both; put away, the model stays chosen at the level it would run at, saved so when the menu closes.
 *   `reset`: a new value puts the menu back on `value` (a save refused).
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
  footer = null,
  note = null,
  effort = null,
  reset = 0,
  disabled = false,
  busy = false,
  onOpen,
  onChange,
}) {
  const ownId = useId();
  const noteId = useId();
  const triggerId = id ?? ownId;
  const phone = useMediaQuery(SHEET_QUERY);
  const finger = useMediaQuery(COARSE_QUERY);
  const [open, setOpen] = useState(false);
  // In this opening (with `effort`): the row checked in the menu and its level; on a phone, whether its level sheet is up, and a model
  // chosen there whose level is not saved yet ({key, level}: saved when the menu closes).
  const [chosen, setChosen] = useState(null);
  const [level, setLevel] = useState(null);
  const [levelSheet, setLevelSheet] = useState(false);
  const pending = useRef(null);
  const [resetSeen, setResetSeen] = useState(reset);
  if (reset !== resetSeen) {
    setResetSeen(reset);
    setChosen(null);
    setLevel(null);
    setLevelSheet(false);
    pending.current = null;
  }
  const selector = useRef(null);

  const catalogue = catalogueOf(groups, status);
  const rowByKey = (key) => catalogue.rowOf.get(catalogue.idOf.get(key)) ?? null;
  const levelsOf = (row) => {
    const offered = effort && row && !row.disabled ? effort.levelsOf(row) : null;
    return offered && offered.length > 1 ? offered : null;
  };
  const panelKey = chosen ?? value;
  const panelRow = rowByKey(panelKey);
  const panelLevels = levelsOf(panelRow);
  // (On a phone the selector is told no levels: the level sheet is ours.)
  const levels = !phone && panelLevels ? panelLevels.map((l) => ({ value: l.id, label: l.label })) : [];
  const panelLevel = panelLevels ? (level ?? effort.levelOf(panelRow)) : undefined;
  const text = current?.name ?? placeholder;
  const options = {
    providers: catalogue.providers,
    models: catalogue.models,
    value: catalogue.idOf.get(panelKey),
    levels,
    effort: levels.length ? panelLevel : undefined,
    // With levels to choose, a row chosen keeps the menu open whatever the row before had (the page closes it for a row without).
    closeOnSelect: effort && (phone || levels.length === 0) ? false : undefined,
    disabled,
    variant: "plain",
    labels: { ...SELECTOR_LABELS, placeholder: text },
  };
  const latest = useRef(null);
  latest.current = { catalogue, value, effort, onChange, phone, panelKey, rowByKey };

  // A sheet stands on the visible part of the screen (above the keyboard, whatever dvh says): its place and greatest height, on the selector's element.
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

  /** The selector's open menu (a menu closing stays a moment, its ids taken away: never that one). */
  const liveMenu = () => selector.current?.el.querySelector(':scope > .ams-popup[id$="-main"]') ?? null;
  // On a phone's touch screen no keyboard rises over the sheet: the selector puts the focus in its search each time it opens or is told
  // something new while open (what can be chosen, read at each opening), so it goes to the tab shown then (a tap on the search focuses it).
  const signature = JSON.stringify(options);
  useLayoutEffect(() => {
    if (!open || !phone || !finger || levelSheet) return;
    const menu = liveMenu();
    if (menu && document.activeElement === menu.querySelector('input[role="combobox"]')) menu.querySelector('[role="tab"][aria-selected="true"]')?.focus({ preventScroll: true });
  }, [open, phone, finger, signature]);

  /** Back into the menu after the level sheet: its tab shown (on a touch screen no keyboard rises), else its search. */
  const backToMenu = () => {
    const menu = liveMenu();
    const target = (finger ? menu?.querySelector('[role="tab"][aria-selected="true"]') : null) ?? menu?.querySelector('input[role="combobox"]') ?? selector.current?.trigger;
    target?.focus({ preventScroll: true });
  };
  const chooseLevel = (next) => {
    const { panelKey: key, rowByKey: find, effort: levelled } = latest.current;
    pending.current = null;
    setLevelSheet(false);
    selector.current?.close();
    levelled?.onChange(key, next, find(key));
  };
  const dismissLevels = () => {
    setLevelSheet(false);
    backToMenu();
  };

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
      // A phone: its levels rise; nothing is saved until one is chosen (or the menu closes).
      const at = levelled.levelOf(row);
      pending.current = row.key === saved ? null : { key: row.key, level: at };
      setChosen(row.key);
      setLevel(at);
      setLevelSheet(true);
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
    setLevel(next);
    levelled?.onChange(key, next, find(key));
  };
  const onOpenChange = (nowOpen) => {
    setOpen(nowOpen);
    if (nowOpen) {
      onOpen?.();
      return;
    }
    const left = pending.current;
    pending.current = null;
    setChosen(null);
    setLevel(null);
    setLevelSheet(false);
    if (left) latest.current.effort?.onChange(left.key, left.level, latest.current.rowByKey(left.key));
  };

  return (
    <>
      <ModelSelector
        handle={selector}
        options={options}
        tabText={catalogue.providers.map((p) => (p.mark ? null : tabInitial(p.name)))}
        text={text}
        busy={busy}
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
      {/* (The note, the button's description: kept out of the line the button stands in, whose words a reader may copy.) */}
      {note && createPortal(<span id={noteId} hidden>{note}</span>, document.body)}
      {footer && <div className="model-select-foot">{footer}</div>}
      {/* The page dimmed under a phone's sheet: a press on it is a press outside the menu, which closes it. */}
      {phone && open && createPortal(<div className="model-select-scrim" aria-hidden="true" />, document.body)}
      {phone && open && levelSheet && panelLevels && selector.current?.el && (
        <LevelSheet container={selector.current.el} model={panelRow.name} levels={panelLevels} current={panelLevel} onChoose={chooseLevel} onDismiss={dismissLevels} />
      )}
    </>
  );
}

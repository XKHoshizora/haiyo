// The model picker as a person uses it: the owner's model selector (src/vendor/hoshizora-design/ai-model-selector.mjs, through
// src/ui/AiModelSelector.jsx and src/pages/ModelSelect.jsx), the real one. Its open menu is a panel (role dialog; on a phone a <dialog>)
// in the picker's own host: a rail of tabs (one per group: the site's models, each of my providers; while something is typed, those with a
// match), a search, and the list of the tab shown, each row a model (its name, the words under it, `aria-checked` on the chosen one;
// `aria-selected` is where the keyboard is) — or, with none, a status saying why. A closed menu has its ids taken away at once (and goes:
// tests/setup.js): what is read here is the live one (`[id$="-main"]`). The pill of the chosen row opens the levels, a slider in a panel of
// its own (`[id$="-sub"]`).
import { fireEvent } from "@testing-library/react";

/** The open menu (none: null). */
export const pickerPanel = () => document.querySelector('.ams-popup[id$="-main"]');
/** Its list of models. */
export const pickerList = () => pickerPanel()?.querySelector('[role="listbox"]') ?? null;
/** Its search. */
export const pickerSearch = () => pickerPanel()?.querySelector('input[role="combobox"]') ?? null;
/** The rows it shows (disabled ones included); what it says with none (else null). */
export const pickerRows = () => [...(pickerList()?.querySelectorAll('[role="option"]') ?? [])];
export const pickerEmpty = () => pickerList()?.querySelector('[role="status"]')?.textContent ?? null;
/** A row's name, and the words under it (why it cannot be chosen). */
export const rowName = (row) => row?.querySelector(".ams-name")?.textContent;
export const rowNote = (row) => row?.querySelector(".ams-text > .ams-small")?.textContent ?? "";
/** The row the keyboard is on; the chosen (checked) row. */
export const activeRow = () => pickerRows().find((r) => r.getAttribute("aria-selected") === "true") ?? null;
export const checkedRow = () => pickerRows().find((r) => r.getAttribute("aria-checked") === "true") ?? null;
/** Its tabs (in its rail: while something is typed, those with a match); the one shown; one by its name. */
export const pickerTabs = () => [...(pickerPanel()?.querySelectorAll('[role="tablist"] > [role="tab"]') ?? [])];
export const shownTab = () => pickerTabs().find((t) => t.getAttribute("aria-selected") === "true")?.getAttribute("aria-label") ?? null;
export const tabNamed = (name) => pickerTabs().find((t) => t.getAttribute("aria-label") === name) ?? null;
/** Shows the tab `name` (a click on it). */
export const showTab = (name) => fireEvent.click(tabNamed(name));

/** The first row `match` takes: among the rows shown, else on each other tab in turn (shown by a click on it); undefined when no tab has one. */
export function findPickerRow(match) {
  const here = pickerRows().find(match);
  if (here) return here;
  for (const name of pickerTabs().map((t) => t.getAttribute("aria-label"))) {
    if (name === shownTab()) continue;
    showTab(name);
    const row = pickerRows().find(match);
    if (row) return row;
  }
  return undefined;
}
/** The row named `name`, on whichever tab holds it. */
export const pickerRow = (name) => findPickerRow((r) => rowName(r) === name);

/**
 * What the menu lists, [tab, [rowText(row), …]]: each tab's rows in the rail's order (each tab shown by a click on it; the tab shown before
 * is shown again after); a tab without rows, [tab, what it says]. While something is typed, the tabs with a match and the matches of each.
 * Without tabs: [[null, rows]], or [] when it says it has none.
 */
export function pickerTabsShown(rowText) {
  const read = () => (pickerRows().length === 0 && pickerEmpty() !== null ? pickerEmpty() : pickerRows().map(rowText));
  if (pickerTabs().length === 0) return pickerEmpty() !== null ? [] : [[null, read()]];
  const before = shownTab();
  const out = pickerTabs()
    .map((t) => t.getAttribute("aria-label"))
    .map((name) => {
      showTab(name);
      return [name, read()];
    });
  if (before) showTab(before);
  return out;
}
/** A row as a list says it: its name, in brackets when it cannot be chosen. */
export const rowText = (row) => (row.getAttribute("aria-disabled") === "true" ? `(${rowName(row)})` : rowName(row));

/** Types `text` into the search. */
export const typeInPicker = (text) => {
  const input = pickerSearch();
  input.value = text;
  fireEvent.input(input);
};

/** The chosen row's level pill; the open levels' slider; the level it is at (its words). */
export const levelPill = () => pickerList()?.querySelector(".ams-pill") ?? null;
export const levelSlider = () => document.querySelector('.ams-popup[id$="-sub"] input[type="range"]');
export const sliderLevel = () => levelSlider()?.getAttribute("aria-valuetext") ?? null;
/** Moves the open slider to the level at `index` (as a drag would, previewing it). */
export const slideTo = (index) => {
  const input = levelSlider();
  input.value = String(index);
  fireEvent.input(input);
};
/** Confirms the level the slider is at (a click on it, as on its notch). */
export const confirmLevel = () => fireEvent.click(levelSlider());

/** The picker's button a field's <label> (its text `label`) is for, within `root` (the document by default); null when there is none. */
export const pickerButton = (label, root = document) => {
  const field = [...root.querySelectorAll("label")].find((l) => l.textContent === label);
  return field ? document.getElementById(field.htmlFor) : null;
};

/** The marks of a row, in order: each one's word (the money's text, an ability's name). */
export const rowMarks = (row) => [...(row?.querySelectorAll(".model-marks .model-mark:not(.model-gap)") ?? [])].map((m) => m.getAttribute("aria-label") ?? m.textContent);

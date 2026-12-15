// The owner's model selector (vendor/hoshizora-design/ai-model-selector.mjs) as a React component: made once on its host, told every
// change of its options through its own `update`, destroyed when it goes; its callbacks reach the latest ones the page gave. What the
// page itself says of its button — its id (a field's <label for>, `openModelChoice`), its name or label, its description, that the form
// needs it, its words — is put on the component's own button (`trigger`, `text`) after every change, from outside the module (its
// `trigger` and `title` elements: the words are set only where the page's differ from the component's, which are the chosen model's name
// or the placeholder). The page may decorate its open menu (`decorate`: after each of its drawings, each update, each render). Outside it
// too, on the host, in the capture phase so the component never sees them: the keys of an input method's composition (ui/keys.js
// `composing`: an Enter or Esc that confirms or cancels a candidate, Safari's keyCode 229 included, which the component, reading only
// `isComposing`, would take), and, while the page saves (`busy`), the presses and keys that would open it (its button keeps the focus,
// aria-disabled; the component's own `disabled` would drop it). Its theme is the page's (the class `light` / `dark` on <html>,
// ui/theme.js); its font and colours the page's (`--ams-font` and its other custom properties, styles.css `.model-select`). All of it goes
// with the component's element when it is destroyed.
import React, { useLayoutEffect, useRef } from "react";
import { AiModelSelector } from "../vendor/hoshizora-design/ai-model-selector.mjs";
import { composing } from "./keys.js";

/**
 * Keep the very id the selector closes over for a press. Only modelRow sees both the model
 * and its freshly appended option, including a disabled one (which is absent from list.rows).
 * After a search neither the displayed words nor the position identifies that option. Do this
 * in the wrapper so the owner's selector stays byte for byte the one we received.
 */
class SelectorWithRowIds extends AiModelSelector {
  modelRow(list, model) {
    super.modelRow(list, model);
    list.el.lastElementChild.dataset.modelId = model.id;
  }
}

/**
 * - `options`: the component's own (models, providers, value, effort, labels, disabled, variant…), data only — `update` is told only
 *   those that changed.
 * - `onValueChange(id, model, effort)`, `onEffortChange(value)`, `onOpenChange(open)`: what the person does (never what `update` does).
 * - `trigger`: attributes of its button ({id, "aria-label", …}; null or undefined: none — its own id stays unless one is given);
 *   `text`: its words (null: the component's own).
 * - `decorate()`: called after each change of its drawing (a MutationObserver on its element), each update and each render of the page:
 *   what the page adds to its open menu (it must change nothing when already done: what it adds is a change of the drawing too).
 * - `busy`: it opens nothing, yet keeps the focus (aria-disabled, aria-busy).
 * - `handle`: a ref given the instance while it lives (`close()`, `isOpen`).
 */
/** Each option as text, to tell which changed. */
const partsOf = (options) => Object.fromEntries(Object.entries(options).map(([key, value]) => [key, JSON.stringify(value)]));

export function ModelSelector({ options, trigger = {}, text = null, decorate = null, busy = false, onValueChange, onEffortChange, onOpenChange, handle = null, className = "" }) {
  const host = useRef(null);
  const made = useRef(null);
  const told = useRef(null);
  const latest = useRef(null);
  latest.current = { options, trigger, text, decorate, busy, onValueChange, onEffortChange, onOpenChange };
  const signature = JSON.stringify(options);

  /** Its button as the page says it. */
  const dress = () => {
    const selector = made.current;
    if (!selector) return;
    const { trigger: attributes, text: words, busy: saving } = latest.current;
    const button = selector.trigger;
    for (const [name, value] of Object.entries({ ...attributes, "aria-disabled": saving ? "true" : null, "aria-busy": saving ? "true" : null })) {
      if (value === null || value === undefined || value === false) {
        if (name !== "id") button.removeAttribute(name);
      } else if (button.getAttribute(name) !== String(value)) button.setAttribute(name, String(value));
    }
    if (words !== null && selector.title.textContent !== words) selector.title.textContent = words;
    latest.current.decorate?.();
  };

  useLayoutEffect(() => {
    const root = host.current;
    const selector = new SelectorWithRowIds(root, {
      ...latest.current.options,
      onValueChange: (id, model, effort) => {
        latest.current.onValueChange?.(id, model, effort);
        dress();
      },
      onEffortChange: (value) => latest.current.onEffortChange?.(value),
      onOpenChange: (open) => {
        latest.current.onOpenChange?.(open);
        dress();
      },
    });
    made.current = selector;
    told.current = partsOf(latest.current.options);
    if (handle) handle.current = selector;
    dress();
    const onKey = (event) => {
      if (composing(event)) event.stopPropagation();
      else if (latest.current.busy && event.target === selector.trigger && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const onPress = (event) => {
      if (!latest.current.busy || !selector.trigger.contains(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
    };
    root.addEventListener("keydown", onKey, true);
    root.addEventListener("click", onPress, true);
    // Every drawing of its (a menu opened, a tab shown, a search typed): the page's decoration, once more — at once after a press or a
    // letter typed (their own handlers have drawn by then: the decoration is there before the next paint), and after any other drawing.
    const drawn = typeof MutationObserver === "function" ? new MutationObserver(() => latest.current.decorate?.()) : null;
    drawn?.observe(selector.el, { childList: true, subtree: true });
    const redecorate = () => latest.current.decorate?.();
    root.addEventListener("click", redecorate);
    root.addEventListener("input", redecorate);
    return () => {
      drawn?.disconnect();
      root.removeEventListener("click", redecorate);
      root.removeEventListener("input", redecorate);
      root.removeEventListener("keydown", onKey, true);
      root.removeEventListener("click", onPress, true);
      made.current = null;
      if (handle) handle.current = null;
      selector.destroy();
    };
  }, []);

  // Told again only what changed (an `update` rebuilds an open menu, and its search starts again; what it is not told it keeps — a model
  // chosen in it, a source browsed).
  useLayoutEffect(() => {
    if (!made.current) return;
    const before = told.current;
    const now = partsOf(latest.current.options);
    const patch = {};
    for (const key of new Set([...Object.keys(before), ...Object.keys(now)])) if (before[key] !== now[key]) patch[key] = latest.current.options[key];
    told.current = now;
    if (Object.keys(patch).length === 0) return;
    // Upstream gap (an update closes an open menu and opens it again: it would slide out and in): told something new while open (what
    // can be chosen, arriving after the menu opened saying it is reading), it is redrawn in place — the old menu gone at once, the new
    // one without its entrance (styles.css `.model-select[data-redraw]`), for two frames.
    const root = host.current;
    const redraw = made.current.isOpen;
    if (redraw) root.setAttribute("data-redraw", "");
    made.current.update(patch);
    if (redraw) requestAnimationFrame(() => requestAnimationFrame(() => root.removeAttribute("data-redraw")));
    dress();
  }, [signature]);
  useLayoutEffect(dress);

  return <span ref={host} className={`model-select${className ? ` ${className}` : ""}`} />;
}

// Shared by the keyboard tests: a storage of this test's own for ui/kbdFlags.js (never the page's localStorage), and the check that a composer textarea
// carries nothing of the lift.

/** A localStorage-like store in memory. */
export function memoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => void m.set(k, String(v)),
    removeItem: (k) => void m.delete(k),
  };
}

/** What of the lift a field still carries: its attribute, its offset property, and the transform / opacity the stylesheet's lift rule would give it. */
export function liftLeft(field) {
  const style = getComputedStyle(field);
  return {
    lifted: field.hasAttribute("data-lifted"),
    offset: field.style.getPropertyValue("--composer-lift"),
    transform: style.transform === "none" ? "" : style.transform,
    opacity: style.opacity === "1" ? "" : style.opacity,
  };
}
export const NO_LIFT = { lifted: false, offset: "", transform: "", opacity: "" };

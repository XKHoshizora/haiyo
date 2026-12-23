import { MARK, READABLE_KEYS, WHOLE_TOKEN } from "../../src/words/lock.ts";

/** What "open" means in TypeScript, for the tests that hold migration 177's `words_open` to the lock. The service asks the database. */
const whole = new RegExp(WHOLE_TOKEN, "g");
const readable: ReadonlySet<string> = new Set(READABLE_KEYS);

/** Whether a stored string has words that are not locked: anything but white space beside its whole tokens. */
export const textIsOpen = (stored: string): boolean => /[^ \t\r\n]/.test(stored.includes(MARK) ? stored.replace(whole, "") : stored);

/** The same of a stored JSON value: any string but under a readable key. */
export function bodyIsOpen(stored: unknown, key = ""): boolean {
  if (typeof stored === "string") return !readable.has(key) && textIsOpen(stored);
  if (Array.isArray(stored)) return stored.some((v) => bodyIsOpen(v, key));
  if (typeof stored !== "object" || stored === null) return false;
  return Object.entries(stored).some(([k, v]) => bodyIsOpen(v, k));
}

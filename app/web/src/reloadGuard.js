/** Limit each reload reason independently so a page that stays stale cannot loop. */
export const RELOAD_GUARD_MS = 30 * 1000;

export function recentlyReloaded(storage, key, now) {
  let last;
  try {
    last = Number(storage?.getItem(key));
  } catch {
    return false;
  }
  return Boolean(last) && now() - last < RELOAD_GUARD_MS;
}

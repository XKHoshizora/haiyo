/** Dispatchers take their own snapshots so a subscription can change during delivery. */
export function subscribe<T>(listeners: Set<T>, fn: T): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

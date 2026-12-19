/** A task may start more work before it settles. Each task removes itself from the set. */
export async function drainPending(pending: ReadonlySet<Promise<unknown>>): Promise<void> {
  while (pending.size > 0) await Promise.allSettled([...pending]);
}

/** A service is taken as down after this many failures in a row, the last of them this long after the first: a blip of a minute is not. */
export const DOWN_AFTER_FAILURES = 3;
export const DOWN_AFTER_MS = 15 * 60_000;
/** Failures say what a service does for this long after the last: one nobody has asked since (a backup, the first answering again) is not known. */
export const KNOWN_FOR_MS = 60 * 60_000;

export interface Streak<F> {
  failures: number;
  since: number;
  last: number;
  /** Why the last one failed. */
  reason: F;
}

/**
 * The failures in a row of each of several outside services, told as their calls end, so that the operators hear of one that stopped
 * serving the site (admin/alerts.ts): the judgement model's channels (judge/watch.ts), the vendors of the site's models
 * (models/site-rest.ts). Of this process alone: a restart forgets, and the next failures tell again.
 */
export class FailureStreaks<K, F> {
  private readonly streaks = new Map<K, Streak<F>>();

  /** A call to `key` ended: `failure` null for an answer, which ends the streak. */
  saw(key: K, failure: F | null, now = Date.now()): void {
    if (failure === null) {
      this.streaks.delete(key);
      return;
    }
    const before = this.streaks.get(key);
    this.streaks.set(key, { failures: (before?.failures ?? 0) + 1, since: before?.since ?? now, last: now, reason: failure });
  }

  get(key: K): Streak<F> | undefined {
    return this.streaks.get(key);
  }

  /** The services that are down. */
  down(now = Date.now()): Array<Streak<F> & { key: K }> {
    return [...this.streaks]
      .filter(([, s]) => s.failures >= DOWN_AFTER_FAILURES && s.last - s.since >= DOWN_AFTER_MS && now - s.last < KNOWN_FOR_MS)
      .map(([key, s]) => ({ key, ...s }));
  }
}

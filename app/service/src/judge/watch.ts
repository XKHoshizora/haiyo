import type { JudgeFailure } from "./client.ts";

/** A channel is taken as down after this many failures in a row, the last of them this long after the first: a blip of a minute is not. */
export const DOWN_AFTER_FAILURES = 3;
export const DOWN_AFTER_MS = 15 * 60_000;
/** Failures say what a channel does for this long after the last: one nobody has asked since (a backup, the first answering again) is not known. */
export const KNOWN_FOR_MS = 60 * 60_000;

/** A channel that has given no answer for a while: its place in `JUDGE.channels`, and why the last call to it failed. */
export interface DownChannel {
  channel: number;
  reason: JudgeFailure;
}

/**
 * What the calls to the judgement model said of each of its channels (the client tells it: client.ts `createJudge`), so that the
 * operators hear of one that stopped answering (admin/alerts.ts `mailJudgeAlert`). When none answers, everything that waits for a
 * judgement stops without a word to anybody (2026-12-23: the vendor's account was out of money for hours). Of this process alone: a
 * restart forgets, and the next failures tell again.
 */
export class JudgeWatch {
  private readonly streaks = new Map<number, { failures: number; since: number; last: number; reason: JudgeFailure }>();
  private readonly keyless = new Set<number>();

  /** A call to `channel` ended: `failure` null for an answer. One with no place among the calls (`busy`) says nothing of the channel. */
  saw(channel: number, failure: JudgeFailure | null, now = Date.now()): void {
    if (failure === "busy") return;
    if (failure === "key_unset") {
      this.keyless.add(channel);
      return;
    }
    this.keyless.delete(channel);
    if (failure === null) {
      this.streaks.delete(channel);
      return;
    }
    const before = this.streaks.get(channel);
    this.streaks.set(channel, { failures: (before?.failures ?? 0) + 1, since: before?.since ?? now, last: now, reason: failure });
  }

  /** Whether any of the `channels` is left to answer: neither down nor without a key. */
  someLeft(channels: number, now = Date.now()): boolean {
    const down = new Set(this.down(now).map((d) => d.channel));
    return Array.from({ length: channels }, (_, i) => i).some((i) => !down.has(i) && !this.keyless.has(i));
  }

  /** The channels that are down, in the order they are tried. (One without a key is not: the back office's page shows it.) */
  down(now = Date.now()): DownChannel[] {
    return [...this.streaks]
      .filter(([, s]) => s.failures >= DOWN_AFTER_FAILURES && s.last - s.since >= DOWN_AFTER_MS && now - s.last < KNOWN_FOR_MS)
      .map(([channel, s]) => ({ channel, reason: s.reason }))
      .sort((a, b) => a.channel - b.channel);
  }
}

/** Whose work is next, of a kind the service does only a little of at once (in this process: the service runs as a single instance). */
export interface Turns {
  /** Runs `work` for `who` when it is their turn. Nobody is refused: whoever has to wait waits. */
  turn<T>(who: string, work: () => Promise<T>): Promise<T>;
}

/**
 * Turns, `atOnce` at a time. Whoever has none running comes first, and of those whoever has waited longest since their last: somebody who
 * asks for fifty gets no more than somebody who asks for one.
 */
export function createTurns(atOnce: number): Turns {
  const running = new Map<string, number>();
  const waiting = new Map<string, Array<() => void>>();
  let total = 0;
  const next = () => {
    while (total < atOnce && waiting.size > 0) {
      const names = [...waiting.keys()];
      const who = names.find((name) => !running.has(name)) ?? names[0]!;
      const [go, ...rest] = waiting.get(who)!;
      // (Taken out and put back: the last to have had a turn stands last.)
      waiting.delete(who);
      if (rest.length > 0) waiting.set(who, rest);
      running.set(who, (running.get(who) ?? 0) + 1);
      total++;
      go!();
    }
  };
  return {
    async turn(who, work) {
      await new Promise<void>((go) => {
        waiting.set(who, [...(waiting.get(who) ?? []), go]);
        next();
      });
      try {
        return await work();
      } finally {
        total--;
        const left = running.get(who)! - 1;
        if (left > 0) running.set(who, left);
        else running.delete(who);
        next();
      }
    },
  };
}

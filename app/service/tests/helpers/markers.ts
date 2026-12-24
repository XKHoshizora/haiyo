import { ReadMarkers } from "../../src/messages/read-markers.ts";

/**
 * Runs `fn`, which marks `n` times as read: the markers reach the place where they are gathered in the same moment, however long a busy
 * machine takes over the requests that bring them.
 */
export async function inOneMoment<T>(n: number, fn: () => Promise<T>): Promise<T> {
  const mark = ReadMarkers.prototype.mark;
  const arrived: Array<() => void> = [];
  ReadMarkers.prototype.mark = function (...args) {
    return new Promise((resolve) => {
      arrived.push(() => resolve(mark.apply(this, args)));
      if (arrived.length === n) for (const go of arrived) go();
    });
  };
  try {
    return await fn();
  } finally {
    ReadMarkers.prototype.mark = mark;
  }
}

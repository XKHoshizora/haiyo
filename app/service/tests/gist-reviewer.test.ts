import { expect, it, vi } from "vitest";
import { createReviewer, MAX_REVIEWS_AT_ONCE, type ReviewerDeps } from "../src/memory/reviewer.ts";

/** The one social-place query answers no. Let the real queue decide who gets to work, and hold the writer
 * itself so that no timing or database is needed to show that a second reply doesn't wait. */
function reviewer(run: ReviewerDeps["run"]) {
  return createReviewer({
    db: { query: async () => ({ rowCount: 0 }) } as unknown as ReviewerDeps["db"],
    config: { memory: {} } as ReviewerDeps["config"],
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
    setTimer: () => ({ clear() {} }),
    run,
  });
}

const signal = new AbortController().signal;

it("a reply never waits behind another job and the queued job takes the furthest place", async () => {
  let release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  const places: [number, string | undefined][] = [];
  const jobs = reviewer(async (job) => {
    if (job.kind !== "summary") throw new Error();
    places.push([job.upTo, job.replyId]);
    if (job.waiting) {
      job.waiting.started(job.upTo);
      await gate;
      job.waiting.outcome = "made";
    }
  });
  const started = vi.fn();
  const working = jobs.tidy("a", "c", 12, signal, started);
  expect(await jobs.tidy("a", "c", 13, signal, started)).toBe("busy");
  jobs.summarise("a", "d", 10, "earlier");
  expect(await jobs.tidy("a", "d", 21, signal, started, 0, "later")).toBe("busy");
  jobs.summarise("a", "d", 15, "shorter");
  release();
  expect(await working).toBe("made");
  await jobs.idle();
  expect(places).toEqual([[12, undefined], [21, "later"]]);
  expect(started.mock.calls).toEqual([[12]]);
  jobs.close();
});

it("the reviewer cap includes foreground calls and a failed writer returns its slot", async () => {
  let release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  const jobs = reviewer(async () => {
    await gate;
    throw new Error();
  });
  const working = Array.from({ length: MAX_REVIEWS_AT_ONCE }, (_, i) => jobs.tidy(String(i), "c", 1, signal, vi.fn()));
  expect(await jobs.tidy("next", "c", 2, signal, vi.fn())).toBe("busy");
  release();
  expect((await Promise.all(working)).every((result) => result === "failed")).toBe(true);
  expect(await jobs.tidy("next", "c", 2, signal, vi.fn())).toBe("failed");
  jobs.close();
});

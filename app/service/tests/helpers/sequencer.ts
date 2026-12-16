import { readFileSync } from "node:fs";
import path from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";

/**
 * How long each test file took, in ms, as measured in the cloud's shards (tests/durations.json; refresh it with
 * scripts/dev/test-durations.mjs). It only decides where a file runs and when it starts, never whether it runs: a file it
 * does not know (a new one) counts as the median, one it knows that is gone is ignored.
 */
const DURATIONS: Readonly<Record<string, number>> = JSON.parse(readFileSync(new URL("../durations.json", import.meta.url), "utf8"));

function durations(root: string, files: readonly TestSpecification[]): Map<TestSpecification, number> {
  const known = Object.values(DURATIONS).sort((a, b) => a - b);
  const median = known.length > 0 ? known[Math.floor(known.length / 2)]! : 1;
  return new Map(files.map((spec) => [spec, DURATIONS[path.relative(root, spec.moduleId).split(path.sep).join("/")] ?? median]));
}

/** Longest first; ties by file path, so every process orders the same files the same way. */
function longestFirst(files: readonly TestSpecification[], ms: Map<TestSpecification, number>): TestSpecification[] {
  return [...files].sort((a, b) => ms.get(b)! - ms.get(a)! || (a.moduleId < b.moduleId ? -1 : a.moduleId > b.moduleId ? 1 : 0));
}

/**
 * Shards by time, not by count (`--shard=i/n`): each file, longest first, goes to the shard with the least time so far
 * (ties to the lowest shard). Every shard computes the same split from the same files and the same tests/durations.json,
 * so each file runs in exactly one shard. vitest's own split gives each shard as many files, which in the cloud left one
 * shard at 17 minutes and another at 8. Within a process the files start longest first, so that a long file does not start
 * last while the other workers sit idle.
 */
export class DurationSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { index, count } = this.ctx.config.shard!;
    const ms = durations(this.ctx.config.root, files);
    const load = new Array<number>(count).fill(0);
    const mine: TestSpecification[] = [];
    for (const spec of longestFirst(files, ms)) {
      const to = load.indexOf(Math.min(...load));
      load[to]! += ms.get(spec)!;
      if (to === index - 1) mine.push(spec);
    }
    return mine;
  }

  /** Longest first; in an order shuffled by `--sequence.seed` instead when `--sequence.shuffle` asks for one (vitest's own shuffle is not used once a sequencer is given). */
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const ordered = longestFirst(files, durations(this.ctx.config.root, files));
    const { shuffle, seed } = this.ctx.config.sequence;
    if (!shuffle) return ordered;
    // (mulberry32: a small seeded generator, so one seed gives one order.)
    let x = (seed ?? Date.now()) >>> 0;
    const random = (): number => {
      let t = (x = (x + 0x6d2b79f5) >>> 0);
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
    for (let i = ordered.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [ordered[i], ordered[j]] = [ordered[j]!, ordered[i]!];
    }
    return ordered;
  }
}

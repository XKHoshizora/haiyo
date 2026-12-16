import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { TestSpecification } from "vitest/node";
import { baseTestDatabaseUrl, testDatabaseUrl, workerDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { DurationSequencer } from "./helpers/sequencer.ts";

const { db } = useApp();
const nameOf = (url: string) => decodeURIComponent(new URL(url).pathname.slice(1));

describe("each vitest worker has a database of its own", () => {
  it("a file runs against its worker's database, named after TEST_DATABASE_URL's and the worker's number", async () => {
    const worker = Number(process.env.VITEST_POOL_ID);
    expect(worker).toBeGreaterThan(0);
    const { rows } = await db.query<{ name: string }>("select current_database() as name");
    expect(rows[0]!.name).toBe(`${nameOf(baseTestDatabaseUrl())}_w${worker}`);
    expect(testDatabaseUrl()).toBe(workerDatabaseUrl(baseTestDatabaseUrl(), worker));
  });

  it("its commits do not wait for the disk (set on the database, so every connection to it has it)", async () => {
    const { rows } = await db.query<{ synchronous_commit: string }>("show synchronous_commit");
    expect(rows[0]!.synchronous_commit).toBe("off");
  });

  it("a worker's database keeps the rest of TEST_DATABASE_URL: the same server, role and options", () => {
    const base = "postgres://someone:secret@db.example:5433/af_test?sslmode=disable";
    expect(workerDatabaseUrl(base, 3)).toBe("postgres://someone:secret@db.example:5433/af_test_w3?sslmode=disable");
  });
});

describe("shards split by measured time", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const files = (readdirSync(path.join(root, "tests"), { recursive: true }) as string[])
    .filter((f) => f.endsWith(".test.ts"))
    .map((f) => ({ moduleId: path.join(root, "tests", f).split(path.sep).join("/") }) as unknown as TestSpecification);
  // A file the measurements do not know yet (a new one) still runs, as one of median length.
  const unknown = { moduleId: path.join(root, "tests", "not-measured-yet.test.ts").split(path.sep).join("/") } as unknown as TestSpecification;
  const all = [...files, unknown];
  const shardOf = (index: number, count: number) => new DurationSequencer({ config: { root, shard: { index, count } } } as never).shard(all);

  it("every file runs in exactly one shard, however many shards", async () => {
    expect(files.length).toBeGreaterThan(100);
    for (const count of [1, 2, 3, 4, 6]) {
      const runs = new Map<TestSpecification, number>();
      for (let index = 1; index <= count; index++) for (const spec of await shardOf(index, count)) runs.set(spec, (runs.get(spec) ?? 0) + 1);
      expect(runs.size).toBe(all.length);
      expect([...runs.values()].every((n) => n === 1)).toBe(true);
    }
  });

  it("the longest shard is longer than an even share by less than the longest file", async () => {
    const durations = (await import("./durations.json", { with: { type: "json" } })).default as Record<string, number>;
    const ms = (spec: TestSpecification) => durations[path.relative(root, spec.moduleId).split(path.sep).join("/")] ?? 0;
    const total = files.reduce((a, f) => a + ms(f), 0);
    const longest = Math.max(...files.map(ms));
    for (const count of [2, 4, 6]) {
      const loads = await Promise.all(Array.from({ length: count }, async (_, k) => (await shardOf(k + 1, count)).reduce((a, f) => a + ms(f), 0)));
      expect(Math.max(...loads)).toBeLessThanOrEqual(total / count + longest);
    }
  });
});

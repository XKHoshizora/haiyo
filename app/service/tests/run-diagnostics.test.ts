import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { diagnosticsOf, runDiagnostics, storedDiagnostics, writeDiagnostics } from "../src/agents/diagnostics.ts";
import type { Queryable } from "../src/db.ts";

const runId = "r";
const example = {
  version: 9,
  reasoning_left_out: false,
  cache_read_tokens: 3,
  cache_write_tokens: 0,
  promise: { asked: false, followed_up: false, acted: false },
  audio: null,
  reasoning_basis: "saved",
  gist_outcome: null,
  floor_kept: true,
  window_retry: false,
  window_tokens: 16000,
  window_basis: "default",
  output_cap: 9024,
  thinking_allowance: 6976,
  reasoning_asked: "max",
  reasoning_sent: "max",
  system_tokens: 800,
  history_budget: 400,
  tool_reservation: 5000,
  shown_entries: 1,
  summary_backlog: 10,
  summary_carried: false,
  tools_offered: 2,
  tools_removed_for_room: false,
  drawing: "offered",
  tool_rounds: 0,
  forced_final: null,
  plain_fallback: false,
} as const;

describe("what may be kept of a reply", () => {
  it("a plan alone says nothing about what reached a first call, even how many rounds it took", () => {
    const record = diagnosticsOf(example);
    expect(record).toEqual({
      ...example, reasoning_basis: null, reasoning_sent: null, reasoning_left_out: null, cache_read_tokens: null, cache_write_tokens: null, shown_entries: null, tools_offered: null, drawing: null, tool_rounds: null, forced_final: null, plain_fallback: null,
    });
    expect(runDiagnostics.safeParse(record).success).toBe(true);
    for (const field of ["reasoning_basis", "reasoning_sent", "reasoning_left_out", "cache_read_tokens", "shown_entries", "tools_offered", "drawing", "tool_rounds", "forced_final", "plain_fallback"] as const) {
      expect(runDiagnostics.safeParse({ ...record, [field]: example[field] ?? "room" }).success).toBe(false);
    }
  });

  it("reads older versions without inventing a floor or a retry", () => {
    const { floor_kept, window_retry, gist_outcome, reasoning_basis, audio, promise, reasoning_left_out, cache_read_tokens: _read, cache_write_tokens: _written, ...rest } = example;
    // Version eight: the same record without whether the level was left out.
    const eighth = { ...rest, version: 8, floor_kept, window_retry, gist_outcome, reasoning_basis, audio, promise };
    expect(storedDiagnostics.parse(eighth)).toEqual(eighth);
    expect(storedDiagnostics.safeParse({ ...eighth, reasoning_left_out }).success).toBe(false);
    const before = { ...rest, version: 1 };
    const fourth = { ...rest, version: 4, floor_kept, window_retry, gist_outcome };
    const fifth = { ...fourth, version: 5, reasoning_basis };
    const sixth = { ...fifth, version: 6, audio };
    expect(storedDiagnostics.parse(sixth)).toEqual(sixth);
    expect(storedDiagnostics.safeParse({ ...sixth, promise }).success).toBe(false);
    expect(storedDiagnostics.safeParse({ ...sixth, version: 7, promise: { asked: false, continued: false, acted: false } }).success).toBe(true);
    expect(storedDiagnostics.parse(fifth)).toEqual(fifth);
    expect(storedDiagnostics.safeParse({ ...fifth, audio }).success).toBe(false);
    expect(storedDiagnostics.parse(fourth)).toEqual(fourth);
    expect(storedDiagnostics.safeParse({ ...fourth, reasoning_basis }).success).toBe(false);
    expect(storedDiagnostics.parse({ ...rest, version: 3, floor_kept, window_retry }).version).toBe(3);
    expect(storedDiagnostics.parse(before)).toEqual(before);
    expect(storedDiagnostics.safeParse({ ...before, window_retry }).success).toBe(false);
    expect(storedDiagnostics.parse({ ...rest, version: 2, window_retry: true }).version).toBe(2);
  });

  it("an opened call can leave the offer of drawing unknown", () => {
    expect(runDiagnostics.safeParse({ ...example, drawing: "unknown" }).success).toBe(true);
  });

  it("neither direction of the migration installs or needs a trigger to touch other runs", () => {
    // Even an update that leaves a null record null would lock a running reply, out of lockActiveRuns' order.
    // Checking the value after erasure alone would miss that lock.
    const sql = readFileSync(new URL("../migrations/134_run_diagnostics.sql", import.meta.url), "utf8");
    expect(/\b(?:create|drop)\s+(?:trigger|function)\b/i.test(sql)).toBe(false);
  });

  it("the written record has exactly the keys of version five, even when the source has more", async () => {
    const record = diagnosticsOf({ ...example, extra: true } as Parameters<typeof diagnosticsOf>[0]);
    Object.assign(record, { reasoning_basis: "saved", reasoning_sent: "max", reasoning_left_out: false, cache_read_tokens: 3, cache_write_tokens: 0, shown_entries: 1, tools_offered: 2, drawing: "offered", tool_rounds: 0, plain_fallback: false });
    const query = vi.fn(async (_sql: string, _values: unknown[]) => ({}));
    const warn = vi.fn();
    await writeDiagnostics({ query } as unknown as Queryable, { warn }, runId, "1", record);
    expect(warn).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(1);
    const [id, revision, value] = query.mock.calls[0]![1];
    expect(id === runId && revision === "1").toBe(true);
    const written = JSON.parse(String(value));
    expect(Object.keys(runDiagnostics.shape).sort()).toEqual(Object.keys(example).sort());
    expect(Object.keys(written).sort()).toEqual(Object.keys(example).sort());
    expect(written).toEqual(example);
    expect(runDiagnostics.safeParse(written).success).toBe(true);
  });

  it("each key is required and each count, switch and choice is checked before the record can leave the service", () => {
    const valid = (value: unknown) => runDiagnostics.safeParse(value).success;
    for (const [key, value] of Object.entries(example)) {
      const rest: Record<string, unknown> = { ...example };
      delete rest[key];
      expect(valid(rest)).toBe(false);
      for (const other of ["outside", [], {}, undefined, ...(typeof value === "number" ? [true, -1, 1.5, Infinity, NaN] : [1])]) {
        expect(valid({ ...example, [key]: other })).toBe(false);
      }
      if (!["audio", "forced_final", "gist_outcome", "cache_read_tokens", "cache_write_tokens"].includes(key)) expect(valid({ ...example, [key]: null })).toBe(false);
    }
    expect(valid({ ...example, audio: ["sent", "no_audio", "audio_format", "audio_size", "audio_length", "budget", "read_failed"] })).toBe(true);
    expect(valid({ ...example, audio: ["other"] })).toBe(false);
    expect(valid({ ...example, version: 10 })).toBe(false);
    expect(valid({ ...example, reasoning_left_out: true })).toBe(true);
    // The judgement itself can carry both speakers' words. Even one extra key, including one nested
    // beside the three observations, must make the entire record unreadable.
    for (const promise of [{ ...example.promise, text: "" }, { ...example.promise, asked: 1 }, { asked: true, followed_up: false },
      { ...example.promise, followed_up: true }, { ...example.promise, acted: true }]) {
      expect(storedDiagnostics.safeParse({ ...example, promise }).success).toBe(false);
    }
    expect(valid({ ...example, extra: 1 })).toBe(false);
    expect(valid({ ...example, ["__proto__"]: 0 })).toBe(false);
    const levels = ["none", "low", "medium", "high", "xhigh", "max"];
    // Pin the lists themselves too. Checking a few unknown values would still let a later change add a new
    // allowed value to this version of the record silently.
    const shape = runDiagnostics.shape;
    for (const [key, schema, values] of [
      ["window_basis", shape.window_basis, ["site", "saved", "catalogue", "default"]],
      ["reasoning_basis", shape.reasoning_basis.unwrap(), ["site", "saved", "catalogue", "default"]],
      ["reasoning_asked", shape.reasoning_asked, levels],
      ["reasoning_sent", shape.reasoning_sent.unwrap(), levels],
      ["gist_outcome", shape.gist_outcome.unwrap(), ["made", "no_allowance", "busy", "failed", "timeout"]],
      ["drawing", shape.drawing.unwrap(), ["unavailable", "removed_for_room", "offered", "omitted_by_gateway", "invoked", "unknown"]],
      ["forced_final", shape.forced_final.unwrap(), ["spend", "rounds", "repeat", "malformed", "room"]],
    ] as const) {
      expect(schema.options).toEqual(values);
      for (const value of values) expect(valid({ ...example, [key]: value })).toBe(true);
      expect(valid({ ...example, [key]: "unknown" })).toBe(key === "drawing");
    }
  });

  it("a bad key or value never reaches SQL and even a database error supplies nothing to the one log line", async () => {
    for (const extra of [{ extra: 1 }, { shown_entries: "outside" }, { drawing: "outside" }, {}]) {
      const warn = vi.fn();
      const query = vi.fn(async () => { throw Object.assign(new Error("outside"), { code: "outside" }); });
      await writeDiagnostics({ query } as unknown as Queryable, { warn }, runId, "1", { ...example, ...extra });
      expect(query).toHaveBeenCalledTimes(Object.keys(extra).length === 0 ? 1 : 0);
      expect(warn.mock.calls).toEqual([[{ code: "run_diagnostics_failed" }]]);
    }
  });
});

describe("one version nine: what a prompt cache was read and written beside whether the level was left out; eight stays readable", () => {
  const cached = { ...example, cache_read_tokens: 4, cache_write_tokens: 2 } as const;

  it("a plan's record is version nine, both counts unknown until a call that opened reports one", () => {
    const record = diagnosticsOf(example);
    expect(record).toMatchObject({ version: 9, cache_read_tokens: null, cache_write_tokens: null, reasoning_left_out: null });
    expect(runDiagnostics.safeParse(record).success).toBe(true);
    expect(runDiagnostics.safeParse({ ...record, cache_read_tokens: 4 }).success).toBe(false);
    expect(runDiagnostics.safeParse(cached).success).toBe(true);
    expect(runDiagnostics.safeParse({ ...cached, cache_read_tokens: -1 }).success).toBe(false);
    expect(runDiagnostics.safeParse({ ...cached, version: 10 }).success).toBe(false);
  });

  it("version eight is read as it was, never with nine's keys, and nine is written whole", async () => {
    const { cache_read_tokens, cache_write_tokens: _written, reasoning_left_out, ...rest } = cached;
    const eighth = { ...rest, version: 8 as const };
    expect([storedDiagnostics.parse(cached), storedDiagnostics.parse(eighth)]).toEqual([cached, eighth]);
    expect(storedDiagnostics.safeParse({ ...eighth, cache_read_tokens }).success).toBe(false);
    expect(storedDiagnostics.safeParse({ ...eighth, reasoning_left_out }).success).toBe(false);
    expect(runDiagnostics.safeParse(eighth).success).toBe(false);
    const query = vi.fn(async (_sql: string, _values: unknown[]) => ({}));
    const warn = vi.fn();
    await writeDiagnostics({ query } as unknown as Queryable, { warn }, runId, "1", { ...cached, extra: true });
    await writeDiagnostics({ query } as unknown as Queryable, { warn }, runId, "1", cached);
    expect([warn.mock.calls.length, query.mock.calls.length]).toEqual([1, 1]);
    expect(JSON.parse(String(query.mock.calls[0]![1][2]))).toEqual(cached);
  });
});

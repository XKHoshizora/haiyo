import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

// The bench of a quiet group (scripts/calibrate-group-start.ts). Its samples are written by somebody else and measured by hand, so what
// can go wrong unseen is the bench: a file it should refuse, or a label it reads the wrong way round. Nothing here reaches a network.
const run = (...args: string[]) => {
  try {
    return { code: 0, out: execFileSync(process.execPath, ["--import", "tsx", "scripts/calibrate-group-start.ts", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, JUDGE_URL: "", JUDGE_KEY: "", JUDGE_MODEL: "" } }) };
  } catch (err) {
    const e = err as { status: number; stdout: string; stderr: string };
    return { code: e.status, out: e.stdout + e.stderr };
  }
};

type Item = { id: string; label: unknown; tail: string[][]; agents: Array<{ name: string }>; [key: string]: unknown };
function samples(): Item[] {
  const { classes } = JSON.parse(readFileSync("calibration/group-start-classes.json", "utf8")) as { classes: Array<{ key: string; min: number; label: string }> };
  const langs = ["zh", "ja", "en", "zh"];
  return classes.flatMap((c) => Array.from({ length: c.min + 4 }, (_, i) => ({ c, i }))).map(({ c, i }, n) => {
    const agents = Array.from({ length: 2 + (n % 7) }, (_, k) => ({ name: `agent${n}x${k}`, owner: `owner${n}`, intro: "i", field: "f" }));
    return {
      id: `g${n}`, class: c.key, lang: langs[n % 4], heldout: i % 2 === 1, agents, people: [], quietHours: 8,
      tail: c.key === "untouched" ? [] : [[`agent${n}x1`, `one ${n}`], [`agent${n}x0`, `agent${n}x1 two ${n}`]],
      label: c.label === "names" ? [`agent${n}x1`] : c.label,
    };
  });
}

it("the samples still to be written are pending, and only a complete file can be measured", () => {
  const dir = mkdtempSync(join(tmpdir(), "group-start-"));
  const file = join(dir, "samples.jsonl");
  const write = (items: Item[]) => writeFileSync(file, items.map((i) => JSON.stringify(i)).join("\n"));
  try {
    expect(run("--check", "--file", file)).toMatchObject({ code: 0, out: expect.stringContaining('"samples":"pending"') });
    expect(run("--check", "--require-all", "--file", file).code).toBe(1);
    write(samples());
    const good = run("--check", "--require-all", "--file", file);
    expect(good.out).toContain('"event":"group_start_check"');
    expect(good.code).toBe(0);

    const wrong = samples();
    // The last speaker is never offered, so cannot be who a label waits for.
    const named = wrong.find((i) => Array.isArray(i.label))!;
    named.label = [named.tail.at(-1)![0]];
    // Two items of different halves telling one story measure nothing the tuning half has not seen.
    const twin = wrong.find((i) => i.heldout !== wrong[0]!.heldout && i.tail.length > 0)!;
    twin.tail[0]![1] = wrong[0]!.tail[0]![1]!;
    write(wrong);
    const refused = run("--check", "--file", file);
    expect(refused.code).toBe(1);
    expect(refused.out).toContain(`${named.id}: a label naming an Agent who is not offered`);
    expect(refused.out).toContain("a sentence is on both halves");
    // Nothing is sent without a key, and the other half needs the step the first one chose.
    write(samples());
    expect(run("--tune", "--file", file).out).toContain("are needed");
    expect(run("--heldout", "--file", file).code).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);

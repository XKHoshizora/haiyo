// The load tool's arithmetic (run.mjs, measure.mjs): percentiles, and the short table of a run. Pure.

/** The nearest-rank percentile `p` (0 to 100) of `values` in ascending order; 0 of none. */
const at = (sorted, p) => (sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]);

export function percentiles(values) {
  const sorted = Float64Array.from(values).sort();
  return { p50: at(sorted, 50), p95: at(sorted, 95), p99: at(sorted, 99) };
}

/** A list of times as the output tells it: how many, their percentiles and the longest. */
export const summary = (values) => ({ count: values.length, ...percentiles(values), max: values.reduce((a, b) => Math.max(a, b), 0) });

const ms = (n) => (n >= 10_000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`);
const row = (cells) => `| ${cells.join(" | ")} |`;

/** What became of the people who were cut off at the same moment (evening.mjs `Ledger.cameBack`). */
export const cameBackLine = ({ cutOff, back, lastBackMs, notBack }) =>
  `Of the ${cutOff} people connected when it broke ${back} were back${back === 0 ? "" : `, the last of them after ${ms(lastBackMs)}`}; ${notBack} were not by the end.`;

/** What each thing people did asked of the database (counts.mjs). */
export const asksOf = (asks) => [
  row(["asked of the database", "times", "statements each", "writes each"]),
  row(["---", "---:", "---:", "---:"]),
  ...Object.entries(asks).map(([what, s]) => row([what, s.times, s.statements.toFixed(1), s.writes.toFixed(2)])),
];

/** The short table of a run's result (run.mjs `result`): one block of times and one line of the service for each part of the evening. */
export function tableOf(result) {
  const { world, options } = result;
  const lines = [
    `${options.people} people, ${options.online} at once, seed ${options.seed}${options.diskWaits === false ? ", commits not waiting for the disk" : ""}: ${world.messages} messages, ${world.groups} groups (largest ${world.largestGroup}), ${world.agents} Agents`,
  ];
  for (const part of result.parts) {
    lines.push("", `**${part.name}** (${Math.round(part.service.seconds)} s)`, "", row(["", "count", "p50", "p95", "p99", "max"]), row(["---", "---:", "---:", "---:", "---:", "---:"]));
    for (const [what, s] of Object.entries(part.times)) lines.push(row([what, s.count, ms(s.p50), ms(s.p95), ms(s.p99), ms(s.max)]));
    if (part.cameBack) lines.push("", cameBackLine(part.cameBack));
    const { service: v, replies: r } = part;
    if (Object.keys(v.asks).length > 0) lines.push("", ...asksOf(v.asks));
    const d = v.database;
    lines.push(
      "",
      `Database connections in use p50/p95/max ${d.connectionsInUse.p50}/${d.connectionsInUse.p95}/${d.connectionsInUse.max}, waiting for one ${d.waitingForOne.p50}/${d.waitingForOne.p95}/${d.waitingForOne.max}, the wait p95/p99/max ${ms(d.waitMs.p95)}/${ms(d.waitMs.p99)}/${ms(d.waitMs.max)}; ${Math.round(d.statements / v.seconds)} statements a second (${d.statements} in all), connections held for ${d.heldSeconds.toFixed(1)} s in all.`,
      `Deliveries queued p95/max ${v.deliveriesQueued.p95}/${v.deliveriesQueued.max}; replies running/waiting at most ${r.running}/${r.waiting}; event loop busy ${Math.round(v.loopBusy * 100)}%, its delay p95/p99/max ${ms(v.loopDelayMs.p95)}/${ms(v.loopDelayMs.p99)}/${ms(v.loopDelayMs.max)}; CPU ${v.cpuCores.toFixed(2)} cores; memory at most ${Math.round(v.memoryMb.rssMost)} MB.`,
      `Refused or failed requests: ${Object.keys(part.refused).length === 0 ? "none" : Object.entries(part.refused).map(([k, n]) => `${k} × ${n}`).join(", ")}. The tool's own event loop: delay p99 ${ms(part.tool.loopDelayMs.p99)}, busy ${Math.round(part.tool.loopBusy * 100)}%. The machine: ${Math.round(part.machine.busy * 100)}% busy, ${part.machine.freeLeastGb.toFixed(1)} GB free at least, an empty question to the database ${part.machine.emptyQuestionMs.p50.toFixed(1)} ms (p95 ${part.machine.emptyQuestionMs.p95.toFixed(1)}), an empty commit ${part.machine.emptyCommitMs.p50.toFixed(1)} ms (p95 ${part.machine.emptyCommitMs.p95.toFixed(1)}).`,
    );
  }
  return lines.join("\n");
}

/** The slowest statements (or longest holds) of a part, one line each, their text cut short. */
export const slowestOf = (list, width = 150) =>
  list.map((s) => `${String(Math.round(s.totalMs)).padStart(8)} ms in ${String(s.count).padStart(6)}  mean ${s.meanMs.toFixed(1).padStart(7)}  p95 ${s.p95.toFixed(1).padStart(7)}  max ${s.maxMs.toFixed(0).padStart(6)}  ${s.what.slice(0, width)}`).join("\n");

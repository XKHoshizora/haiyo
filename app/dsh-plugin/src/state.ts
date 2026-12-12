import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isRecord, routeOf, type Route } from "./protocol.ts";

/**
 * The plugin's small state file (`<dataDir>/state.json`): the route the owner picked on the page, and how many answers were given today.
 * Names of a route and numbers only — never a message, an answer, a key or a token. Written whole, through a file beside it.
 */
export interface State {
  route: Route | null;
  /** The local day the count is of (`YYYY-MM-DD`). */
  day: string;
  answers: number;
}

/** The local day of `at`. */
export const dayOf = (at: Date): string =>
  `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;

export class StateFile {
  private readonly path: string;
  private readonly now: () => Date;
  private state: State;
  constructor(path: string, now: () => Date = () => new Date()) {
    this.path = path;
    this.now = now;
    this.state = this.read();
  }

  get route(): Route | null {
    return this.state.route;
  }

  setRoute(route: Route | null): void {
    this.state = { ...this.state, route };
    this.write();
  }

  answersToday(): number {
    return this.state.day === dayOf(this.now()) ? this.state.answers : 0;
  }

  countAnswer(): void {
    const day = dayOf(this.now());
    this.state = { ...this.state, day, answers: (this.state.day === day ? this.state.answers : 0) + 1 };
    this.write();
  }

  private read(): State {
    try {
      const v: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      if (isRecord(v)) {
        const answers = typeof v.answers === "number" && Number.isSafeInteger(v.answers) && v.answers >= 0 ? v.answers : 0;
        return { route: routeOf(v.route), day: typeof v.day === "string" ? v.day : "", answers };
      }
    } catch {
      // none yet, or unreadable: a fresh one
    }
    return { route: null, day: "", answers: 0 };
  }

  /** Never throws: a state that cannot be written is kept in memory for this run of the app (a route and a count: nothing to say). */
  private write(): void {
    writeWhole(this.path, this.state);
  }
}

/**
 * `value` as the whole of the JSON file at `path`, through a file beside it (a reader never sees half of it). Never throws: whether it was
 * written is the answer — the desk's files (src/desk-store.ts) say a failed write on the page (third review ruling 6); this file's own
 * writer keeps what it could not write in memory, as it always did.
 */
export function writeWhole(path: string, value: unknown, flush = false): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.new`;
    writeFileSync(tmp, `${JSON.stringify(value)}\n`, { flush });
    renameSync(tmp, path);
    return true;
  } catch {
    return false;
  }
}

/** The JSON at `path`; undefined when there is none yet, or it cannot be read or parsed (a fresh start). */
export function readWhole(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * The JSON at `path`, telling apart the two ways of having none (the desk's files, src/desk-store.ts and src/desk-queue.ts): `missing` —
 * no such file, a fresh start — and `failed` — a file is there and cannot be read or parsed now (locked, a folder, cut short): what it
 * holds is unknown, so it must not be written over.
 */
export function readKept(path: string): { state: "missing" } | { state: "failed" } | { state: "read"; value: unknown } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    return (e as { code?: unknown } | null)?.code === "ENOENT" ? { state: "missing" } : { state: "failed" };
  }
  try {
    return { state: "read", value: JSON.parse(text) as unknown };
  } catch {
    return { state: "failed" };
  }
}

// How many statements each thing people do asks of the database (measure.mjs, inside the service): the tool says in a header of its own what
// a request is (client.mjs), and every statement the service sends for it is counted — until it was answered, and for what the hub then
// delivers because of it. What starts there and goes on by itself, as a reply does, is not counted with it. A count does not depend on how
// busy the machine is: it is what a change before and after is compared by.
import { AsyncLocalStorage } from "node:async_hooks";

/** The header that says what a request is. */
export const ASKED = "x-load-asked";

/** Whether a statement writes rows (a lock, `for update`, does not). */
const writes = (text) => /\binsert into\b|\bdelete from\b|(?<!\bfor (?:no key )?)\bupdate\b/i.test(text);

export class Counts {
  #asking = new AsyncLocalStorage();
  #seen = new Map();

  #of(what) {
    if (!this.#seen.has(what)) this.#seen.set(what, { times: 0, statements: 0, writes: 0 });
    return this.#seen.get(what);
  }

  /** Answers `req` with `handle`, counting for what its header says it is. */
  request(req, res, handle) {
    const what = req.headers[ASKED];
    if (what === undefined) return handle();
    const asked = { what, open: true };
    this.#of(what).times += 1;
    res.once("close", () => (asked.open = false));
    // (A body arrives in the connection's own context: whoever waits for it is brought back into this one.)
    const { emit } = req;
    req.emit = (...event) => this.#asking.run(asked, () => emit.apply(req, event));
    return this.#asking.run(asked, handle);
  }

  /** What is being answered or delivered right now, if anything. */
  now() {
    const asked = this.#asking.getStore();
    return asked?.open ? asked.what : undefined;
  }

  /** Delivers something that came of `what`. */
  async delivery(what, deliver) {
    const asked = { what, open: what !== undefined };
    try {
      return await this.#asking.run(asked, deliver);
    } finally {
      asked.open = false;
    }
  }

  statement(text) {
    const what = this.now();
    if (what === undefined) return;
    const seen = this.#of(what);
    seen.statements += 1;
    if (writes(text)) seen.writes += 1;
  }

  /** Everything since the last take: what → how often, and how many statements and writes each time. */
  take() {
    const out = Object.fromEntries(
      [...this.#seen]
        .filter(([, s]) => s.times > 0)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([what, s]) => [what, { times: s.times, statements: s.statements / s.times, writes: s.writes / s.times }]),
    );
    this.#seen.clear();
    return out;
  }
}

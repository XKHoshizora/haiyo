/**
 * THE `err` serializer of every logger the service makes (the app's, app.ts; the CLI's console lines, cli.ts `errorLine`): an error is
 * logged by its type, its message, its stack and its code — nothing else of it. The library's default copies every enumerable property,
 * and a Postgres error carries the row it refused (`detail`: "Failing row contains (…)", "Key (…)=(…) already exists"), the statement's
 * internals (`where`, `internalQuery`) and the names of the table and column: a message's text, a 备注名 or an address can be in them.
 * A cause (`err.cause`, as far as `MAX_CAUSES` deep) adds its message and stack the same way; an AggregateError its errors.
 *
 * A Postgres message itself can quote a value: a data exception (SQLSTATE class 22) names the input it could not take — `invalid input
 * syntax for type uuid: "…"`, `value "…" is out of range for type integer`. Such an input is whatever a request carried, so every quoted
 * span of a class 22 message is written `"[value]"`: the kind of failure and the type stay, which is what a reader of the log needs. Every
 * other class keeps its message: those quote only the names of our own schema (a constraint, a relation, a column), never a value (class 23
 * keeps its values in `detail`, which is not written).
 */

/** How many causes deep an error's message and stack follow (a cycle ends there too). */
const MAX_CAUSES = 5;

/** An error as a log line carries it (the shape the app's logger is typed with: `type`, `message`, `stack`, and an index signature). */
export type SerializedError = { [key: string]: unknown; type: string; message: string; stack: string; code?: string | number; aggregateErrors?: unknown[] };

const isErrorLike = (x: unknown): x is Error & { code?: unknown; cause?: unknown; errors?: unknown } =>
  typeof x === "object" && x !== null && typeof (x as { message?: unknown }).message === "string";

/** A Postgres data exception (SQLSTATE class 22): its message quotes the input it refused. */
const quotesInput = (code: unknown): boolean => typeof code === "string" && /^22[0-9A-Z]{3}$/.test(code);

/** `message` with every double-quoted span written `"[value]"` when `code` says it quotes an input; else as it is. */
export function safeMessage(message: string, code: unknown): string {
  return quotesInput(code) ? message.replace(/"(?:[^"]|"")*"/g, '"[value]"') : message;
}

/** One error alone: its type, safe message and stack (the raw message replaced in it; "" when it has none), and its code. */
function one(err: Error & { code?: unknown }): { type: string; message: string; stack: string; code: string | number | undefined } {
  const message = safeMessage(err.message, err.code);
  const stack = typeof err.stack === "string" ? (message === err.message || err.message === "" ? err.stack : err.stack.split(err.message).join(message)) : "";
  const type = typeof err.constructor === "function" && err.constructor.name !== "" ? err.constructor.name : err.name;
  return { type, message, stack, code: typeof err.code === "string" || typeof err.code === "number" ? err.code : undefined };
}

/** THE `err` serializer (above). Anything that is no error is written as it is (pino's own rule). */
export function errSerializer(err: Error): SerializedError {
  if (!isErrorLike(err)) return err as unknown as SerializedError;
  const head = one(err);
  let message = head.message;
  let stack = head.stack;
  const seen = new Set<unknown>([err]);
  for (let cause = err.cause, depth = 0; isErrorLike(cause) && !seen.has(cause) && depth < MAX_CAUSES; cause = cause.cause, depth++) {
    seen.add(cause);
    const c = one(cause);
    message = `${message}: ${c.message}`;
    if (stack !== "" && c.stack !== "") stack = `${stack}\ncaused by: ${c.stack}`;
  }
  const out: SerializedError = { type: head.type, message, stack, ...(head.code === undefined ? {} : { code: head.code }) };
  if (Array.isArray(err.errors)) out.aggregateErrors = err.errors.map((e: unknown) => errSerializer(e as Error));
  return out;
}

/** An error as one line of a console (the CLI's): `type: message (code)`, by the same rule. */
export function errorLine(err: unknown): string {
  if (!isErrorLike(err)) return String(err);
  const { type, message, code } = errSerializer(err);
  return `${type}: ${message}${code === undefined ? "" : ` (${code})`}`;
}

/** A log call's details as one console line, for a place with no logger of its own: each error by `errorLine`, anything else as it is. */
export function detailsLine(details: object): string {
  return Object.entries(details)
    .map(([k, v]) => `${k} ${isErrorLike(v) ? errorLine(v) : typeof v === "object" && v !== null ? JSON.stringify(v) : String(v)}`)
    .join(", ");
}

/**
 * For a process whose errors no logger writes (the CLI; the server before its app's logger is up, and after): an error nothing caught is
 * written by the same rule — its line and its stack, never what else it carries — and the process ends as it would have (exit code 1).
 */
export function exitOnUncaught(): void {
  const end = (err: unknown): void => {
    const s = isErrorLike(err) ? errSerializer(err) : null;
    process.stderr.write(`${s === null ? String(err) : `${errorLine(err)}\n${s.stack}`}\n`);
    process.exit(1);
  };
  process.on("uncaughtException", end);
  process.on("unhandledRejection", end);
}

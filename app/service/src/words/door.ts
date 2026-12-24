import pg from "pg";
import { admit, locksNewWords, MARK, openValue, refuseSentence, seal, sealBody } from "./lock.ts";
import { wordsGoingIn, type Carries } from "./statement.ts";

/**
 * The one door between the service and its database (docs/design/2026-12-23-sealed-at-rest.md): every pool and every connection of the
 * service is made here, so that nothing has to know what is locked.
 *
 *  - Out: every token a statement gives back is opened, in a text, a list or JSON, wherever it stands, once.
 *  - In: a parameter that a statement writes into a locked column (`WORDS_PLAN`, plan.ts) is locked, whoever wrote the statement: the door
 *    reads that from the statement itself (statement.ts). This is the one place that locks words.
 *  - In: only a token this process made (`seal`, lock.ts) may go in, and only as a parameter. A mark that somebody else brought, whole
 *    or half, is dropped, and what was read as words that did not open is never written back over them.
 *
 * The statements themselves are ours and hold no words. Migrations and the set-up of the database accounts have connections of their
 * own (migrate.ts, db-role.ts): they carry nobody's words. tests/words-door.test.ts reads the source for any other.
 */

/** json, jsonb and lists of them: in these a string that is one whole piece becomes the value it was. In a text it stays JSON's text. */
const JSON_TYPES: ReadonlySet<number> = new Set([114, 199, 3802, 3807]);

type Parser = (raw: string) => unknown;
const parsers = new Map<number, Parser>();

const opening = {
  getTypeParser(oid: number, format?: "text" | "binary"): Parser {
    const plain = pg.types.getTypeParser(oid, format as "text") as Parser;
    // (No statement of ours asks for binary results.)
    if (format === "binary") return plain;
    let parser = parsers.get(oid);
    if (!parser) {
      const pieces = JSON_TYPES.has(oid);
      parser = (raw) => (raw.includes(MARK) ? openValue(plain(raw), pieces) : plain(raw));
      parsers.set(oid, parser);
    }
    return parser;
  },
};

/** `types` of a statement that must see tokens as they lie: the job that locks what is open (job.ts), and nothing else. */
export const AS_STORED = pg.types as pg.CustomTypesConfig;

/** A parameter as it may go in. What the driver would write as JSON is written here, so that its strings are looked at too. */
function admitted(value: unknown): unknown {
  if (typeof value === "string") return admit(value);
  if (typeof value !== "object" || value === null || value instanceof Date || ArrayBuffer.isView(value)) return value;
  if (Array.isArray(value)) return value.map(admitted);
  return admit(JSON.stringify(value));
}

/** A parameter that goes into a locked column: its words locked; with `TEXT_SEAL=read` as they are, and looked at all the same. */
function locked(value: unknown, carries: Carries): unknown {
  if (value === null || value === undefined) return value;
  if (carries === "text") {
    const text = typeof value === "string" ? value : typeof value === "object" ? JSON.stringify(value) : String(value);
    refuseSentence(text);
    return admit(locksNewWords() ? seal(text) : text);
  }
  if (!locksNewWords()) return admitted(value);
  let body = value;
  if (typeof value === "string") {
    try {
      body = JSON.parse(value);
    } catch {
      // (No JSON: the database says so, in its own words. An error of ours would quote what it was.)
      return admitted(value);
    }
  }
  return admit(JSON.stringify(sealBody(body)));
}

const NOT_A_STATEMENT = "a statement goes to the database as its text and its values";

/** The values of the statement `text`: a list, or none. (Anything else would go past this look at them.) */
function admittedValues(text: string, values: unknown): unknown {
  if (values === undefined || values === null) return values;
  if (!Array.isArray(values)) throw new Error(NOT_A_STATEMENT);
  const words = wordsGoingIn(text);
  return values.map((value, i) => {
    const carries = words.get(i + 1);
    return carries ? locked(value, carries) : admitted(value);
  });
}

/** The text of a statement given as its text, or as a configuration with its text and perhaps its values. */
function textOf(statement: unknown): string {
  const text = typeof statement === "string" ? statement : (statement as Partial<pg.QueryConfig> | null)?.text;
  // A cursor, a copy, a query object: it would write its own parameters and read with its own parsers.
  if (typeof text !== "string") throw new Error(NOT_A_STATEMENT);
  if (text.includes(MARK)) throw new Error("words go to the database as a parameter, never in the statement");
  return text;
}

/** `config` with this door's parsers. (By its properties' descriptors: the pool hides the password from an ordinary copy.) */
function throughTheDoor(config: string | pg.ClientConfig | undefined): pg.ClientConfig {
  const given = typeof config === "string" ? { connectionString: config } : (config ?? {});
  const own = Object.defineProperties({}, Object.getOwnPropertyDescriptors(given)) as pg.ClientConfig;
  own.types = opening as unknown as pg.CustomTypesConfig;
  return own;
}

export class WordsClient extends pg.Client {
  constructor(config?: string | pg.ClientConfig) {
    super(throughTheDoor(config));
  }

  // (The driver takes a text or a configuration, then values, then a callback, each of the last two optional: the shapes of
  // `ClientBase.query`. Each goes on in the place and the form it came in, only its values looked at: what looks on at the driver, as
  // the tests that count statements do, sees what it saw before. A statement refused here fails as one the database refused does.)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  override query(...args: any[]): any {
    const [statement, ...rest] = args as [unknown, ...unknown[]];
    const callback = rest.find((a) => typeof a === "function") as ((err: Error) => void) | undefined;
    let sent: unknown[];
    try {
      const text = textOf(statement);
      const values = (statement as Partial<pg.QueryConfig>).values;
      sent = [
        typeof statement === "string" ? statement : { ...(statement as pg.QueryConfig), ...(values === undefined ? {} : { values: admittedValues(text, values) }) },
        ...rest.map((given) => (typeof given === "function" ? given : admittedValues(text, given))),
      ];
    } catch (err) {
      if (!callback) return Promise.reject(err as Error);
      process.nextTick(callback, err);
      return undefined;
    }
    return (super.query as (...a: unknown[]) => unknown)(...sent);
  }
}

/** A pool whose every connection goes through the door. */
export const wordsPool = (config: pg.PoolConfig): pg.Pool => new pg.Pool({ ...config, Client: WordsClient as unknown as new () => pg.ClientBase });

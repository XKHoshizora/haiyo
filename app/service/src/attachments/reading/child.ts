import { readFileSync } from "node:fs";
import type { ReadKind } from "./launch.ts";
import type { Emitter } from "./scan.ts";
import type { Zip } from "./zip.ts";

/**
 * The reading child (design 2026-12-09 §3): a process of its own per call, started by launch.ts. It reads one job line and the
 * file's bytes from stdin, writes one header line (JSON) and the page's text to stdout, and exits. Erasable TypeScript only (in
 * tests Node runs this file by stripping its types), and nothing of the service is imported but what reading needs.
 *
 * Jobs: `office` reads a .docx, .xlsx or .pptx — which one is decided by the part the zip holds, never by a name or type — and
 * answers `{ ok, kind, end }` and the characters `[from, chars)` of its text (`end`: the text ended there; `pictures: true` beside them
 * when the file holds pictures or charts, `PICTURED`), or `{ ok: false, code }` (zip.ts `ReadCode`); with `raw`, a workbook alone, its cells for our own code (xlsx.ts);
 * with `view`, for a person's view, a Word document as Markdown (docx-view.ts; `kind` is then `markdown`), or as its lines when it cannot be read so. `text` reads the bytes (the file's first 4 MB at most; `complete` when that is all of it) as one of the old
 * encodings text.ts knows, the same way. `limits` reports the process's data limit (`RLIMIT_DATA`, launch.ts) as /proc/self/limits gives it (null where there is
 * none); `alloc` takes memory in two halves up to `upTo` and says whether it got there (the start-up check, gate.ts, expects it
 * not to). Every header carries the process's peak resident memory in KiB (`rss`), which the service does not log.
 *
 * The readers are loaded after the job is read, not imported at the top: a module that does not load (a path the permission flags
 * do not grant, a package not installed) is answered `{ ok: false, code: "load", error }` with the error's code alone, so the
 * start-up check can say so rather than see a child that ended without a word.
 */

/** The reading modules, loaded by `load`. */
interface Readers {
  formats: ReadonlyArray<readonly [string, "docx" | "xlsx" | "pptx", (zip: Zip, out: Emitter, raw?: boolean) => Promise<void>]>;
  readDocxView: (typeof import("./docx-view.ts"))["readDocxView"];
  scan: typeof import("./scan.ts");
  readText: (typeof import("./text.ts"))["readText"];
  readZip: (typeof import("./zip.ts"))["readZip"];
}

async function load(): Promise<Readers> {
  const [docx, docxView, pptx, scan, text, xlsx, zip] = await Promise.all([
    import("./docx.ts"),
    import("./docx-view.ts"),
    import("./pptx.ts"),
    import("./scan.ts"),
    import("./text.ts"),
    import("./xlsx.ts"),
    import("./zip.ts"),
  ]);
  return {
    formats: [
      [docx.DOCX_MAIN, "docx", docx.readDocx],
      [xlsx.XLSX_MAIN, "xlsx", xlsx.readXlsx],
      [pptx.PPTX_MAIN, "pptx", pptx.readPptx],
    ],
    readDocxView: docxView.readDocxView,
    scan,
    readText: text.readText,
    readZip: zip.readZip,
  };
}

/** An error's code or name when it is a plain identifier (as launch.ts `errorCode`); never its message, which may hold a path. */
function codeOf(err: unknown): string {
  const e = err as { code?: unknown; name?: unknown } | null;
  for (const v of [e?.code, e?.name]) if (typeof v === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(v)) return v;
  return "error";
}

/** The longest job line read. */
const JOB_LINE_MAX = 4096;

type Job = Record<string, unknown> & { kind: string };

/** The job line and the `bytes` bytes after it, read from stdin; more than that is refused. */
async function input(): Promise<{ job: Job; bytes: Buffer }> {
  let head = Buffer.alloc(0);
  let job: Job | null = null;
  let bytes = Buffer.alloc(0);
  let filled = 0;
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    let piece = chunk;
    if (job === null) {
      head = Buffer.concat([head, piece]);
      const line = head.indexOf(0x0a);
      if (line < 0) {
        if (head.length > JOB_LINE_MAX) throw new Error("the job line is too long");
        continue;
      }
      const parsed: unknown = JSON.parse(head.subarray(0, line).toString("utf8"));
      if (typeof parsed !== "object" || parsed === null || typeof (parsed as Job).kind !== "string") throw new Error("not a job");
      job = parsed as Job;
      const size = job.bytes;
      if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) throw new Error("no byte count");
      bytes = Buffer.alloc(size);
      piece = head.subarray(line + 1);
    }
    if (filled + piece.length > bytes.length) throw new Error("more bytes than the job said");
    piece.copy(bytes, filled);
    filled += piece.length;
  }
  if (job === null || filled !== bytes.length) throw new Error("the input ended early");
  return { job, bytes };
}

/** Writes the header line (with the peak memory) and `text`, then exits once they are written. */
function answer(header: Record<string, unknown>, text = ""): void {
  process.stdout.write(`${JSON.stringify({ ...header, rss: process.resourceUsage().maxRSS })}\n${text}`, () => process.exit(0));
}

/** A page's bounds from the job: whole numbers, `from` below `chars`. */
function page(job: Job): { from: number; chars: number } {
  const { from, chars } = job;
  if (typeof from !== "number" || typeof chars !== "number" || !Number.isSafeInteger(from) || !Number.isSafeInteger(chars) || from < 0 || chars <= from) {
    throw new Error("a page without its bounds");
  }
  return { from, chars };
}

/**
 * Runs `read` into a page: its text and whether the text ended there — not when it went on (`Stop`), nor when the bytes read were
 * only the file's beginning (`complete` false).
 */
async function paged(r: Readers, job: Job, kind: ReadKind, read: (out: Emitter) => Promise<void> | void, { complete = true, pictures = false } = {}): Promise<void> {
  const { from, chars } = page(job);
  const out = new r.scan.Emitter(from, chars);
  let end = complete;
  try {
    await read(out);
  } catch (err) {
    if (!(err instanceof r.scan.Stop)) throw err;
    end = false;
  }
  answer({ ok: true, kind, end, ...(pictures ? { pictures } : {}) }, out.page);
}

/** Where an Office file keeps its pictures, charts and diagrams, none of which is read: that it has some is all that is said of them. */
const PICTURED = /^(word|ppt|xl)\/(media|charts|diagrams)\//;

/** The office reader the zip calls for: exactly one of the three main parts. */
function officeReader(r: Readers, zip: Zip): Readers["formats"][number] {
  const present = r.formats.filter(([main]) => zip.entries.has(main));
  if (present.length !== 1) throw new r.scan.ReadError("not_document", "none of the three formats, or more than one");
  return present[0]!;
}

/** The soft data limit (`RLIMIT_DATA`) from /proc/self/limits, in bytes; null where there is no such file or no limit. */
function dataLimit(): number | null {
  let table: string;
  try {
    table = readFileSync("/proc/self/limits", "utf8");
  } catch {
    return null;
  }
  const soft = /^Max data size\s+(\S+)/m.exec(table)?.[1];
  return soft === undefined || !/^[0-9]+$/.test(soft) ? null : Number(soft);
}

/**
 * Takes memory outside V8's heap, touched, in two halves up to `upTo` bytes: true when it got there. Each half is within the limit and the
 * two are not, so the second is refused while hundreds of MiB are left. (Small steps up to the refusal leave what is left to chance, by how
 * much code the child has loaded; with next to nothing left node dies before it can answer.)
 */
function allocate(upTo: number): boolean {
  const held: Buffer[] = [];
  try {
    for (let half = 0; half < 2; half++) held.push(Buffer.allocUnsafeSlow(Math.ceil(upTo / 2)).fill(1));
  } catch {
    return false;
  }
  return held.length === 2;
}

async function run(r: Readers): Promise<void> {
  const { job, bytes } = await input();
  switch (job.kind) {
    case "office": {
      const zip = r.readZip(bytes);
      const [, kind, read] = officeReader(r, zip);
      // (Asked for a table's cells, which nothing else has.)
      if (job.raw === true && kind !== "xlsx") throw new r.scan.ReadError("not_document", "no workbook");
      const pictures = [...zip.entries.keys()].some((name) => PICTURED.test(name));
      if (job.view === true && kind === "docx") {
        try {
          return await paged(r, job, "markdown", (out) => r.readDocxView(zip, out), { pictures });
        } catch {
          // Its lines below: whatever its styles or numbers hold, the document's words are shown as they always were.
        }
      }
      return paged(r, job, kind, (out) => read(zip, out, job.raw === true), { pictures });
    }
    case "text": {
      const complete = job.complete === true;
      return paged(r, job, "text", (out) => r.readText(bytes, complete, out), { complete });
    }
    case "limits":
      return answer({ ok: true, limit: dataLimit() });
    case "alloc": {
      const upTo = typeof job.upTo === "number" ? job.upTo : 0;
      return allocate(upTo) ? answer({ ok: true, reached: true }) : answer({ ok: false, code: "memory" });
    }
    default:
      throw new Error("an unknown job");
  }
}

async function main(): Promise<void> {
  let r: Readers;
  try {
    r = await load();
  } catch (err) {
    return answer({ ok: false, code: "load", error: codeOf(err) });
  }
  try {
    await run(r);
  } catch (err) {
    // A file refused for a reason of its own is answered so; anything else ends the child without a header (the service: "could
    // not be read right now"). No message is written anywhere.
    if (err instanceof r.scan.ReadError) return answer({ ok: false, code: err.code });
    process.exit(1);
  }
}

main().catch(() => process.exit(1));

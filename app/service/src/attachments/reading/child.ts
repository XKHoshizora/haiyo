import { readFileSync } from "node:fs";
import { DOCX_MAIN, readDocx } from "./docx.ts";
import { PPTX_MAIN, readPptx } from "./pptx.ts";
import { Emitter, ReadError, Stop } from "./scan.ts";
import { readText } from "./text.ts";
import { XLSX_MAIN, readXlsx } from "./xlsx.ts";
import { readZip, type Zip } from "./zip.ts";

/**
 * The reading child (design 2026-12-09 §3): a process of its own per call, started by launch.ts. It reads one job line and the
 * file's bytes from stdin, writes one header line (JSON) and the page's text to stdout, and exits. Erasable TypeScript only (in
 * tests Node runs this file by stripping its types), and nothing of the service is imported but what reading needs.
 *
 * Jobs: `office` reads a .docx, .xlsx or .pptx — which one is decided by the part the zip holds, never by a name or type — and
 * answers `{ ok, end }` and the characters `[from, chars)` of its text (`end`: the text ended there), or `{ ok: false, code }`
 * (zip.ts `ReadCode`). `text` reads the bytes (the file's first 4 MB at most; `complete` when that is all of it) as one of the old
 * encodings text.ts knows, the same way. `limits` reports the process's address-space limit as /proc/self/limits gives it (null where there is
 * none); `alloc` takes memory in 64 MiB steps up to `upTo` and says whether it got there (the start-up check, gate.ts, expects it
 * not to). Every header carries the process's peak resident memory in KiB (`rss`), which the service does not log.
 */

const FORMATS: ReadonlyArray<readonly [string, (zip: Zip, out: Emitter) => Promise<void>]> = [
  [DOCX_MAIN, readDocx],
  [XLSX_MAIN, readXlsx],
  [PPTX_MAIN, readPptx],
];

/** The longest job line read. */
const JOB_LINE_MAX = 4096;
const STEP = 64 * 1024 * 1024;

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
async function paged(job: Job, read: (out: Emitter) => Promise<void> | void, complete = true): Promise<void> {
  const { from, chars } = page(job);
  const out = new Emitter(from, chars);
  let end = complete;
  try {
    await read(out);
  } catch (err) {
    if (!(err instanceof Stop)) throw err;
    end = false;
  }
  answer({ ok: true, end }, out.page);
}

/** The office reader the zip calls for: exactly one of the three main parts. */
function officeReader(zip: Zip): (zip: Zip, out: Emitter) => Promise<void> {
  const present = FORMATS.filter(([main]) => zip.entries.has(main));
  if (present.length !== 1) throw new ReadError("not_document", "none of the three formats, or more than one");
  return present[0]![1];
}

/** The soft address-space limit from /proc/self/limits, in bytes; null where there is no such file or no limit. */
function addressSpaceLimit(): number | null {
  let table: string;
  try {
    table = readFileSync("/proc/self/limits", "utf8");
  } catch {
    return null;
  }
  const soft = /^Max address space\s+(\S+)/m.exec(table)?.[1];
  return soft === undefined || !/^[0-9]+$/.test(soft) ? null : Number(soft);
}

/** Takes memory outside V8's heap, touched, in `STEP`s up to `upTo` bytes: true when it got there. */
function allocate(upTo: number): boolean {
  const held: Buffer[] = [];
  let total = 0;
  try {
    while (total < upTo) {
      const b = Buffer.allocUnsafeSlow(STEP);
      b.fill(1);
      held.push(b);
      total += b.length;
    }
  } catch {
    return false;
  }
  return held.length * STEP >= upTo;
}

async function main(): Promise<void> {
  const { job, bytes } = await input();
  switch (job.kind) {
    case "office": {
      const zip = readZip(bytes);
      const read = officeReader(zip);
      return paged(job, (out) => read(zip, out));
    }
    case "text": {
      const complete = job.complete === true;
      return paged(job, (out) => readText(bytes, complete, out), complete);
    }
    case "limits":
      return answer({ ok: true, limit: addressSpaceLimit() });
    case "alloc": {
      const upTo = typeof job.upTo === "number" ? job.upTo : 0;
      return allocate(upTo) ? answer({ ok: true, reached: true }) : answer({ ok: false, code: "memory" });
    }
    default:
      throw new Error("an unknown job");
  }
}

// A file refused for a reason of its own is answered so; anything else ends the child without a header (the service: "could
// not be read right now"). No message is written anywhere.
main().catch((err: unknown) => (err instanceof ReadError ? answer({ ok: false, code: err.code }) : process.exit(1)));

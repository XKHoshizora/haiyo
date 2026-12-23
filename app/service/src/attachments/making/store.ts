import { isRecord } from "../../record.ts";
import type { Queryable, Tx } from "../../db.ts";
import { isChart } from "./chart.ts";
import type { DocumentPreview, MadeDocument } from "./document.ts";
import { COLUMN_TYPES, TOTAL_KINDS, type Preview, type Table } from "./table.ts";

/** What is kept beside a made file: a table's structure, or a document's Markdown and its pictures. */
export type Made = Table | MadeDocument;

/**
 * Where a made file's structure and preview are kept (migration 160: `attachments.made`, `attachments.preview`), beside the file's own
 * row. Written in the transaction that stores the file, and once more where the same reply adds the chart its table went without; read
 * back only through a check of its shape, so a row written by another version of the service is either understood or not shown — never
 * half-read.
 */

/** Names the structure and the preview of the file stored as `attachmentId`, in the caller's transaction, while no message holds it yet. */
export async function nameMade(t: Tx, attachmentId: string, made: Made, preview: Preview | DocumentPreview): Promise<void> {
  await t.query("update attachments set made = $2::jsonb, preview = $3::jsonb where id = $1", [attachmentId, JSON.stringify(made), JSON.stringify(preview)]);
}

const isCell = (v: unknown): boolean => v === null || typeof v === "string" || (typeof v === "number" && Number.isFinite(v));

/** Whether `v` is a structure `nameMade` writes. */
export function isTable(v: unknown): v is Table {
  if (!isRecord(v) || v.kind !== "xlsx" || !Array.isArray(v.sheets) || v.sheets.length === 0 || (v.chart !== undefined && !isRecord(v.chart))) return false;
  return v.sheets.every(
    (s) =>
      isRecord(s) &&
      typeof s.name === "string" &&
      Array.isArray(s.columns) &&
      s.columns.length > 0 &&
      s.columns.every(
        (c) =>
          isRecord(c) &&
          typeof c.title === "string" &&
          (COLUMN_TYPES as readonly unknown[]).includes(c.type) &&
          (c.calc === undefined || typeof c.calc === "string") &&
          (c.total === undefined || (TOTAL_KINDS as readonly unknown[]).includes(c.total)),
      ) &&
      Array.isArray(s.rows) &&
      s.rows.every((r) => Array.isArray(r) && r.length === (s.columns as unknown[]).length && r.every(isCell)),
  );
}

/** Only ids that can name a row: a body may hold anything in its place, and a malformed one must not fail the whole read. */
const uuids = (ids: readonly string[]): string[] => ids.filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id));

/** Whether `v` is a document `nameMade` writes. */
export function isMadeDocument(v: unknown): v is MadeDocument {
  return isRecord(v) && (v.kind === "docx" || v.kind === "pdf") && typeof v.content === "string" && strings(v.pictures) && (v.headings === undefined || strings(v.headings));
}
/** Whether `v` is anything `nameMade` writes. */
export const isMade = (v: unknown): v is Made => isTable(v) || isMadeDocument(v);

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");
/** A page read from an upload tells us nothing about the size of the whole table. */
export function isPreview(v: unknown): v is Preview | DocumentPreview {
  if (!isRecord(v)) return false;
  if (typeof v.title === "string") return strings(v.lines) && (v.pages === undefined || (Number.isSafeInteger(v.pages) && (v.pages as number) > 0));
  return (
    strings(v.columns) &&
    Array.isArray(v.rows) &&
    v.rows.every(strings) &&
    (v.rowCount === undefined || (Number.isSafeInteger(v.rowCount) && (v.rowCount as number) >= 0)) &&
    (v.columnCount === undefined || (Number.isSafeInteger(v.columnCount) && (v.columnCount as number) >= 0))
  );
}

/** What the file `attachmentId` was made from, or null for a file nobody made here (an upload, a text file, a picture). */
export async function madeOf(q: Queryable, attachmentId: string): Promise<Made | null> {
  if (uuids([attachmentId]).length === 0) return null;
  const { rows } = await q.query<{ made: unknown }>("select made from attachments where id = $1 and made is not null", [attachmentId]);
  const made = rows[0]?.made;
  return isMade(made) ? made : null;
}

/** What those of `ids` that were made here were made from, by id (lower case). One statement. */
export async function madeFiles(q: Queryable, ids: readonly string[]): Promise<Map<string, Made>> {
  const out = new Map<string, Made>();
  const wanted = uuids(ids);
  if (wanted.length === 0) return out;
  const { rows } = await q.query<{ id: string; made: unknown }>("select id, made from attachments where id = any($1::uuid[]) and made is not null", [wanted]);
  for (const r of rows) if (isMade(r.made)) out.set(r.id.toLowerCase(), r.made);
  return out;
}

/** The previews of those of `ids` that have one, by id (lower case). One statement. */
export async function previewsOf(q: Queryable, files: ReadonlyArray<{ id: string; messageId: string }>): Promise<Map<string, Preview | DocumentPreview>> {
  const out = new Map<string, Preview | DocumentPreview>();
  // Each file only as the message that carries it: a body naming another message's file is shown no preview of it.
  // (A message's id is a bigint, written in its digits.)
  const wanted = files.filter((f) => uuids([f.id]).length === 1 && /^[0-9]{1,19}$/.test(String(f.messageId)));
  if (wanted.length === 0) return out;
  const { rows } = await q.query<{ id: string; message_id: string; preview: unknown }>(
    "select a.id, a.message_id::text as message_id, a.preview from attachments a join unnest($1::uuid[], $2::bigint[]) as w(id, message_id) on a.id = w.id and a.message_id = w.message_id where a.preview is not null",
    [wanted.map((f) => f.id), wanted.map((f) => String(f.messageId))],
  );
  for (const r of rows) if (isPreview(r.preview)) out.set(`${r.message_id}/${r.id.toLowerCase()}`, withChart(r.preview));
  return out;
}

/** A preview with its chart, where that is one this version draws: else the first rows alone, as before there were charts. */
function withChart(preview: Preview | DocumentPreview): Preview | DocumentPreview {
  if (!("chart" in preview) || isChart(preview.chart)) return preview;
  const { chart: _, ...rows } = preview;
  return rows;
}

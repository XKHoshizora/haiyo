/**
 * A cell or a sheet's name as the service's reader of workbooks writes it (app/service/src/attachments/reading/xlsx.ts: a tab as `\t`, a line
 * break as `\n`, a backslash as `\\`), undone: in one pass, so that a real backslash before a letter stays one. For the opening under a
 * card (reading/preview.ts) and the viewer (app/web/src/data/fileText.js).
 */
export const unescapeCell = (value) => value.replace(/\\([tn\\])/g, (_, c) => (c === "t" ? "\t" : c === "n" ? "\n" : "\\"));

import React from "react";

/** A cell that reads as a number (`12,000`, `-3.5`, `15%`): a column of them is set to the right, as a spreadsheet sets it. */
const NUMBER = /^[+-]?[\d,]+(\.\d+)?%?$/;

/**
 * The first rows of a table an Agent's reply made (design 2026-12-16 §3; the wire's `files[].preview`, data/viewmodel.js
 * `tablePreviewOf`), small and quiet under its file card: its column titles, at most five rows of six columns as they show in the file,
 * and how many rows and columns it has in all. Wider than the column, it scrolls sideways inside itself; the page never does.
 */
export function TablePreview({ preview, name }) {
  // A column of numbers is set to the right, its title too (a column with nothing in it stays as text is).
  const numeric = preview.columns.map((_, c) => {
    const cells = preview.rows.map((row) => row[c]).filter((v) => v !== "");
    return cells.length > 0 && cells.every((v) => NUMBER.test(v));
  });
  return (
    <figure className="table-preview">
      <div className="table-preview-scroll" tabIndex={0} role="region" aria-label={`${name} 的前几行`}>
        <table>
          <thead>
            <tr>
              {preview.columns.map((title, i) => (
                <th key={i} scope="col" className={numeric[i] ? "cell-num" : undefined}>
                  {title}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {preview.rows.map((row, r) => (
              <tr key={r}>
                {row.map((value, c) => (
                  <td key={c} className={numeric[c] ? "cell-num" : undefined}>
                    {value}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <figcaption>
        共 {preview.rowCount} 行 · {preview.columnCount} 列
      </figcaption>
    </figure>
  );
}

/**
 * The beginning of a Word file or a PDF an Agent's reply made (design 2026-12-16 §3; the wire's `files[].preview` with a `title`), small
 * and quiet under its card: its title, its first lines, and a PDF's pages.
 */
export function DocumentPreview({ preview }) {
  return (
    <figure className="doc-preview">
      <strong className="doc-preview-title">{preview.title}</strong>
      {preview.lines.map((line, i) => (
        <p key={i}>{line}</p>
      ))}
      {preview.pages !== undefined && <figcaption>共 {preview.pages} 页</figcaption>}
    </figure>
  );
}

import React from "react";
import { WideTable } from "./WideTable.jsx";

/** A cell that reads as a number (`12,000`, `-3.5`, `15%`): a column of them is set to the right, as a spreadsheet sets it. */
const NUMBER = /^[+-]?[\d,]+(\.\d+)?%?$/;

/**
 * The first rows under a workbook's card. Only a table made here has known totals.
 * Wider than the column, it scrolls sideways inside itself; the page never does.
 * `tap` (both previews): what a click on it does, `{onClick}`, when the file opens in the app. No button of its own: the card's is.
 */
export function TablePreview({ preview, name, tap = null }) {
  // A column of numbers is set to the right, its title too (a column with nothing in it stays as text is).
  const numeric = preview.columns.map((_, c) => {
    const cells = preview.rows.map((row) => row[c]).filter((v) => v !== "");
    return cells.length > 0 && cells.every((v) => NUMBER.test(v));
  });
  return (
    <figure className="table-preview" data-opens={tap ? "" : undefined} {...tap}>
      <WideTable className="table-preview-scroll" tabIndex={0} role="region" aria-label={`${name} 的前几行`}>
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
      </WideTable>
      {preview.rowCount !== undefined && preview.columnCount !== undefined && (
        <figcaption>
          共 {preview.rowCount} 行 · {preview.columnCount} 列
        </figcaption>
      )}
    </figure>
  );
}

/**
 * A document's title and first lines under its card. A PDF made here also has a page count.
 */
export function DocumentPreview({ preview, tap = null }) {
  return (
    <figure className="doc-preview" data-opens={tap ? "" : undefined} {...tap}>
      <strong className="doc-preview-title">{preview.title}</strong>
      {preview.lines.map((line, i) => (
        <p key={i}>{line}</p>
      ))}
      {preview.pages !== undefined && <figcaption>共 {preview.pages} 页</figcaption>}
    </figure>
  );
}

import React from "react";

/**
 * The chart of a table an Agent made (design 2026-12-23, docs/design/2026-12-23-charts.md), under the file's card, where the first rows of
 * a table without one stand. It arrives as the names and numbers in words, exactly as the file shows them, with the numbers themselves
 * beside them (viewmodel.js `chartOf`): the words are printed, the numbers are drawn, and none is worked out here.
 *
 * Bars and shares are real tables; the bars and the ring are hidden from a screen reader: every fact stands beside them. A line is hidden
 * whole, and its highest, its lowest and all its points can be read.
 * `tap`: what a click on it does when the file opens in the app, as for the other previews (TablePreview.jsx).
 */
export function ChartPreview({ chart, name, tap = null }) {
  const scaleOf = scales(chart);
  const Drawing = chart.kind === "line" ? Line : chart.kind === "pie" ? Share : Bars;
  // (One width for all its tables: a bar of the one compares with a bar of the other.)
  const widths = {
    "--name": `${emsOf([...chart.labels, chart.names, "合计"], 7.5)}em`,
    "--number": `${Math.max(4, emsOf(chart.series.flatMap((s) => [...s.values, s.total ?? ""]), 9.5))}em`,
  };
  return (
    <figure className="chart-preview" aria-label={`${name} 的图`} style={widths} data-opens={tap ? "" : undefined} {...tap}>
      {chart.series.map((series, i) => (
        <Drawing key={i} chart={chart} series={series} scale={scaleOf(series)} />
      ))}
      {chart.note !== undefined && <figcaption>{chart.note}</figcaption>}
    </figure>
  );
}

/**
 * Columns of one unit are drawn to one scale, so that a longer bar is always more; a column without a unit has a scale of its own.
 * The row that puts the rest together is no part of it: it stands for many names, and would make every other bar short.
 */
function scales(chart) {
  const own = (s) => s.exact.slice(0, chart.rest ? -1 : undefined).filter((v) => v !== null);
  return (series) => {
    const all = chart.series.filter((s) => s === series || (s.unit !== undefined && s.unit === series.unit)).flatMap(own);
    return { min: Math.min(...all), max: Math.max(...all) };
  };
}

/** How wide a column of these texts wants to be, in em: a Chinese character is one wide, a letter or a digit (the total's are bold) under two thirds, a separator a third. */
const emsOf = (texts, most) => Math.min(most, Number(Math.max(...texts.map((t) => Array.from(t).reduce((n, c) => n + (c > "\u02ff" ? 1 : c === "," || c === "." ? 0.32 : 0.64), 0))).toFixed(2)));
const percent = (n) => `${Number(n.toFixed(2))}%`;

/** Bars and shares: a name, its bar (or the colour of its piece), its number (and its percent), then what they come to. */
function Rows({ chart, series, mark = null, swatch = null }) {
  const shares = series.shares;
  return (
    <table>
      <colgroup>
        <col className={mark ? "chart-name" : undefined} />
        {mark && <col />}
        <col className="chart-number" />
        {shares && <col className="chart-share" />}
      </colgroup>
      <thead>
        <tr>
          <th scope="col">{chart.names}</th>
          <th scope="col" colSpan={mark ? 2 : 1} className="cell-num">
            {series.title}
          </th>
          {shares && (
            <th scope="col" className="cell-num">
              占比
            </th>
          )}
        </tr>
      </thead>
      <tbody>
        {chart.labels.map((label, i) => (
          <tr key={i}>
            <th scope="row">
              {swatch?.(i)}
              {label}
            </th>
            {mark && (
              <td className="chart-mark" aria-hidden="true">
                {mark(i)}
              </td>
            )}
            <td className="cell-num">{series.values[i]}</td>
            {shares && <td className="cell-num">{shares[i]}</td>}
          </tr>
        ))}
      </tbody>
      {series.total !== undefined && (
        <tfoot>
          <tr>
            <th scope="row">合计</th>
            {mark && <td className="chart-mark" aria-hidden="true" />}
            <td className="cell-num">{series.total}</td>
            {shares && <td />}
          </tr>
        </tfoot>
      )}
    </table>
  );
}

function Bars({ chart, series, scale }) {
  // Lengths start from zero, whatever the smallest number is; one below zero goes to the left of it.
  const low = Math.min(0, scale.min);
  const span = Math.max(0, scale.max) - low || 1;
  const mark = (i) => {
    const v = series.exact[i];
    if (v === null || (chart.rest && i === chart.labels.length - 1)) return null;
    return (
      <span className="chart-track">
        {v !== 0 && <i style={{ left: percent(((Math.min(v, 0) - low) / span) * 100), width: percent((Math.abs(v) / span) * 100) }} />}
        {low < 0 && <b style={{ left: percent((-low / span) * 100) }} />}
      </span>
    );
  };
  return <Rows chart={chart} series={series} mark={mark} />;
}

/** The ring's radius and its band, in the units of its own box; the gap between two pieces, in hundredths of the ring. */
const RADIUS = 38;
const BAND = 16;
const GAP = 1;

function Share({ chart, series }) {
  const parts = series.exact;
  const whole = parts.reduce((n, v) => n + Math.max(0, v ?? 0), 0) || 1;
  const last = parts.length - 1;
  // From the full colour to a paler one, in the order of the rows; what the rest comes to is grey, for it is no name of its own.
  const steps = Math.max(1, last - (chart.rest ? 1 : 0));
  const shade = (i) => (chart.rest && i === last ? { color: "var(--ink-3)", opacity: 0.55 } : { opacity: Number((1 - 0.62 * (i / steps)).toFixed(2)) });
  let from = 0;
  const pieces = parts.flatMap((v, i) => {
    const size = (Math.max(0, v ?? 0) / whole) * 100;
    const start = from;
    from += size;
    if (size === 0) return [];
    // (One piece is the whole ring, with no gap; the smallest is still there to see.)
    const drawn = size >= 100 ? 100 : Math.max(size - GAP, 0.4);
    return [<circle key={i} cx="50" cy="50" r={RADIUS} pathLength="100" strokeWidth={BAND} strokeDasharray={`${drawn.toFixed(2)} ${(100 - drawn).toFixed(2)}`} strokeDashoffset={(-start).toFixed(2)} style={shade(i)} />];
  });
  // The ring shows how large each is; a row only says which piece is its own (a name without a piece keeps the place empty).
  const swatch = (i) => <i className="chart-swatch" aria-hidden="true" style={parts[i] > 0 ? shade(i) : { visibility: "hidden" }} />;
  return (
    <>
      <svg className="chart-ring" viewBox="0 0 100 100" aria-hidden="true">
        <g transform="rotate(-90 50 50)">{pieces}</g>
      </svg>
      <Rows chart={chart} series={series} swatch={swatch} />
    </>
  );
}

function Line({ chart, series, scale }) {
  const values = series.exact;
  // Days stand at their true distance; names that are no days, evenly.
  const days = (chart.at ?? chart.labels).map((d) => Date.parse(`${d}T00:00:00Z`));
  const place = days.every((d, i) => Number.isFinite(d) && d >= days[Math.max(0, i - 1)]) && days.at(-1) > days[0] ? days.map((d) => (d - days[0]) / (days.at(-1) - days[0])) : values.map((_, i) => (values.length === 1 ? 0.5 : i / (values.length - 1)));
  const span = scale.max - scale.min;
  const x = (i) => Number((place[i] * 100).toFixed(2));
  const y = (v) => Number((span === 0 ? 50 : ((scale.max - v) / span) * 100).toFixed(2));
  // An empty cell leaves a gap: the line stops and starts again. (A point alone between two gaps is a dot: a line of no length.)
  let open = false;
  const path = values
    .flatMap((v, i) => {
      if (v === null) return (open = false), [];
      const step = `${open ? "L" : "M"}${x(i)} ${y(v)}${open || (values[i + 1] ?? null) !== null ? "" : "h0.01"}`;
      open = true;
      return [step];
    })
    .join("");
  const there = values.flatMap((v, i) => (v === null ? [] : [i]));
  const high = there.reduce((a, b) => (values[b] > values[a] ? b : a), there[0]);
  const low = there.reduce((a, b) => (values[b] < values[a] ? b : a), there[0]);
  const ends = there.length === 0 ? [] : high === low ? [["high", high]] : [["high", high], ["low", low]];
  return (
    <div className="chart-line">
      <strong>{series.title}</strong>
      <dl className="chart-ends">
        {ends.map(([end, i]) => (
          <div key={end}>
            <dt data-end={end}>{end === "high" ? "最高" : "最低"}</dt>
            <dd>
              {chart.labels[i]} <b>{series.values[i]}</b>
            </dd>
          </div>
        ))}
      </dl>
      <div className="chart-plot" aria-hidden="true">
        <svg viewBox="0 0 100 100" preserveAspectRatio="none">
          {scale.min < 0 && scale.max > 0 && <path className="chart-zero" d={`M0 ${y(0)}H100`} />}
          <path d={path} />
        </svg>
        {ends.map(([end, i]) => (
          <i key={end} data-end={end} style={{ left: `${x(i)}%`, top: `${y(values[i])}%` }} />
        ))}
      </div>
      <div className="chart-axis" aria-hidden="true">
        <span>{chart.labels[0]}</span>
        <span>{chart.labels.at(-1)}</span>
      </div>
      {/* A tap in here opens and reads the numbers; it is not a tap on the file. */}
      <details onClick={(e) => e.stopPropagation()}>
        <summary>数字</summary>
        <div className="chart-points" tabIndex={0} role="region" aria-label={`${series.title}的数字`}>
          <table>
            <thead>
              <tr>
                <th scope="col">{chart.names}</th>
                <th scope="col" className="cell-num">
                  {series.title}
                </th>
              </tr>
            </thead>
            <tbody>
              {chart.labels.map((label, i) => (
                <tr key={i}>
                  <th scope="row">{label}</th>
                  <td className="cell-num">{series.values[i]}</td>
                </tr>
              ))}
            </tbody>
            {series.total !== undefined && (
              <tfoot>
                <tr>
                  <th scope="row">合计</th>
                  <td className="cell-num">{series.total}</td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </details>
    </div>
  );
}

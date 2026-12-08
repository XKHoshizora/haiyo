#!/usr/bin/env node
// Second labeller, step 3 (run only after continue-labels.jsonl and start-labels.jsonl were written and committed): agreement of the
// second labels with the first labeller's, on the held-out halves.
//   node app/service/calibration/second/compare.mjs
// Prints, for each bench: overall agreement, per language, per original label, per original tag (CONTINUE: q / bye / hush; START:
// ended), per item class, sure vs unsure; Cohen's kappa on the four labels (a / b / either / nobody, with "either" resolved to the
// Agent the other side named) and on the binary decision (someone speaks / nobody); and every disagreement as ids, positions and
// labels — never message text. "either" agrees with either Agent; never with nobody.
// Side effect: adds the original `id` to each record of the two label files (the labels themselves are left as they are).
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CAL = join(HERE, '..')
const jsonl = (p) => readFileSync(p, 'utf8').split(/\r?\n/).filter((l) => l.trim() !== '').map((l) => JSON.parse(l))
const map = JSON.parse(readFileSync(join(HERE, 'blind-map.json'), 'utf8'))

const agrees = (x, y) => x === y || (x === 'either' && (y === 'a' || y === 'b')) || (y === 'either' && (x === 'a' || x === 'b'))
/** The pair as kappa reads it: "either" against an Agent becomes that Agent on both sides. */
const resolved = (x, y) => (x === 'either' && (y === 'a' || y === 'b') ? [y, y] : y === 'either' && (x === 'a' || x === 'b') ? [x, x] : [x, y])
function kappa(pairs) {
  const n = pairs.length
  if (n === 0) return NaN
  const cats = [...new Set(pairs.flat())]
  const po = pairs.filter(([x, y]) => x === y).length / n
  const pe = cats.reduce((s, c) => s + (pairs.filter(([x]) => x === c).length / n) * (pairs.filter(([, y]) => y === c).length / n), 0)
  return pe === 1 ? 1 : (po - pe) / (1 - pe)
}
const pct = (k, n) => `${k}/${n} = ${n === 0 ? '—' : ((100 * k) / n).toFixed(1) + '%'}`
function breakdown(title, rows, keyOf) {
  const groups = new Map()
  for (const r of rows) {
    const k = keyOf(r)
    const g = groups.get(k) ?? []
    g.push(r)
    groups.set(k, g)
  }
  console.log(`  ${title}:`)
  for (const [k, g] of [...groups].sort((x, y) => String(x[0]).localeCompare(String(y[0])))) console.log(`    ${k || '(none)'}: ${pct(g.filter((r) => r.ok).length, g.length)}`)
}
function report(bench, rows, tagName) {
  console.log(`\n=== ${bench}: ${rows.length} judgements`)
  console.log(`  overall agreement: ${pct(rows.filter((r) => r.ok).length, rows.length)}`)
  const pairs = rows.map((r) => resolved(r.first, r.second))
  const bin = rows.map((r) => [r.first === 'nobody' ? 'nobody' : 'speak', r.second === 'nobody' ? 'nobody' : 'speak'])
  console.log(`  Cohen's kappa (a / b / either / nobody, either resolved): ${kappa(pairs).toFixed(3)}`)
  console.log(`  Cohen's kappa (speak / nobody): ${kappa(bin).toFixed(3)}`)
  const conf = new Map()
  for (const r of rows) conf.set(`${r.first} -> ${r.second}`, (conf.get(`${r.first} -> ${r.second}`) ?? 0) + 1)
  console.log(`  first -> second counts: ${[...conf].sort().map(([k, n]) => `${k}: ${n}`).join('; ')}`)
  breakdown('per language', rows, (r) => r.lang)
  breakdown('per original label', rows, (r) => r.first)
  breakdown(`per original ${tagName}`, rows, (r) => r.tag)
  breakdown('per item class', rows, (r) => r.cls)
  breakdown('second labeller sure / unsure', rows, (r) => (r.sure ? 'sure' : 'unsure'))
  const bad = rows.filter((r) => !r.ok)
  console.log(`  disagreements (${bad.length}):`)
  for (const r of bad) console.log(`    ${r.id}${r.position === undefined ? '' : ` @${r.position}`} [${r.blind}] ${r.lang} ${r.cls} by=${r.by ?? '-'} first=${r.first}${r.tag ? `(${r.tag})` : ''} second=${r.second}${r.sure ? '' : '?'}`)
}

// CONTINUE
const contOrig = new Map(jsonl(join(CAL, 'friend-continue.jsonl')).map((v) => [v.id, v]))
const contMine = jsonl(join(HERE, 'continue-labels.jsonl'))
const contRows = contMine.map((m) => {
  const id = map.continue[m.blind]
  const v = contOrig.get(id)
  if (!v || !v.heldout) throw new Error(`${m.blind}: no held-out original`)
  const row = v.turns[m.position]
  return { id, blind: m.blind, position: m.position, lang: v.lang, cls: v.class, by: row[0], first: row[2], tag: row[3], second: m.label, sure: m.sure, ok: agrees(row[2], m.label) }
})
const heldTurns = [...contOrig.values()].filter((v) => v.heldout).reduce((n, v) => n + v.turns.length, 0)
if (heldTurns !== contRows.length) throw new Error(`continue: ${contRows.length} labels for ${heldTurns} held-out turns`)
report('CONTINUE', contRows, 'tag')

// START
const startOrig = new Map(jsonl(join(CAL, 'friend-start.jsonl')).map((v) => [v.id, v]))
const startMine = jsonl(join(HERE, 'start-labels.jsonl'))
const startRows = startMine.map((m) => {
  const id = map.start[m.blind]
  const v = startOrig.get(id)
  if (!v || !v.heldout) throw new Error(`${m.blind}: no held-out original`)
  return { id, blind: m.blind, lang: v.lang, cls: v.class, first: v.label, tag: `${v.ended}${v.ended ? ` ${v.quietHours}h` : ''}`, second: m.label, sure: m.sure, ok: agrees(v.label, m.label) }
})
if ([...startOrig.values()].filter((v) => v.heldout).length !== startRows.length) throw new Error('start: not every held-out tail labelled')
report('START', startRows, 'ended')

// Attach the original ids to the label files (labels unchanged).
writeFileSync(join(HERE, 'continue-labels.jsonl'), contMine.map((m) => JSON.stringify({ id: map.continue[m.blind], blind: m.blind, position: m.position, label: m.label, sure: m.sure })).join('\n') + '\n')
writeFileSync(join(HERE, 'start-labels.jsonl'), startMine.map((m) => JSON.stringify({ id: map.start[m.blind], blind: m.blind, label: m.label, sure: m.sure })).join('\n') + '\n')

#!/usr/bin/env node
// Second labeller, step 1: BLIND copies of the friends' benches' held-out halves, for a second, independent labelling.
//   node app/service/calibration/second/blind.mjs
// Reads calibration/friend-continue.jsonl and friend-start.jsonl and writes, beside this script:
//   continue.blind.jsonl  one held-out conversation per line: { blind, lang, a, b, oa, ob, turns: [[position, by, text], …] }
//                         — every turn's label (row[2], who should speak next) and tag (row[3], q / bye / hush) removed; the
//                         position (0-based) kept, since every turn is labelled in the original.
//   start.blind.jsonl     one held-out tail per line: { blind, lang, a, b, oa, ob, cards, quietHours, tail: [[by, text], …] }
//                         — `label` and `ended` removed.
//   blind-map.json        blind id → original id: the ids may name a class, so the blind copies carry opaque ids (C001…, S001…)
//                         in a shuffled (seeded) order. The labeller does not open this file; compare.mjs uses it.
// Removed from both: `class` (a class name can say the answer), `heldout` (only held-out items are kept), and the original `id`.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CAL = join(HERE, '..')
const read = (file) => readFileSync(join(CAL, file), 'utf8').split(/\r?\n/).filter((l) => l.trim() !== '').map((l) => JSON.parse(l))

/** A seeded shuffle (mulberry32), so the blind order says nothing of the original order and is the same on every run. */
function shuffled(list, seed) {
  let s = seed >>> 0
  const rnd = () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const out = [...list]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

const map = { continue: {}, start: {} }
const pad = (n) => String(n).padStart(3, '0')

const cont = shuffled(read('friend-continue.jsonl').filter((v) => v.heldout === true), 20261208)
const contOut = cont.map((v, i) => {
  const blind = `C${pad(i + 1)}`
  map.continue[blind] = v.id
  return { blind, lang: v.lang, a: v.a, b: v.b, oa: v.oa, ob: v.ob, turns: v.turns.map((row, p) => [p, row[0], row[1]]) }
})

const start = shuffled(read('friend-start.jsonl').filter((v) => v.heldout === true), 20261209)
const startOut = start.map((v, i) => {
  const blind = `S${pad(i + 1)}`
  map.start[blind] = v.id
  return { blind, lang: v.lang, a: v.a, b: v.b, oa: v.oa, ob: v.ob, cards: v.cards, quietHours: v.quietHours, tail: v.tail.map((row) => [row[0], row[1]]) }
})

writeFileSync(join(HERE, 'continue.blind.jsonl'), contOut.map((v) => JSON.stringify(v)).join('\n') + '\n')
writeFileSync(join(HERE, 'start.blind.jsonl'), startOut.map((v) => JSON.stringify(v)).join('\n') + '\n')
writeFileSync(join(HERE, 'blind-map.json'), JSON.stringify(map, null, 2) + '\n')
const turns = contOut.reduce((n, v) => n + v.turns.length, 0)
console.log(`continue: ${contOut.length} held-out conversations, ${turns} turn positions; start: ${startOut.length} held-out tails`)

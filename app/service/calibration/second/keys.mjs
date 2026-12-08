#!/usr/bin/env node
// Second labeller, step 1a: which KEY NAMES the friends' bench records hold — never a value. Prints, per bench file, every top-level key
// with how many records carry it and the JS type of its values, and, for the per-message rows (turns / tail), the row lengths found and
// the type of each position. Nothing else: no text, no label.
//   node app/service/calibration/second/keys.mjs
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const CAL = join(dirname(fileURLToPath(import.meta.url)), '..')
const typeOf = (x) => (Array.isArray(x) ? 'array' : x === null ? 'null' : typeof x)

for (const file of ['friend-continue.jsonl', 'friend-start.jsonl']) {
  const items = readFileSync(join(CAL, file), 'utf8').split(/\r?\n/).filter((l) => l.trim() !== '').map((l) => JSON.parse(l))
  const keys = new Map()
  const rowShapes = new Map()
  for (const v of items) {
    for (const [k, x] of Object.entries(v)) {
      const e = keys.get(k) ?? { n: 0, types: new Set() }
      e.n++
      e.types.add(typeOf(x))
      keys.set(k, e)
      if (Array.isArray(x) && x.every(Array.isArray)) {
        for (const row of x) {
          const shape = `${k}[] length ${row.length}: ${row.map(typeOf).join(', ')}`
          rowShapes.set(shape, (rowShapes.get(shape) ?? 0) + 1)
        }
      }
      if (Array.isArray(x) && x.length > 0 && x.every((c) => typeOf(c) === 'object')) {
        const sub = new Set(x.flatMap((c) => Object.keys(c)))
        rowShapes.set(`${k}[] object keys: ${[...sub].join(', ')}`, x.length)
      }
    }
  }
  console.log(`${file}: ${items.length} records`)
  for (const [k, e] of keys) console.log(`  key ${k}: in ${e.n}, types ${[...e.types].join('/')}`)
  for (const [s, n] of rowShapes) console.log(`  ${s}  (${n})`)
}

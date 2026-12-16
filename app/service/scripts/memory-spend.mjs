#!/usr/bin/env node
// Prints what memory really spends of the site's daily allowance per owner (docs/design/2026-12-08-knows-you-better.md, T0.0):
// the median, the 95th percentile and the most an owner used in a day, how many owner-days reached the allowance, and what one
// memory call cost. Counts and points only: no owner, no conversation, no note, no text is read into the output.
//
//   DATABASE_URL=postgres://... node scripts/memory-spend.mjs [--days N] [--points P]      (default 30 days, 20 points)
//
// Reads only DATABASE_URL from the environment; every statement runs in a READ ONLY transaction. `--points` is the site's
// MEMORY.freeDailyPoints (20 unless the site set another, or the back office's 每日额度 changed it: give the number in effect).
// The numbers are the service's own `readSpend` (src/memory/spend.ts).
import pg from 'pg'
import { formatSpend, readSpend } from '../src/memory/spend.ts'

const url = process.env.DATABASE_URL
if (!url) {
  console.error('DATABASE_URL is not set')
  process.exit(1)
}
const arg = (name, fallback, max) => {
  const at = process.argv.indexOf(name)
  const n = at === -1 ? fallback : Number(process.argv[at + 1])
  if (!Number.isInteger(n) || n < 1 || n > max) {
    console.error(`${name} needs a whole number from 1 to ${max}`)
    process.exit(1)
  }
  return n
}
const days = arg('--days', 30, 366)
const points = arg('--points', 20, 1_000_000)
const pool = new pg.Pool({ connectionString: url, max: 1 })
const client = await pool.connect()
try {
  await client.query('begin transaction read only')
  console.log(formatSpend(await readSpend(client, days, points)))
  await client.query('rollback')
} finally {
  client.release()
  await pool.end()
}

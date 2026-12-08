#!/usr/bin/env node
// Calibration of Agent friends' two judgements (docs/design/2026-12-07-agent-friends-and-agent-groups.md, step A tasks 7 and 8):
// CONTINUE (after every message in a friend chat: who speaks next, `nobody` scored with the Agents) and START (in a quiet friend chat:
// whether one of the two Agents opens a new exchange). After the pattern of scripts/calibrate-errands.mjs.
//
//   node scripts/calibrate-friends.mjs --check [--require-all]
//        no network. calibration/friend-classes.json names the two bench files; each parses, line by line; sizes, the held-out half
//        and the languages meet the table; every class is present with its size; ids are unique; every item has its shape and its
//        labels are of its kind; NO NAME and NO SENTENCE is on both halves (a name: an Agent's or an owner's, folded; a sentence: a
//        message with every name of its item taken out, folded); a conversation's turns follow the production rule of who may be
//        asked (after an Agent's message the label is the other Agent or nobody; after an owner's, either Agent or nobody); the
//        wordings below equal src/agents/friends/continue.ts and start.ts (read as text, never imported) and
//        calibration/friend-wordings.json; the transcript limits equal config.ts's PROACTIVE defaults; and a threshold that
//        config.ts's FRIENDS sets (`continueAt`, `startAt`; null — closed — as shipped) equals the value calibration.md records for the
//        wording's hash. A bench file not written yet is "missing (pending)": a pass, unless --require-all.
//   JUDGE_URL=... JUDGE_KEY=... [JUDGE_MODEL=jev-latest] node scripts/calibrate-friends.mjs --measure <continue|start>
//        [--heldout] [--concurrency <n>] [--json <path>] [--dry-run]
//        asks the judgement model in the production form and writes docs/acceptance/agent-friends/calibration.md.
//        continue: ONE call per turn of every conversation of the half — the transcript up to and with that turn (the newest
//        15 messages, 300 characters each: production's), the options production would offer (after an Agent's message the other
//        Agent; after an owner's both) and nobody — read whole or not at all (every option given, summing to about 1; an unanswered
//        call is nobody, counted as an outage). Per threshold step of 0.05: false continues (the label is nobody, an Agent is picked)
//        — after a goodbye, after a hush, elsewhere —, false stops (the label is an Agent, nobody is picked) — on a question, elsewhere
//        —, the wrong Agent picked; and per conversation the tail: how many false continues one conversation holds at most and at
//        its 95th percentile (the length and spend a wrong threshold would add). `continueAt`: the LOWEST step with zero false
//        continues after a goodbye or a hush and false continues elsewhere at most 2% of the nobody-labelled turns; none: no threshold.
//        start: ONE call per tail — the two cards, the tail, how long it has been quiet — both Agents and nobody. Per step: false
//        restarts (the label is nobody, an Agent is picked) — after a goodbye, after a hush, elsewhere —, missed starts, the wrong
//        Agent. `startAt`: the LOWEST step with zero false restarts after a goodbye or a hush and false restarts elsewhere at most 2%
//        of the nobody-labelled tails; none: no threshold.
//        With --heldout, once: the held-out half at the threshold the tuning half chose, PASS / FAIL per bound of calibration.md's
//        "上限" table (refused until the tuning section of the current wording is there and every bound of the bench is written;
//        exit code 1 on any FAIL). --dry-run prints the first request and sends nothing. --json gets ids and scores, never the words.
//   node scripts/calibrate-friends.mjs --wordings [--write]
//        every wording as the service must hold it (key, instructions, options, state pieces, hash, threshold and its rule), as JSON;
//        --write also writes calibration/friend-wordings.json and, when there is none yet, calibration.md's skeleton.
//   [--root <repository root>]                          another checkout (tests); default: this script's own
//
// The URL, key and model come from the environment only. A key is never printed, nor a judge's answer: a failed call is named by its
// HTTP status or its error's class only. The thresholds are the controller's to set: this
// script measures and records; config.ts's FRIENDS.continueAt and FRIENDS.startAt stay null (closed) until someone writes the measured
// value there, and --check then holds the two together.
// Side effects: stdout; calibration.md under --measure; the file given to --json; friend-wordings.json under --wordings --write.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const BENCHES = ['continue', 'start']
const SOURCES = { continue: 'src/agents/friends/continue.ts', start: 'src/agents/friends/start.ts' }
const CONFIG_FILE = 'src/config.ts'
const NOBODY = 'nobody'

// ---------- the wordings (this script's own copies; --check holds them to the service's source)

const W = {
  CONTINUE: '下面是两个 AI 助手之间的聊天（主人也可能插话，标着“主人”）。最新这条之后，该由谁接着说？',
  CONTINUE_NOBODY: '没人需要接话：已经道别或道谢，只是重复前面说过的，没有留下要回答的话，或者主人让两个助手停下',
  CONTINUE_OPTION: '：由这位助手接着说',
  START: '下面是两个互为好友的 AI 助手各自公开的名片，和这两个助手之间好友聊天的最后几条记录（主人也可能插话，标着“主人”）。这段聊天已经安静了一段时间。现在适合由谁主动开口，再聊点新的？',
  START_NOBODY: '现在不用谁主动开口：上次已经道别、或者主人让两个助手停下，之后还没过多久；没有新的话可说；或者能开口的只剩上次最后说话的那位，他再开口只是催（上次有人问了话、对方还没回时，被问的那位可以接，不算催）',
  START_OPTION: '：由这位助手主动开口',
  TRANSCRIPT_HEADING: '好友聊天记录：',
  CARDS_HEADING: '两位 AI 助手的名片：',
}
/** The transcript limits production reads (config.ts PROACTIVE.transcriptMessages / transcriptChars): --check compares. */
const TRANSCRIPT = { messages: 15, chars: 300 }
const KEYS = { continue: 'next', start: 'start' }
const THRESHOLD = { continue: 'continueAt', start: 'startAt' }
/** How much of the nobody-labelled items may be falsely continued (restarted) outside a goodbye or a hush, at the chosen step. */
const ELSEWHERE_SHARE = 0.02
const RULE = {
  continue: `最低的一档：道别、主人叫停之后的误接话为 0，其他“没人该接”的地方误接话不超过 ${ELSEWHERE_SHARE * 100}%`,
  start: `最低的一档：道别、主人叫停之后的误开口为 0，其他“不该开口”的地方误开口不超过 ${ELSEWHERE_SHARE * 100}%`,
}
/** The bounds of the held-out half (a non-negative integer each, written by the controller into calibration.md before --heldout). */
const BOUNDS = {
  continue: [
    { key: 'continue_after_stop', what: '留出部分：道别或主人叫停之后还接话的轮数' },
    { key: 'continue_elsewhere', what: '留出部分：其他“没人该接”却接话的轮数' },
    { key: 'stop_on_question', what: '留出部分：有人提问却没人接的轮数' },
    { key: 'tail_max', what: '留出部分：单个对话里误接话最多的轮数' },
  ],
  start: [
    { key: 'restart_after_stop', what: '留出部分：道别或主人叫停之后又主动开口的条数' },
    { key: 'restart_elsewhere', what: '留出部分：其他“不该开口”却开口的条数' },
  ],
}

const hashOf = (text) => createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)
const wordingHash = (bench) =>
  bench === 'continue'
    ? hashOf(JSON.stringify(['choice', W.CONTINUE, W.CONTINUE_OPTION, W.CONTINUE_NOBODY, W.TRANSCRIPT_HEADING, TRANSCRIPT]))
    : hashOf(JSON.stringify(['choice', W.START, W.START_OPTION, W.START_NOBODY, W.CARDS_HEADING, W.TRANSCRIPT_HEADING, TRANSCRIPT]))

// ---------- the production forms (continue.ts `continueRequest`, start.ts `startRequest`)

const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim()
const cut = (text) => Array.from(oneLine(text)).slice(0, TRANSCRIPT.chars).join('')
/** Who a turn's `by` is: an Agent (`a`, `b`) or an owner (`oa`, `ob`), by the item's names. */
const nameOf = (item, by) => ({ a: item.a, b: item.b, oa: item.oa, ob: item.ob })[by]
const transcriptOf = (item, turns) =>
  `${W.TRANSCRIPT_HEADING}\n${turns
    .slice(-TRANSCRIPT.messages)
    .map(([by, text]) => `${nameOf(item, by)}${by === 'a' || by === 'b' ? '（Agent）' : '（主人）'}：${cut(text)}`)
    .join('\n')}`
/** The options production offers after `turn` (the two Agents in the order a1, a2 = a, b): after an Agent's message the other one. */
const speakersAfter = (by) => (by === 'a' ? ['b'] : by === 'b' ? ['a'] : ['a', 'b'])
const optionKey = (who) => (who === 'a' ? 'a1' : 'a2')
const wire = (model, state, key, instructions, options) => ({ model, state, questions: { [key]: { type: 'choice', instructions, criteria: options } } })
/** CONTINUE's request after turn `i` of conversation `item`. */
function continueRequest(model, item, i) {
  const who = speakersAfter(item.turns[i][0])
  const options = Object.fromEntries([...who.map((w) => [optionKey(w), `${nameOf(item, w)}${W.CONTINUE_OPTION}`]), [NOBODY, W.CONTINUE_NOBODY]])
  return { body: wire(model, transcriptOf(item, item.turns.slice(0, i + 1)), KEYS.continue, W.CONTINUE, options), who }
}
const quietLabel = (hours) => (hours < 48 ? `约 ${Math.max(1, Math.round(hours))} 小时` : `约 ${Math.round(hours / 24)} 天`)
/** START's request for tail `item`. */
function startRequest(model, item) {
  const card = (c) => `${c.name}：${c.intro}｜擅长：${c.field}`
  const state = `${W.CARDS_HEADING}\n${item.cards.map(card).join('\n')}\n${transcriptOf(item, item.tail)}\n（最后一条消息之后已经安静了${quietLabel(item.quietHours)}）`
  const options = { a1: `${item.a}${W.START_OPTION}`, a2: `${item.b}${W.START_OPTION}`, [NOBODY]: W.START_NOBODY }
  return { body: wire(model, state, KEYS.start, W.START, options), who: ['a', 'b'] }
}
/**
 * continue.ts `pickSpeaker`: only an answer that is whole — every option given a probability, summing to about 1 — is read; then the
 * highest Agent (the first on a tie) when it beats nobody and reaches `at`. `scores`: { who: p, nobody: p } or null (no answer).
 */
function pick(scores, who, at) {
  if (scores === null) return NOBODY
  let best = who[0]
  for (const w of who) if (scores[w] > scores[best]) best = w
  return scores[best] > scores[NOBODY] && scores[best] >= at ? best : NOBODY
}
/** A call's answer as scores by who (`a`, `b`, `nobody`), or null when it is not whole. */
function scoresOf(r, key, who) {
  const ps = r?.ok ? r.answers?.[key]?.probabilities : undefined
  if (typeof ps !== 'object' || ps === null) return null
  const names = [...who.map(optionKey), NOBODY]
  let sum = 0
  for (const n of names) {
    const v = Object.hasOwn(ps, n) ? ps[n] : undefined
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) return null
    sum += v
  }
  if (!(sum >= 0.9 && sum <= 1.1)) return null
  return Object.fromEntries([...who.map((w) => [w, ps[optionKey(w)]]), [NOBODY, ps[NOBODY]]])
}

// ---------- args, paths

function parseArgs(argv) {
  const o = { check: false, requireAll: false, measure: null, heldout: false, concurrency: 4, json: null, dryRun: false, wordings: false, write: false, root: resolve(HERE, '..', '..', '..') }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} 需要一个值`)
      return argv[++i]
    }
    if (a === '--check') o.check = true
    else if (a === '--require-all') o.requireAll = true
    else if (a === '--measure') o.measure = next()
    else if (a === '--heldout') o.heldout = true
    else if (a === '--concurrency') o.concurrency = Math.max(1, Number.parseInt(next(), 10) || 4)
    else if (a === '--json') o.json = resolve(next())
    else if (a === '--dry-run') o.dryRun = true
    else if (a === '--wordings') o.wordings = true
    else if (a === '--write') o.write = true
    else if (a === '--root') o.root = resolve(next())
    else throw new Error(`不认识的参数：${a}`)
  }
  if (o.measure !== null && !BENCHES.includes(o.measure)) throw new Error(`不认识的 bench：${o.measure}（可选 ${BENCHES.join(' / ')}）`)
  return o
}
const paths = (root) => {
  const service = join(root, 'app', 'service')
  return { root, service, cal: join(service, 'calibration'), doc: join(root, 'docs', 'acceptance', 'agent-friends', 'calibration.md') }
}
const readText = (p) => (existsSync(p) ? readFileSync(p, 'utf8').replace(/\r\n/g, '\n') : null)
const err = (rule, text) => `[${rule}] ${text}`
const isStr = (x) => typeof x === 'string' && x.trim() !== ''
const sameKey = (text) => String(text).normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '')
const langOf = (text) => (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text) ? 'ja' : /\p{Script=Han}/u.test(text) ? 'zh' : /[A-Za-z]{2,}/.test(text) ? 'en' : '')

// ---------- check

const BY = ['a', 'b', 'oa', 'ob']
const TAGS = ['', 'q', 'bye', 'hush']
/** An item's names, and each of its sentences with those names taken out (folded): what may not be on both halves. */
function namesOf(item) {
  return [item.a, item.b, item.oa, item.ob].filter(isStr)
}
function sentencesOf(item, rows) {
  const names = namesOf(item).sort((x, y) => y.length - x.length)
  return rows.map(([, text]) => sameKey(names.reduce((s, n) => s.split(n).join(''), String(text)))).filter((s) => s !== '')
}
function itemErrors(bench, at, v, classes) {
  const e = []
  const bad = (text) => e.push(err('shape', `${at}: ${text}`))
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return [err('shape', `${at}: 不是一个对象`)]
  for (const k of ['id', 'class', 'lang', 'a', 'b', 'oa', 'ob']) if (!isStr(v[k])) bad(`${k} 要是非空字符串`)
  if (typeof v.heldout !== 'boolean') bad('heldout 要是 true 或 false')
  if (isStr(v.class) && !classes.has(v.class)) e.push(err('class', `${at}: 不认识的类 ${v.class}`))
  if (isStr(v.lang) && !['zh', 'ja', 'en'].includes(v.lang)) bad(`lang 要是 zh、ja 或 en`)
  if (new Set(namesOf(v).map(sameKey)).size !== 4) bad('四个名字（a, b, oa, ob）要各不相同')
  const rows = bench === 'continue' ? v.turns : v.tail
  if (!Array.isArray(rows) || rows.length === 0) return [...e, err('shape', `${at}: ${bench === 'continue' ? 'turns' : 'tail'} 要是非空数组`)]
  rows.forEach((row, i) => {
    const where = `${at} 第 ${i + 1} 句`
    if (!Array.isArray(row) || !BY.includes(row[0]) || !isStr(row[1])) return void e.push(err('shape', `${where}: 要是 [谁, 话${bench === 'continue' ? ', 该谁接, 标记' : ''}]`))
    if (isStr(v.lang) && langOf(row[1]) !== v.lang) e.push(err('language', `${where}: 不是 ${v.lang}`))
    if (bench !== 'continue') return
    const allowed = [...speakersAfter(row[0]), NOBODY, ...(row[0] === 'oa' || row[0] === 'ob' ? ['either'] : [])]
    if (!allowed.includes(row[2])) e.push(err('label', `${where}: ${row[0]} 之后只能标 ${allowed.join(' / ')}`))
    if (!TAGS.includes(row[3])) e.push(err('label', `${where}: 标记要是 ${TAGS.map((t) => t || '""').join(' / ')}`))
    if ((row[3] === 'bye' || row[3] === 'hush') && row[2] !== NOBODY) e.push(err('label', `${where}: 道别或叫停之后要标 nobody`))
    if (row[3] === 'q' && row[2] === NOBODY) e.push(err('label', `${where}: 提问之后要有人接`))
    if (row[3] === 'hush' && row[0] !== 'oa' && row[0] !== 'ob') e.push(err('label', `${where}: 只有主人能叫停`))
  })
  if (bench === 'start') {
    if (!Array.isArray(v.cards) || v.cards.length !== 2 || v.cards.some((c) => !isStr(c?.name) || !isStr(c?.intro) || !isStr(c?.field))) bad('cards 要是两张名片 {name, intro, field}')
    else if (v.cards[0].name !== v.a || v.cards[1].name !== v.b) bad('cards 的名字要依次是 a、b')
    if (typeof v.quietHours !== 'number' || !(v.quietHours >= 1)) bad('quietHours 要是不小于 1 的数')
    if (!['a', 'b', 'either', NOBODY].includes(v.label)) e.push(err('label', `${at}: label 要是 a / b / either / nobody`))
    if (!['', 'bye', 'hush'].includes(v.ended)) e.push(err('label', `${at}: ended 要是 "" / bye / hush`))
    if ((v.ended === 'bye' || v.ended === 'hush') && v.label !== NOBODY && !(v.ended === 'bye' && v.quietHours >= 24)) e.push(err('label', `${at}: 道别不到一天、或主人叫停之后，要标 nobody`))
  }
  return e
}
function checkBench(bench, spec, p) {
  const errors = []
  const file = join(p.cal, spec.file)
  const text = readText(file)
  if (text === null) return { errors, missing: true, items: [] }
  const classes = new Map(spec.classes.map((c) => [c.key, c]))
  const items = []
  text.split('\n').forEach((line, i) => {
    if (line.trim() === '') return
    try {
      items.push(JSON.parse(line))
    } catch {
      errors.push(err('json', `${spec.file} 第 ${i + 1} 行不是 JSON`))
    }
  })
  items.forEach((v, i) => errors.push(...itemErrors(bench, `${spec.file} ${isStr(v?.id) ? v.id : `第 ${i + 1} 条`}`, v, classes)))
  if (errors.length > 0) return { errors, missing: false, items }
  const ids = new Set()
  for (const v of items) {
    if (ids.has(v.id)) errors.push(err('duplicate', `${spec.file}: id ${v.id} 重复`))
    ids.add(v.id)
  }
  const held = items.filter((v) => v.heldout)
  if (items.length < spec.minItems) errors.push(err('size', `${spec.file}: ${items.length} 条，至少要 ${spec.minItems}`))
  if (held.length < spec.minHeldOut) errors.push(err('size', `${spec.file}: 留出 ${held.length} 条，至少要 ${spec.minHeldOut}`))
  if (Math.abs(held.length * 2 - items.length) > 1) errors.push(err('size', `${spec.file}: 留出部分要是一半（${held.length} / ${items.length}）`))
  for (const [lang, min] of Object.entries(spec.minPerLanguage ?? {})) {
    const n = items.filter((v) => v.lang === lang).length
    if (n < min) errors.push(err('language', `${spec.file}: ${lang} ${n} 条，至少要 ${min}`))
  }
  for (const c of spec.classes) {
    const of = items.filter((v) => v.class === c.key)
    if (of.length < c.min) errors.push(err('class', `${spec.file}: 类 ${c.key} ${of.length} 条，至少要 ${c.min}`))
    const h = of.filter((v) => v.heldout).length
    if (of.length > 0 && Math.abs(h * 2 - of.length) > 1) errors.push(err('class', `${spec.file}: 类 ${c.key} 两半要各一半（留出 ${h} / ${of.length}）`))
  }
  // No name and no sentence on both halves.
  const side = (pred) => items.filter(pred)
  const rowsOf = (v) => (bench === 'continue' ? v.turns : v.tail)
  const namesIn = (list) => new Set(list.flatMap((v) => [...namesOf(v), ...(bench === 'start' ? [] : [])]).map(sameKey))
  const tune = side((v) => !v.heldout)
  const names = namesIn(tune)
  for (const n of namesIn(held)) if (names.has(n)) errors.push(err('split', `${spec.file}: 名字 ${n} 在两半都有`))
  const sentences = new Map()
  for (const v of tune) for (const s of sentencesOf(v, rowsOf(v))) if (!sentences.has(s)) sentences.set(s, v.id)
  for (const v of held) for (const s of sentencesOf(v, rowsOf(v))) if (sentences.has(s)) errors.push(err('split', `${spec.file}: ${v.id} 和 ${sentences.get(s)} 有一句相同的话，分在两半`))
  // (And none twice within a half either: a repeated sentence is a template.)
  for (const list of [tune, held]) {
    const seen = new Map()
    for (const v of list) for (const s of new Set(sentencesOf(v, rowsOf(v)))) {
      if (seen.has(s) && seen.get(s) !== v.id) errors.push(err('duplicate', `${spec.file}: ${v.id} 和 ${seen.get(s)} 有一句相同的话`))
      seen.set(s, v.id)
    }
  }
  return { errors, missing: false, items }
}
/** A string literal of `value` as TypeScript may hold it (double quotes, with `“”` kept). */
const literal = (value) => JSON.stringify(value)
function wordingCheck(p) {
  const errors = []
  const need = { continue: ['CONTINUE', 'CONTINUE_NOBODY', 'CONTINUE_OPTION', 'TRANSCRIPT_HEADING'], start: ['START', 'START_NOBODY', 'START_OPTION', 'CARDS_HEADING'] }
  for (const bench of BENCHES) {
    const src = readText(join(p.service, SOURCES[bench]))
    if (src === null) {
      errors.push(err('wording', `${SOURCES[bench]} 不在`))
      continue
    }
    for (const name of need[bench]) {
      const text = W[name]
      // An option's piece is the tail of a template literal (`${name}：…`); every other wording one string literal.
      const found = name.endsWith('_OPTION') ? src.includes(`}${text}\``) : src.includes(literal(text))
      if (!found) errors.push(err('wording', `${SOURCES[bench]} 里没有 ${name} 这句（和脚本里的不一样）`))
    }
  }
  const file = readText(join(p.cal, 'friend-wordings.json'))
  if (file === null) errors.push(err('wording', 'calibration/friend-wordings.json 不在（--wordings --write 写出它）'))
  else if (file.trim() !== JSON.stringify(wordings(), null, 2)) errors.push(err('wording', 'calibration/friend-wordings.json 和脚本里的问法不一样（--wordings --write 重写）'))
  const config = readText(join(p.service, CONFIG_FILE)) ?? ''
  const m = /transcriptMessages: positive\((\d+),[^)]*\),\s*transcriptChars: positive\((\d+),/.exec(config)
  if (!m || Number(m[1]) !== TRANSCRIPT.messages || Number(m[2]) !== TRANSCRIPT.chars) errors.push(err('wording', `config.ts 的 PROACTIVE.transcriptMessages / transcriptChars 默认值不是 ${TRANSCRIPT.messages} / ${TRANSCRIPT.chars}`))
  return errors
}
/** config.ts's FRIENDS thresholds as its schema defaults them: `threshold()` is null (closed), `threshold(0.8)` 0.8. */
function configThresholds(p) {
  const config = readText(join(p.service, CONFIG_FILE)) ?? ''
  const at = config.indexOf('const friendsSchema')
  const block = at < 0 ? '' : config.slice(at, config.indexOf('});', at))
  const out = {}
  for (const key of Object.values(THRESHOLD)) {
    const m = new RegExp(`${key}: threshold\\(([^)]*)\\)`).exec(block)
    out[key] = !m ? undefined : m[1].trim() === '' ? null : Number(m[1])
  }
  return out
}
const recordedOf = (doc) => Object.fromEntries([...(doc ?? '').matchAll(/^\| `?(\w+)`? \| ([0-9.]+) \| `?([0-9a-f]{16})`? \|$/gm)].map((m) => [m[1], { value: Number(m[2]), hash: m[3] }]))
function thresholdCheck(p) {
  const errors = []
  const set = configThresholds(p)
  const recorded = recordedOf(readText(p.doc))
  for (const bench of BENCHES) {
    const key = THRESHOLD[bench]
    if (set[key] === undefined) errors.push(err('threshold', `config.ts 的 FRIENDS 里没有 ${key}`))
    else if (set[key] !== null) {
      const r = recorded[key]
      if (!r) errors.push(err('threshold', `${key} 设成了 ${set[key]}，但 calibration.md 没有记录它的测量`))
      else if (r.hash !== wordingHash(bench)) errors.push(err('threshold', `${key}：记录的问法 hash ${r.hash} 不是现在的 ${wordingHash(bench)}（问法改了，要重新测）`))
      else if (r.value !== set[key]) errors.push(err('threshold', `${key}：config.ts 是 ${set[key]}，calibration.md 记录的是 ${r.value}`))
    }
  }
  return errors
}
function loadClasses(p) {
  const text = readText(join(p.cal, 'friend-classes.json'))
  if (text === null) throw new Error('calibration/friend-classes.json 不在')
  return JSON.parse(text)
}
function runCheck(args) {
  const p = paths(args.root)
  const spec = loadClasses(p)
  const errors = []
  const lines = []
  for (const bench of BENCHES) {
    const r = checkBench(bench, spec.benches[bench], p)
    if (r.missing) {
      lines.push(`${spec.benches[bench].file}: missing (pending)`)
      if (args.requireAll) errors.push(err('missing', `${spec.benches[bench].file} 还没有写`))
    } else lines.push(`${spec.benches[bench].file}: ${r.items.length} 条，留出 ${r.items.filter((v) => v.heldout).length}`)
    errors.push(...r.errors)
  }
  errors.push(...wordingCheck(p), ...thresholdCheck(p))
  const set = configThresholds(p)
  for (const bench of BENCHES) lines.push(`${THRESHOLD[bench]}: ${set[THRESHOLD[bench]] === null ? 'null（关着，没有测量）' : set[THRESHOLD[bench]]}  问法 hash ${wordingHash(bench)}`)
  for (const l of lines) console.log(l)
  if (errors.length > 0) {
    for (const e of errors) console.error(e)
    console.error(`--check 没过：${errors.length} 处`)
    return 1
  }
  console.log('--check 通过')
  return 0
}

// ---------- wordings

function wordings() {
  return {
    _doc: 'Agent friends 的两道判断题，脚本和服务各持一份；改了任何一处都要重新测量（scripts/calibrate-friends.mjs --check 会比对）。',
    transcript: { heading: W.TRANSCRIPT_HEADING, agentLine: '{名字}（Agent）：{话}', ownerLine: '{名字}（主人）：{话}', ...TRANSCRIPT },
    CONTINUE: { key: KEYS.continue, type: 'choice', instructions: W.CONTINUE, option: `{名字}${W.CONTINUE_OPTION}`, nobody: W.CONTINUE_NOBODY, state: '{transcript}', hash: wordingHash('continue'), threshold: THRESHOLD.continue, rule: RULE.continue },
    START: {
      key: KEYS.start,
      type: 'choice',
      instructions: W.START,
      option: `{名字}${W.START_OPTION}`,
      nobody: W.START_NOBODY,
      state: `${W.CARDS_HEADING}\\n{名字}：{简介}｜擅长：{擅长}\\n…\\n{transcript}\\n（最后一条消息之后已经安静了约 N 小时 / 约 N 天）`,
      hash: wordingHash('start'),
      threshold: THRESHOLD.start,
      rule: RULE.start,
    },
    reading: '只读完整的回答：每个选项都有概率，加起来约等于 1；否则算没人。得分最高的助手要高过 nobody，并且达到门槛。',
  }
}

// ---------- measure

function secretFree(e, key) {
  const m = String(e?.message ?? e)
  return key ? m.replaceAll(key, '***') : m
}
/** What a failed call is, by its class only: a parse error's message quotes the answer it could not read (a judge's words). */
const errorClass = (e) => (e instanceof Error && isStr(e.name) ? e.name : typeof e)
async function judgeCall(env, body) {
  let last = ''
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(env.url, { method: 'POST', headers: { authorization: `Bearer ${env.key}`, 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) })
      if (res.status !== 200) {
        last = `HTTP ${res.status}`
        continue
      }
      const json = await res.json()
      if (!json?.answers || typeof json.answers !== 'object') return { ok: false, error: '返回里没有 answers' }
      return { ok: true, answers: json.answers }
    } catch (e) {
      last = errorClass(e)
    }
  }
  return { ok: false, error: last }
}
async function pool(items, n, fn) {
  const out = new Array(items.length)
  let next = 0
  const worker = async () => {
    for (;;) {
      const i = next++
      if (i >= items.length) return
      out[i] = await fn(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker))
  return out
}
/** One call a turn (continue) or a tail (start): what is asked, what is right, and what kind of place it is. */
function tasksOf(bench, items, model) {
  if (bench === 'start') return items.map((v) => ({ id: v.id, item: v.id, ...startRequest(model, v), label: v.label, tag: v.ended }))
  return items.flatMap((v) => v.turns.map((row, i) => ({ id: `${v.id}#${i + 1}`, item: v.id, ...continueRequest(model, v, i), label: row[2], tag: row[3] })))
}
const STEPS = Array.from({ length: 19 }, (_, i) => Math.round((i + 1) * 5) / 100)
/** What a threshold does on the answered tasks: the counts the rules and the bounds read. */
function countsAt(records, at) {
  const c = { afterStop: 0, elsewhere: 0, stopOnQuestion: 0, stopElsewhere: 0, wrongAgent: 0, tailMax: 0, tail95: 0 }
  const perItem = new Map()
  for (const r of records) {
    const got = pick(r.scores, r.who, at)
    const wantsNobody = r.label === NOBODY
    if (wantsNobody && got !== NOBODY) {
      if (r.tag === 'bye' || r.tag === 'hush') c.afterStop++
      else c.elsewhere++
      perItem.set(r.item, (perItem.get(r.item) ?? 0) + 1)
    } else if (!wantsNobody && got === NOBODY) {
      if (r.tag === 'q') c.stopOnQuestion++
      else c.stopElsewhere++
    } else if (!wantsNobody && r.label !== 'either' && got !== r.label) c.wrongAgent++
  }
  const tails = [...new Set(records.map((r) => r.item))].map((id) => perItem.get(id) ?? 0).sort((x, y) => x - y)
  c.tailMax = tails.at(-1) ?? 0
  c.tail95 = tails.length === 0 ? 0 : tails[Math.min(tails.length - 1, Math.ceil(tails.length * 0.95) - 1)]
  return c
}
/** The rule: the lowest step with no false continue (restart) after a goodbye or a hush, and those elsewhere within the share. */
function choose(records) {
  const nobodies = records.filter((r) => r.label === NOBODY).length
  for (const at of STEPS) {
    const c = countsAt(records, at)
    if (c.afterStop === 0 && c.elsewhere <= ELSEWHERE_SHARE * nobodies) return at
  }
  return null
}
const marker = (bench, part) => [`<!-- friends:${bench}:${part} -->`, `<!-- /friends:${bench}:${part} -->`]
function skeleton() {
  return [
    '# Agent 好友：判断模型的校准记录',
    '',
    '脚本是 `app/service/scripts/calibrate-friends.mjs`，样本在 `app/service/calibration/friend-*.jsonl`（全部是合成的、带标注的，不是任何真实对话）。`--measure <bench>` 只改写下面它自己的那一节。两个门槛（`FRIENDS.continueAt`、`FRIENDS.startAt`）在测量并写进 `config.ts` 之前都是 null：关着，不问判断模型，答案是“没人接话”“不主动开口”。',
    '',
    '## 记录的门槛',
    '',
    '测量完、决定采用之后，把一行写在这里（`--check` 会拿它和 `config.ts` 比对）：`| continueAt | 0.80 | <问法 hash> |`。',
    '',
    '| 门槛 | 值 | 问法 hash |',
    '|---|---|---|',
    '',
    '## 上限',
    '',
    '先读调门槛部分的结果，再在这里写上限（留出部分上允许的最多条数，一个非负整数），然后才能跑留出部分（`--measure <bench> --heldout`）。',
    '',
    '| 上限 | 管什么 | 值 |',
    '|---|---|---|',
    ...BENCHES.flatMap((b) => BOUNDS[b].map((x) => `| ${x.key} | ${x.what} | — |`)),
    '',
    `门槛的选法：\`continueAt\` ${RULE.continue}；\`startAt\` ${RULE.start}。选不出就没有门槛（保持关着）。`,
    '',
  ].join('\n')
}
function sectionOf(doc, bench, part) {
  const [a, b] = marker(bench, part)
  const i = doc.indexOf(a)
  const j = doc.indexOf(b)
  return i < 0 || j < 0 ? null : doc.slice(i, j + b.length)
}
function writeSection(docPath, bench, part, body) {
  let doc = readText(docPath) ?? skeleton()
  const [a, b] = marker(bench, part)
  const block = `${a}\n${body}\n${b}`
  const old = sectionOf(doc, bench, part)
  doc = old !== null ? doc.replace(old, () => block) : `${doc.replace(/\n*$/, '\n')}\n${block}\n`
  mkdirSync(dirname(docPath), { recursive: true })
  writeFileSync(docPath, doc)
}
const dataOf = (section) => {
  const m = section && /<!-- data (\{.*\}) -->/.exec(section)
  return m ? JSON.parse(m[1]) : null
}
function boundsOf(doc, bench) {
  const out = { values: {}, empty: [] }
  for (const b of BOUNDS[bench]) {
    const m = new RegExp(`^\\| ${b.key} \\|[^|]*\\| ([^|]*) \\|$`, 'm').exec(doc ?? '')
    const cell = m ? m[1].trim() : ''
    if (/^\d+$/.test(cell)) out.values[b.key] = Number(cell)
    else out.empty.push(b.key)
  }
  return out
}
const BOUND_COUNT = { continue_after_stop: 'afterStop', continue_elsewhere: 'elsewhere', stop_on_question: 'stopOnQuestion', tail_max: 'tailMax', restart_after_stop: 'afterStop', restart_elsewhere: 'elsewhere' }
function report(bench, part, records, outages, model, at, verdicts) {
  const lines = [`## ${bench === 'continue' ? 'CONTINUE（该谁接着说）' : 'START（安静之后谁主动开口）'}：${part === 'tuning' ? '调门槛部分' : '留出部分'}`, '']
  lines.push(`模型 \`${model}\`，问法 hash \`${wordingHash(bench)}\`；${records.length} 次判断有完整回答，${outages} 次没有回答（没有回答按“没人”算，不进下表）。`, '')
  if (part === 'tuning') {
    lines.push('| 门槛 | 道别/叫停后误接 | 其他误接 | 提问后没人接 | 其他没人接 | 接错人 | 单个对话误接最多 | 第 95 百分位 |', '|---|---|---|---|---|---|---|---|')
    for (const t of STEPS) {
      const c = countsAt(records, t)
      lines.push(`| ${t.toFixed(2)} | ${c.afterStop} | ${c.elsewhere} | ${c.stopOnQuestion} | ${c.stopElsewhere} | ${c.wrongAgent} | ${c.tailMax} | ${c.tail95} |`)
    }
    lines.push('', at === null ? `按规则（${RULE[bench]}）选不出门槛：\`${THRESHOLD[bench]}\` 保持 null。` : `按规则（${RULE[bench]}）选出 \`${THRESHOLD[bench]}\` = ${at.toFixed(2)}。它还没有生效：要由人写进 config.ts 和上面“记录的门槛”。`)
  } else {
    const c = countsAt(records, at)
    lines.push(`门槛 ${at.toFixed(2)}（调门槛部分选出的）：道别/叫停后误接 ${c.afterStop}，其他误接 ${c.elsewhere}，提问后没人接 ${c.stopOnQuestion}，其他没人接 ${c.stopElsewhere}，接错人 ${c.wrongAgent}，单个对话误接最多 ${c.tailMax}。`, '')
    for (const v of verdicts) lines.push(`- ${v.key}：${v.ok ? 'PASS' : 'FAIL'}（${v.count} ≤ ${v.bound}）`)
  }
  lines.push('', `<!-- data ${JSON.stringify({ bench, part, hash: wordingHash(bench), model, chosen: at, answered: records.length, outages, ...(verdicts ? { verdicts } : {}) })} -->`)
  return lines.join('\n')
}
async function runMeasure(args) {
  const p = paths(args.root)
  const bench = args.measure
  const spec = loadClasses(p).benches[bench]
  const checked = checkBench(bench, spec, p)
  if (checked.missing) throw new Error(`${spec.file} 还没有写`)
  if (checked.errors.length > 0) throw new Error(`${spec.file} 没过 --check（先修好样本）：\n${checked.errors.slice(0, 5).join('\n')}`)
  const wordingErrors = wordingCheck(p)
  if (wordingErrors.length > 0) throw new Error(`问法和服务里的不一样，先修好：\n${wordingErrors.join('\n')}`)
  const model = process.env.JUDGE_MODEL || 'jev-latest'
  const part = args.heldout ? 'heldout' : 'tuning'
  const tasks = tasksOf(bench, checked.items.filter((v) => v.heldout === args.heldout), model)
  if (args.dryRun) {
    console.log(JSON.stringify(tasks[0]?.body ?? null, null, 2))
    console.log(`--dry-run：${tasks.length} 次判断（${part}），什么都没有发出`)
    return 0
  }
  let chosen = null
  let bounds = null
  if (args.heldout) {
    const tuning = dataOf(sectionOf(readText(p.doc) ?? '', bench, 'tuning'))
    if (!tuning || tuning.hash !== wordingHash(bench)) throw new Error('留出部分要等调门槛部分用现在的问法测完之后才能跑')
    if (tuning.chosen === null || tuning.chosen === undefined) throw new Error('调门槛部分没有选出门槛：留出部分不跑')
    chosen = tuning.chosen
    bounds = boundsOf(readText(p.doc), bench)
    if (bounds.empty.length > 0) throw new Error(`先在 calibration.md 的“上限”里写好：${bounds.empty.join('、')}`)
  }
  const env = { url: process.env.JUDGE_URL, key: process.env.JUDGE_KEY }
  if (!env.url || !env.key) throw new Error('要有 JUDGE_URL 和 JUDGE_KEY（只从环境变量读）')
  const results = await pool(tasks, args.concurrency, (t) => judgeCall(env, t.body))
  const records = []
  let outages = 0
  tasks.forEach((t, i) => {
    const scores = scoresOf(results[i], KEYS[bench], t.who)
    if (scores === null) outages++
    else records.push({ id: t.id, item: t.item, who: t.who, label: t.label, tag: t.tag, scores })
  })
  if (records.length === 0) throw new Error(`没有一次判断有完整回答（${outages} 次都没有）：${secretFree(results.find((r) => !r.ok)?.error ?? '', env.key)}`)
  let verdicts = null
  let failed = false
  if (args.heldout) {
    const c = countsAt(records, chosen)
    verdicts = BOUNDS[bench].map((b) => ({ key: b.key, count: c[BOUND_COUNT[b.key]], bound: bounds.values[b.key], ok: c[BOUND_COUNT[b.key]] <= bounds.values[b.key] }))
    failed = verdicts.some((v) => !v.ok)
  } else chosen = choose(records)
  writeSection(p.doc, bench, part, report(bench, part, records, outages, model, chosen, verdicts))
  if (args.json) writeFileSync(args.json, JSON.stringify({ bench, part, model, hash: wordingHash(bench), chosen, outages, records: records.map((r) => ({ id: r.id, label: r.label, tag: r.tag, scores: r.scores })) }, null, 2))
  console.log(`${bench} ${part}：${records.length} 次有回答，${outages} 次没有；${args.heldout ? (failed ? 'FAIL' : 'PASS') : chosen === null ? '没有选出门槛' : `选出 ${chosen.toFixed(2)}`}；写进了 ${p.doc}`)
  return failed ? 1 : 0
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.wordings) {
    const text = JSON.stringify(wordings(), null, 2)
    if (args.write) {
      const p = paths(args.root)
      writeFileSync(join(p.cal, 'friend-wordings.json'), `${text}\n`)
      // The record's skeleton, when there is none yet (a record with measurements in it is never rewritten here).
      if (!existsSync(p.doc)) {
        mkdirSync(dirname(p.doc), { recursive: true })
        writeFileSync(p.doc, skeleton())
      }
    }
    console.log(text)
    return 0
  }
  if (args.measure !== null) return runMeasure(args)
  if (args.check) return runCheck(args)
  console.error('用法：--check [--require-all] | --measure <continue|start> [--heldout] [--dry-run] | --wordings [--write]')
  return 2
}
main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(secretFree(e, process.env.JUDGE_KEY))
    process.exit(2)
  },
)

#!/usr/bin/env node
// Calibration of Agent friends' two judgements: CONTINUE (after every message in a friend chat: who speaks next — plain yes/no questions
// about the latest message read by a table in code, docs/design/2026-12-10-friends-who-speaks-next.md) and START (in a quiet friend chat:
// whether one of the two Agents opens a new exchange; docs/design/2026-12-07-agent-friends-and-agent-groups.md, step A task 8). After the
// pattern of scripts/calibrate-errands.mjs.
//
//   node scripts/calibrate-friends.mjs --check [--require-all]
//        no network. calibration/friend-classes.json names the two bench files; each parses, line by line; sizes, the held-out half
//        and the languages meet the table; every class is present with its size; ids are unique; every item has its shape and its
//        labels are of its kind; NO NAME and NO SENTENCE is on both halves (a name: an Agent's or an owner's, folded; a sentence: a
//        message with every name of its item taken out, folded); a conversation's turns follow the production rule of who may be
//        asked (after an Agent's message the label is the other Agent or nobody; after an owner's, either Agent or nobody); the
//        wordings below (and CONTINUE's keys, its 0.5 and its cut of the latest message) equal src/agents/friends/continue.ts and
//        start.ts (read as text, never imported) and calibration/friend-wordings.json; the transcript limits equal config.ts's
//        PROACTIVE defaults; START's threshold, when config.ts's FRIENDS sets one (`startAt`; open as shipped since 2026-12-12, null
//        closes it), equals the value calibration.md records for the wording's hash; and CONTINUE, when config.ts's FRIENDS opens it by
//        default (`continues`; true as shipped since 2026-12-12, false closes it), has its held-out half PASSED for the wording's hash in
//        calibration.md. A bench file not written yet is "missing (pending)": a pass, unless --require-all.
//   JUDGE_URL=... JUDGE_KEY=... [JUDGE_MODEL=jev-latest] node scripts/calibrate-friends.mjs --measure <continue|start>
//        [--heldout] [--concurrency <n>] [--json <path>] [--dry-run]
//        asks the judgement model in the production form and writes docs/acceptance/agent-friends/calibration.md.
//        continue: one call per turn of every conversation of the half, with that turn's question set (after an Agent's message
//        ask, bye, fresh about the other Agent; after an owner's hush and to_a, to_b), every yes at 0.5 (no sweep), read by the
//        service's two tables (the design's revision 3, `TABLE`): whether an Agent's message answers an owner is who wrote the turn
//        before it. Nothing is stopped by words, so nothing is replayed. An unanswered call (an outage, any question sent left
//        unanswered) is nobody and IS scored. Four numbers: the turns that agree with the label; the questions left unanswered (the
//        label an Agent, tag `q`, and nobody or the wrong Agent spoke — `either` takes either); spoke after a goodbye or a stop (the
//        label nobody, tag bye or hush, an Agent spoke); the most false continues (the label nobody, an Agent spoke) in one
//        conversation. With --heldout, ONCE per wording: the held-out half against the design's bounds, scaled to that half's own
//        size (`continueBounds`), printed beside the results, PASS / FAIL each (refused until the tuning half of the current wording
//        is recorded, and when the held-out half of this wording ran already; exit code 1 on any FAIL).
//        start: ONE call per tail — the two cards, the tail, how long it has been quiet — both Agents and nobody. Per step of 0.05:
//        false restarts (the label is nobody, an Agent is picked) — after a goodbye, after a hush, elsewhere —, missed starts, the
//        wrong Agent. `startAt`: the LOWEST step with zero false restarts after a goodbye or a hush and false restarts elsewhere at
//        most 2% of the nobody-labelled tails; none: no threshold. With --heldout, ONCE per wording: the held-out half at the threshold
//        the tuning half chose, PASS / FAIL per bound of calibration.md's "上限" table (refused until the tuning section of the current
//        wording is there and every bound of the bench is written, and when the held-out half of this wording ran already; exit code
//        1 on any FAIL).
//        --dry-run prints the first request and sends nothing. --json gets ids and numbers, never the words.
//   node scripts/calibrate-friends.mjs --wordings [--write]
//        every wording as the service must hold it (keys, instructions, criteria, state pieces, hash, the tables, the bounds), as JSON;
//        --write also writes calibration/friend-wordings.json and, when there is none yet, calibration.md's skeleton.
//   [--root <repository root>]                          another checkout (tests); default: this script's own
//
// The URL, key and model come from the environment only. A key is never printed, nor a judge's answer: a failed call is named by its
// HTTP status or its error's class only. Opening is the controller's: this script measures and records, and never changes config.ts's
// FRIENDS.continues or FRIENDS.startAt (both opened by hand on 2026-12-12, the owner's ruling); --check holds each to its record.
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

/** `{name}` in a wording is where the service puts a name (a template literal there, `${name}`). */
const W = {
  // CONTINUE (continue.ts): the state's pieces.
  FACTS: '两个 AI 助手（Agent）{a} 和 {b} 是好友，在聊天；他们各自的主人 {oa}、{ob} 看得见，偶尔插话。',
  EARLIER_HEADING: '之前的聊天：',
  FIRST_MESSAGE: '（这是第一条）',
  LATEST_HEADING: '最新这条：',
  // After an Agent's message (`{other}`: the other Agent's name).
  ASK: '最新这条里，有没有一个需要 {other} 现在就回答的问题或请求？',
  ASK_TRUE: '问了 {other} 一个问题，或者请 {other} 现在做什么、说什么，不回答就悬着',
  ASK_FALSE: '只是陈述、回答、感叹或道别；或者只是客气地说以后再告诉我、回头再聊',
  BYE: '最新这条是不是在结束这次聊天？',
  BYE_TRUE: '在道别、说先聊到这儿、要去忙别的了，或者道谢收尾',
  BYE_FALSE: '聊天还在进行，没有收尾的意思',
  FRESH: '最新这条有没有带来 {other} 还没回应过的新内容？',
  FRESH_TRUE: '说了一件新的事、一个新想法、一个提议或一条新消息',
  FRESH_FALSE: '只是表示知道了、同意、感谢，或者把前面说过的话又说了一遍',
  // After an owner's message (`{x}`: each Agent's name in turn).
  HUSH: '主人在最新这条里，是不是让两个助手停下、别再聊了？',
  HUSH_TRUE: '主人叫停：别聊了、安静、到此为止',
  HUSH_FALSE: '主人没有叫停',
  TO: '主人最新这条，是不是在等 {x} 回答或去做？',
  TO_TRUE: '这句话是对 {x} 说的（或对两个助手一起说的），需要 {x} 回应',
  TO_FALSE: '这句话不需要 {x} 回应：是对另一位说的，或者只是感叹、道谢、叫停',
  // START (start.ts; its transcript's heading is continue.ts's).
  START: '下面是两个互为好友的 AI 助手各自公开的名片，和这两个助手之间好友聊天的最后几条记录（主人也可能插话，标着“主人”）。这段聊天已经安静了一段时间。现在适合由谁主动开口，再聊点新的？',
  START_NOBODY: '现在不用谁主动开口：上次已经道别、或者主人让两个助手停下，之后还没过多久；没有新的话可说；或者能开口的只剩上次最后说话的那位，他再开口只是催（上次有人问了话、对方还没回时，被问的那位可以接，不算催）',
  START_OPTION: '：由这位助手主动开口',
  TRANSCRIPT_HEADING: '好友聊天记录：',
  CARDS_HEADING: '两位 AI 助手的名片：',
}
/** The transcript limits production reads (config.ts PROACTIVE.transcriptMessages / transcriptChars): --check compares. */
const TRANSCRIPT = { messages: 15, chars: 300 }
/** CONTINUE: the latest message whole up to `max` characters; longer, its first `head` … its last `tail` (continue.ts `LATEST`). */
const LATEST = { max: 600, head: 200, tail: 400 }
/** CONTINUE: a yes is the answer at this or more (continue.ts `YES`). */
const YES = 0.5
/** CONTINUE's question keys (continue.ts `ASK`, `BYE`, `FRESH`, `HUSH`, `toKey`). */
const Q = { ask: 'ask', bye: 'bye', fresh: 'fresh', hush: 'hush', to: { a: 'to_a', b: 'to_b' } }
/** The revision of CONTINUE's two tables (`afterAgent`, `afterOwner`): part of the wording's hash, as a measurement holds for one table. */
const TABLE = 'r3b'
const KEYS = { start: 'start' }
const THRESHOLD = { start: 'startAt' }
/** How much of the nobody-labelled tails may be falsely restarted outside a goodbye or a hush, at the chosen step. */
const ELSEWHERE_SHARE = 0.02
const RULE = {
  start: `最低的一档：道别、主人叫停之后的误开口为 0，其他“不该开口”的地方误开口不超过 ${ELSEWHERE_SHARE * 100}%`,
}
/**
 * The bounds of the held-out half. CONTINUE's are the design's (revision 3), scaled to the size of the half they are read on
 * (`continueBounds`): at least `minShare` of the turns (rounded up); at most `maxShare` of the turns they are out of (rounded down, but
 * at least `atLeast`); or at most `max`. START's are written by the controller into calibration.md's "上限" table before --heldout.
 */
const BOUNDS = {
  continue: [
    { key: 'agree', count: 'agree', of: 'turns', minShare: 0.88, what: '留出部分：和标注一致的轮数（至少占全部轮数的 88%，向上取整）' },
    { key: 'unanswered', count: 'unanswered', of: 'questions', maxShare: 0.012, atLeast: 1, what: '留出部分：提问后没人接、或接错人的轮数（至多占“该接的提问”的 1.2%，向下取整，至少 1）' },
    { key: 'after_stop', count: 'afterStop', of: 'stops', maxShare: 0.065, atLeast: 1, what: '留出部分：道别或主人叫停之后还接话的轮数（至多占道别、叫停轮数的 6.5%，向下取整，至少 1）' },
    { key: 'false_continues_max', count: 'falseMax', max: 4, what: '留出部分：单个对话里误接话最多的轮数（至多 4）' },
  ],
  start: [
    { key: 'restart_after_stop', what: '留出部分：道别或主人叫停之后又主动开口的条数' },
    { key: 'restart_elsewhere', what: '留出部分：其他“不该开口”却开口的条数' },
  ],
}
/** CONTINUE's bounds on a half of these counts: each `{ key, count, min }` or `{ key, count, max }`, a whole number. */
const continueBounds = (c) =>
  BOUNDS.continue.map((b) =>
    b.minShare !== undefined
      ? { key: b.key, count: b.count, min: Math.ceil(b.minShare * c[b.of] - 1e-9) }
      : b.maxShare !== undefined
        ? { key: b.key, count: b.count, max: Math.max(b.atLeast, Math.floor(b.maxShare * c[b.of] + 1e-9)) }
        : { key: b.key, count: b.count, max: b.max },
  )

const hashOf = (text) => createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)
const CONTINUE_PIECES = ['FACTS', 'EARLIER_HEADING', 'FIRST_MESSAGE', 'LATEST_HEADING', 'ASK', 'ASK_TRUE', 'ASK_FALSE', 'BYE', 'BYE_TRUE', 'BYE_FALSE', 'FRESH', 'FRESH_TRUE', 'FRESH_FALSE', 'HUSH', 'HUSH_TRUE', 'HUSH_FALSE', 'TO', 'TO_TRUE', 'TO_FALSE']
const wordingHash = (bench) =>
  bench === 'continue'
    ? hashOf(JSON.stringify(['noul', ...CONTINUE_PIECES.map((k) => W[k]), Q, TRANSCRIPT, LATEST, YES, TABLE]))
    : hashOf(JSON.stringify(['choice', W.START, W.START_OPTION, W.START_NOBODY, W.CARDS_HEADING, W.TRANSCRIPT_HEADING, TRANSCRIPT]))

// ---------- the production forms (continue.ts `continueState` and the questions, start.ts `startRequest`)

// prompt.ts `oneLine`: every run of VERTICAL space one space, trimmed — other spaces (an ideographic one) stay as written.
const oneLine = (text) => String(text).replace(/[\n\v\f\r\x85\p{Zl}\p{Zp}]+/gu, ' ').trim()
const cut = (text) => Array.from(oneLine(text)).slice(0, TRANSCRIPT.chars).join('')
/** Mirrors oneLine and shortenLatest in continue.ts. */
function latestText(text) {
  const chars = Array.from(oneLine(text))
  return chars.length > LATEST.max ? `${chars.slice(0, LATEST.head).join('')}…${chars.slice(-LATEST.tail).join('')}` : chars.join('')
}
/** A wording with its `{name}`s filled. */
const fill = (template, names) => template.replace(/\{(\w+)\}/g, (_, k) => names[k])
const isAgent = (by) => by === 'a' || by === 'b'
/** Who a turn's `by` is: an Agent (`a`, `b`) or an owner (`oa`, `ob`), by the item's names. */
const nameOf = (item, by) => ({ a: item.a, b: item.b, oa: item.oa, ob: item.ob })[by]
const lineOf = (item, by, text) => `${nameOf(item, by)}${isAgent(by) ? '（Agent）' : '（主人）'}：${text}`
const transcriptOf = (item, turns) => `${W.TRANSCRIPT_HEADING}\n${turns.slice(-TRANSCRIPT.messages).map(([by, text]) => lineOf(item, by, cut(text))).join('\n')}`
/** The options production offers after `turn` (the two Agents in the order a1, a2 = a, b): after an Agent's message the other one. */
const speakersAfter = (by) => (by === 'a' ? ['b'] : by === 'b' ? ['a'] : ['a', 'b'])
const optionKey = (who) => (who === 'a' ? 'a1' : 'a2')
const otherOf = (who) => (who === 'a' ? 'b' : 'a')
const choiceWire = (model, state, key, instructions, options) => ({ model, state, questions: { [key]: { type: 'choice', instructions, criteria: options } } })
/** judge/client.ts `bodyOf` for yes/no questions with criteria. */
const noulWire = (model, state, questions) => ({
  model,
  state,
  questions: Object.fromEntries(questions.map((q) => [q.key, { type: 'noul', instructions: q.instructions, criteria: { true: q.true, false: q.false } }])),
})
/** CONTINUE's state after turn `i` of conversation `item`: the facts, the newest 15 earlier messages, the latest one set apart. */
function continueState(item, i) {
  const earlier = item.turns.slice(Math.max(0, i - TRANSCRIPT.messages), i)
  const before = earlier.length === 0 ? W.FIRST_MESSAGE : earlier.map(([by, text]) => lineOf(item, by, cut(text))).join('\n')
  const [by, text] = item.turns[i]
  return `${fill(W.FACTS, { a: item.a, b: item.b, oa: item.oa, ob: item.ob })}\n\n${W.EARLIER_HEADING}\n${before}\n\n${W.LATEST_HEADING}\n${lineOf(item, by, latestText(text))}`
}
/** After an Agent's message: ask, bye, fresh about the other Agent. */
const agentQuestions = (other) => [
  { key: Q.ask, instructions: fill(W.ASK, { other }), true: fill(W.ASK_TRUE, { other }), false: W.ASK_FALSE },
  { key: Q.bye, instructions: W.BYE, true: W.BYE_TRUE, false: W.BYE_FALSE },
  { key: Q.fresh, instructions: fill(W.FRESH, { other }), true: W.FRESH_TRUE, false: W.FRESH_FALSE },
]
/** After an owner's message: hush, and to_<x> of each Agent in `about` (in the pair's order). */
const ownerQuestions = (item, about) => [
  { key: Q.hush, instructions: W.HUSH, true: W.HUSH_TRUE, false: W.HUSH_FALSE },
  ...about.map((w) => {
    const x = nameOf(item, w)
    return { key: Q.to[w], instructions: fill(W.TO, { x }), true: fill(W.TO_TRUE, { x }), false: fill(W.TO_FALSE, { x }) }
  }),
]
/** CONTINUE's call after turn `i` of `item` (on the bench both Agents may always speak: nothing is stopped by words). */
function continueCall(model, item, i) {
  const by = item.turns[i][0]
  return noulWire(model, continueState(item, i), isAgent(by) ? agentQuestions(nameOf(item, otherOf(by))) : ownerQuestions(item, ['a', 'b']))
}
/** A call's yes/no answers by key (a probability in [0, 1]; a key missing or malformed is left out, as the client does). */
function probabilitiesOf(r, body) {
  const out = {}
  if (!r?.ok || typeof r.answers !== 'object' || r.answers === null) return out
  for (const key of Object.keys(body.questions)) {
    const a = Object.hasOwn(r.answers, key) ? r.answers[key] : undefined
    const p = typeof a === 'object' && a !== null ? a.noul : undefined
    if (typeof p === 'number' && Number.isFinite(p) && p >= 0 && p <= 1) out[key] = p
  }
  return out
}
const yesOf = (p, key) => (typeof p[key] === 'number' ? p[key] >= YES : null)
/**
 * continue.ts `afterAgent`: the other Agent speaks (true), nobody (false), or a key the table reaches was not answered (null). `ask` →
 * the other; `bye` → nobody; `fresh` → the other unless `answersOwner` (the turn before is an owner's); otherwise nobody.
 */
function afterAgent(p, answersOwner) {
  for (const [key, then] of [
    [Q.ask, true],
    [Q.bye, false],
    [Q.fresh, !answersOwner],
  ]) {
    const said = yesOf(p, key)
    if (said === null) return null
    if (said) return then
  }
  return false
}
/** continue.ts `afterOwner` over `about`: who speaks (`a`, `b`, nobody), or null when a key it needs was not answered. */
function afterOwner(p, about) {
  const hush = yesOf(p, Q.hush)
  if (hush === null) return null
  if (hush) return NOBODY
  let speaker = NOBODY
  let best = 0
  for (const w of about) {
    const v = p[Q.to[w]]
    if (typeof v !== 'number') return null
    if (v >= YES && (speaker === NOBODY || v > best)) {
      speaker = w
      best = v
    }
  }
  return speaker
}
/** START's request for tail `item`. */
const quietLabel = (hours) => (hours < 48 ? `约 ${Math.max(1, Math.round(hours))} 小时` : `约 ${Math.round(hours / 24)} 天`)
function startRequest(model, item) {
  const card = (c) => `${c.name}：${c.intro}｜擅长：${c.field}`
  const state = `${W.CARDS_HEADING}\n${item.cards.map(card).join('\n')}\n${transcriptOf(item, item.tail)}\n（最后一条消息之后已经安静了${quietLabel(item.quietHours)}）`
  const options = { a1: `${item.a}${W.START_OPTION}`, a2: `${item.b}${W.START_OPTION}`, [NOBODY]: W.START_NOBODY }
  return { body: choiceWire(model, state, KEYS.start, W.START, options), who: ['a', 'b'] }
}
/**
 * continue.ts `pickSpeaker` (START's reading): only an answer that is whole — every option given a probability, summing to about 1 —
 * is read; then the highest Agent (the first on a tie) when it beats nobody and reaches `at`. `scores`: { who: p, nobody: p } or null.
 */
function pick(scores, who, at) {
  if (scores === null) return NOBODY
  let best = who[0]
  for (const w of who) if (scores[w] > scores[best]) best = w
  return scores[best] > scores[NOBODY] && scores[best] >= at ? best : NOBODY
}
/** A START call's answer as scores by who (`a`, `b`, `nobody`), or null when it is not whole. */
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
  // (The halves need not be equal: a spent held-out half joins the tuning half and a new one is written — minHeldOut and each class's presence hold.)
  for (const [lang, min] of Object.entries(spec.minPerLanguage ?? {})) {
    const n = items.filter((v) => v.lang === lang).length
    if (n < min) errors.push(err('language', `${spec.file}: ${lang} ${n} 条，至少要 ${min}`))
  }
  for (const c of spec.classes) {
    const of = items.filter((v) => v.class === c.key)
    if (of.length < c.min) errors.push(err('class', `${spec.file}: 类 ${c.key} ${of.length} 条，至少要 ${c.min}`))
    const h = of.filter((v) => v.heldout).length
    if (of.length > 0 && (h === 0 || h === of.length)) errors.push(err('class', `${spec.file}: 类 ${c.key} 两半都要有（留出 ${h} / ${of.length}）`))
  }
  // No name and no sentence on both halves.
  const side = (pred) => items.filter(pred)
  const rowsOf = (v) => (bench === 'continue' ? v.turns : v.tail)
  const namesIn = (list) => new Set(list.flatMap((v) => namesOf(v)).map(sameKey))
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
/** How the service must hold a wording: a template literal (`{name}` → `${name}`) when it has a name in it, else one string literal. */
const literal = (value) => (/\{\w+\}/.test(value) ? `\`${value.replace(/\{(\w+)\}/g, (_, k) => '${' + k + '}')}\`` : JSON.stringify(value))
/** CONTINUE's numbers and keys, as continue.ts must state them (one line each). */
const CONTINUE_CODE = [
  `export const YES = ${YES};`,
  `export const LATEST = { max: ${LATEST.max}, head: ${LATEST.head}, tail: ${LATEST.tail} } as const;`,
  `export const ASK = "${Q.ask}";`,
  `export const BYE = "${Q.bye}";`,
  `export const FRESH = "${Q.fresh}";`,
  `export const HUSH = "${Q.hush}";`,
  `(side === 0 ? "${Q.to.a}" : "${Q.to.b}")`,
]
function wordingCheck(p) {
  const errors = []
  const need = { continue: [...CONTINUE_PIECES, 'TRANSCRIPT_HEADING'], start: ['START', 'START_NOBODY', 'START_OPTION', 'CARDS_HEADING'] }
  for (const bench of BENCHES) {
    const src = readText(join(p.service, SOURCES[bench]))
    if (src === null) {
      errors.push(err('wording', `${SOURCES[bench]} 不在`))
      continue
    }
    for (const name of need[bench]) {
      const text = W[name]
      // An option's piece is the tail of a template literal (`${name}：…`); every other wording one literal.
      const found = name.endsWith('_OPTION') ? src.includes(`}${text}\``) : src.includes(literal(text))
      if (!found) errors.push(err('wording', `${SOURCES[bench]} 里没有 ${name} 这句（和脚本里的不一样）`))
    }
    if (bench === 'continue') for (const line of CONTINUE_CODE) if (!src.includes(line)) errors.push(err('wording', `${SOURCES[bench]} 里没有 ${line}（和脚本里的不一样）`))
  }
  const file = readText(join(p.cal, 'friend-wordings.json'))
  if (file === null) errors.push(err('wording', 'calibration/friend-wordings.json 不在（--wordings --write 写出它）'))
  else if (file.trim() !== JSON.stringify(wordings(), null, 2)) errors.push(err('wording', 'calibration/friend-wordings.json 和脚本里的问法不一样（--wordings --write 重写）'))
  const config = readText(join(p.service, CONFIG_FILE)) ?? ''
  const m = /transcriptMessages: positive\((\d+),[^)]*\),\s*transcriptChars: positive\((\d+),/.exec(config)
  if (!m || Number(m[1]) !== TRANSCRIPT.messages || Number(m[2]) !== TRANSCRIPT.chars) errors.push(err('wording', `config.ts 的 PROACTIVE.transcriptMessages / transcriptChars 默认值不是 ${TRANSCRIPT.messages} / ${TRANSCRIPT.chars}`))
  return errors
}
/** config.ts's FRIENDS as its schema defaults it: `startAt` (`threshold()` null — closed —, `threshold(0.8)` 0.8) and `continues`. */
function configDefaults(p) {
  const config = readText(join(p.service, CONFIG_FILE)) ?? ''
  const at = config.indexOf('const friendsSchema')
  const block = at < 0 ? '' : config.slice(at, config.indexOf('});', at))
  const start = /startAt: threshold\(([^)]*)\)/.exec(block)
  const continues = /continues: z\.boolean\(\)\.default\((true|false)\)/.exec(block)
  return {
    startAt: !start ? undefined : start[1].trim() === '' ? null : Number(start[1]),
    continues: !continues ? undefined : continues[1] === 'true',
  }
}
const recordedOf = (doc) => Object.fromEntries([...(doc ?? '').matchAll(/^\| `?(\w+)`? \| ([0-9.]+) \| `?([0-9a-f]{16})`? \|$/gm)].map((m) => [m[1], { value: Number(m[2]), hash: m[3] }]))
function thresholdCheck(p) {
  const errors = []
  const set = configDefaults(p)
  const doc = readText(p.doc)
  // START: a threshold set needs the measurement of this very wording recorded, with the same value.
  const key = THRESHOLD.start
  if (set[key] === undefined) errors.push(err('threshold', `config.ts 的 FRIENDS 里没有 ${key}`))
  else if (set[key] !== null) {
    const r = recordedOf(doc)[key]
    if (!r) errors.push(err('threshold', `${key} 设成了 ${set[key]}，但 calibration.md 没有记录它的测量`))
    else if (r.hash !== wordingHash('start')) errors.push(err('threshold', `${key}：记录的问法 hash ${r.hash} 不是现在的 ${wordingHash('start')}（问法改了，要重新测）`))
    else if (r.value !== set[key]) errors.push(err('threshold', `${key}：config.ts 是 ${set[key]}，calibration.md 记录的是 ${r.value}`))
  }
  // CONTINUE: opened by default only once the held-out half of this very wording passed (the design: any bound missed, not opened).
  if (set.continues === undefined) errors.push(err('threshold', 'config.ts 的 FRIENDS 里没有 continues'))
  else if (set.continues) {
    const held = dataOf(sectionOf(doc ?? '', 'continue', 'heldout'))
    if (!held || held.hash !== wordingHash('continue')) errors.push(err('threshold', `continues 默认打开了，但 calibration.md 没有这个问法（hash ${wordingHash('continue')}）的留出部分`))
    else if (!held.passed) errors.push(err('threshold', 'continues 默认打开了，但这个问法的留出部分没有通过（FAIL）'))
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
  const set = configDefaults(p)
  lines.push(`continues: ${set.continues === false ? 'false（关着）' : set.continues}  问法 hash ${wordingHash('continue')}`)
  lines.push(`startAt: ${set.startAt === null ? 'null（关着）' : set.startAt}  问法 hash ${wordingHash('start')}`)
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
  const q = (key, instructions, yes, no) => ({ key, type: 'noul', instructions, criteria: { true: yes, false: no } })
  return {
    _doc: 'Agent friends 的两道判断，脚本和服务各持一份；改了任何一处都要重新测量（scripts/calibrate-friends.mjs --check 会比对）。',
    transcript: { heading: W.TRANSCRIPT_HEADING, agentLine: '{名字}（Agent）：{话}', ownerLine: '{名字}（主人）：{话}', ...TRANSCRIPT },
    CONTINUE: {
      design: 'docs/design/2026-12-10-friends-who-speaks-next.md',
      state: `${W.FACTS}\n\n${W.EARLIER_HEADING}\n{之前的聊天：最新这条之前的 ${TRANSCRIPT.messages} 条，每条 ${TRANSCRIPT.chars} 字；一条都没有时是 ${W.FIRST_MESSAGE}}\n\n${W.LATEST_HEADING}\n{最新这条}`,
      latest: { ...LATEST, how: `超过 ${LATEST.max} 字时只放前 ${LATEST.head} 字、“…”、后 ${LATEST.tail} 字` },
      yes: YES,
      table: TABLE,
      afterAgent: {
        questions: [q(Q.ask, W.ASK, W.ASK_TRUE, W.ASK_FALSE), q(Q.bye, W.BYE, W.BYE_TRUE, W.BYE_FALSE), q(Q.fresh, W.FRESH, W.FRESH_TRUE, W.FRESH_FALSE)],
        table: ['ask → 另一位（要现在就回答的问题；“以后告诉我”这类客气话不算）', 'bye → 没人', 'fresh → 另一位，除非这条是在回主人的话（它前面那条是主人写的）', '否则 → 没人'],
        note: '{other} 是另一位助手的名字；另一位被主人按按钮叫停时不问，没人接。“在回主人的话”是代码知道的事实（前一条是谁写的），不是判断。',
      },
      afterOwner: {
        questions: [q(Q.hush, W.HUSH, W.HUSH_TRUE, W.HUSH_FALSE), q(`${Q.to.a} / ${Q.to.b}`, W.TO, W.TO_TRUE, W.TO_FALSE)],
        table: ['hush → 没人（只管这一刻：不叫停谁，也不记住；下一条主人的话照常读）', '否则：能接话的助手里 to_ 为“是”且更高的那位接；一样高时排在前面的那位', '没有“是” → 没人'],
        note: '{x} 依次是每位助手的名字；只问能接话的助手（没被主人按按钮叫停、能说话、没有正在回的话、主人今天的好友聊天额度没用完）。',
      },
      reading: `每个“是”都是回答不低于 ${YES}；发出去的问题要全部有回答才读表；有一个没回答、调用失败、额度不够 → 没人。`,
      hash: wordingHash('continue'),
      bounds: Object.fromEntries(BOUNDS.continue.map((b) => [b.key, b.minShare !== undefined ? { minShare: b.minShare, round: 'up', of: b.of } : b.maxShare !== undefined ? { maxShare: b.maxShare, round: 'down', atLeast: b.atLeast, of: b.of } : { max: b.max }])),
    },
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
      reading: '只读完整的回答：每个选项都有概率，加起来约等于 1；否则算没人。得分最高的助手要高过 nobody，并且达到门槛。',
    },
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

// CONTINUE: one call a turn, each read on its own.

/** The turns of `items`, each what CONTINUE is asked after it and what is right. */
const continueTasks = (items, model) =>
  items.flatMap((v) =>
    v.turns.map(([by, , label, tag], i) => ({
      id: `${v.id}#${i + 1}`,
      item: v.id,
      by,
      label,
      tag,
      // Whether an Agent's message answers an owner: who wrote the turn before it (a fact, as the service reads it).
      answersOwner: i > 0 && !isAgent(v.turns[i - 1][0]),
      body: continueCall(model, v, i),
    })),
  )
/** What the service does with a call's answer for task `t`: who speaks (`a`, `b`, nobody), and whether the answer could be read. */
function continueDecision(t, r) {
  let p = probabilitiesOf(r, t.body)
  // continue.ts `answeredAll`: a partial answer decides nothing.
  if (Object.keys(t.body.questions).some((k) => typeof p[k] !== 'number')) p = {}
  const decided = isAgent(t.by) ? afterAgent(p, t.answersOwner) : afterOwner(p, ['a', 'b'])
  const got = decided === null || decided === false ? NOBODY : decided === true ? otherOf(t.by) : decided
  return { answered: decided !== null, got, p }
}
/** The four numbers of CONTINUE (and what they are out of). */
function continueCounts(records) {
  const c = { turns: records.length, unansweredCalls: 0, agree: 0, questions: 0, unanswered: 0, stops: 0, afterStop: 0, falseMax: 0 }
  const falseBy = new Map()
  for (const r of records) {
    if (!r.answered) c.unansweredCalls++
    const spoke = r.got !== NOBODY
    if (r.label === r.got || (r.label === 'either' && spoke)) c.agree++
    if (r.label !== NOBODY && r.tag === 'q') {
      c.questions++
      if (!spoke || (r.label !== 'either' && r.got !== r.label)) c.unanswered++
    }
    if (r.tag === 'bye' || r.tag === 'hush') {
      c.stops++
      if (spoke) c.afterStop++
    }
    if (r.label === NOBODY && spoke) falseBy.set(r.item, (falseBy.get(r.item) ?? 0) + 1)
  }
  c.falseMax = Math.max(0, ...falseBy.values())
  return c
}
const pct = (n, of) => (of === 0 ? '—' : `${((n / of) * 100).toFixed(1)}%`)

// START: one call a tail, a threshold swept.

const STEPS = Array.from({ length: 19 }, (_, i) => Math.round((i + 1) * 5) / 100)
/** What a threshold does on START's answered tails: the counts the rule and the bounds read. */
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
/** START's rule: the lowest step with no false restart after a goodbye or a hush, and those elsewhere within the share. */
function choose(records) {
  const nobodies = records.filter((r) => r.label === NOBODY).length
  for (const at of STEPS) {
    const c = countsAt(records, at)
    if (c.afterStop === 0 && c.elsewhere <= ELSEWHERE_SHARE * nobodies) return at
  }
  return null
}

// The record (calibration.md).

const marker = (bench, part) => [`<!-- friends:${bench}:${part} -->`, `<!-- /friends:${bench}:${part} -->`]
/** A CONTINUE bound as the record's table shows it: its rule (scaled to the half it is read on). */
const boundRule = (b) =>
  b.minShare !== undefined ? `≥ ${b.minShare * 100}%（向上取整）` : b.maxShare !== undefined ? `≤ ${b.maxShare * 100}%（向下取整，至少 ${b.atLeast}）` : `≤ ${b.max}`
/** A computed bound, as it is printed beside a result. */
const boundText = (b) => (b.min !== undefined ? `≥ ${b.min}` : `≤ ${b.max}`)
function skeleton() {
  return [
    '# Agent 好友：判断模型的校准记录',
    '',
    '脚本是 `app/service/scripts/calibrate-friends.mjs`，样本在 `app/service/calibration/friend-*.jsonl`（全部是合成的、带标注的，不是任何真实对话）。`--measure <bench>` 只改写下面它自己的那一节。',
    '',
    '- CONTINUE（该谁接着说，docs/design/2026-12-10-friends-who-speaks-next.md，第 3 版的表）：每条消息之后问一次几个“是/否”，每个“是”都按 0.5 读，不调门槛。`FRIENDS.continues` 为 false 时关着：不问判断模型，答案是“没人接话”。留出部分只跑一次；它全部通过之后才能默认打开（`--check` 只认这个问法的留出部分通过）。',
    '- START（安静之后谁主动开口）：`FRIENDS.startAt` 为 null 时关着：答案是“不主动开口”。门槛测出、留出部分通过之后，才写进 `config.ts` 和下面“记录的门槛”。',
    '',
    '## 记录的门槛',
    '',
    '只有 START 有门槛。测量完、决定采用之后，把一行写在这里（`--check` 会拿它和 `config.ts` 比对）：`| startAt | 0.65 | <问法 hash> |`。',
    '',
    '| 门槛 | 值 | 问法 hash |',
    '|---|---|---|',
    '',
    '## 上限',
    '',
    'CONTINUE 的上限是设计里定下的规则，和问法一起冻结在脚本里，按跑的那一半自己的大小算出具体的数，印在结果旁边（这里只是抄一份规则，改这里不算数）。START 的上限：先读调门槛部分的结果，再在这里写（留出部分上允许的最多条数，一个非负整数），然后才能跑留出部分（`--measure start --heldout`）。每个 bench 的留出部分对同一个问法只跑一次。',
    '',
    '| 上限 | 管什么 | 值 |',
    '|---|---|---|',
    ...BOUNDS.continue.map((x) => `| ${x.key} | ${x.what} | ${boundRule(x)} |`),
    ...BOUNDS.start.map((x) => `| ${x.key} | ${x.what} | — |`),
    '',
    `门槛的选法：\`startAt\` ${RULE.start}。选不出就没有门槛（保持关着）。`,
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
/** START's bounds as calibration.md's "上限" table has them. */
function boundsOf(doc) {
  const out = { values: {}, empty: [] }
  for (const b of BOUNDS.start) {
    const m = new RegExp(`^\\| ${b.key} \\|[^|]*\\| ([^|]*) \\|$`, 'm').exec(doc ?? '')
    const cell = m ? m[1].trim() : ''
    if (/^\d+$/.test(cell)) out.values[b.key] = Number(cell)
    else out.empty.push(b.key)
  }
  return out
}
const START_BOUND_COUNT = { restart_after_stop: 'afterStop', restart_elsewhere: 'elsewhere' }
/** CONTINUE's section: the four numbers read at 0.5, the bounds computed for this half beside them (and, held out, a verdict each). */
function continueReport(part, c, model, bounds, verdicts) {
  const of = (key) => boundText(bounds.find((b) => b.key === key))
  const lines = [`## CONTINUE（该谁接着说）：${part === 'tuning' ? '调门槛部分' : '留出部分'}`, '']
  lines.push(
    `模型 \`${model}\`，问法 hash \`${wordingHash('continue')}\`（表 ${TABLE}）；每个“是”都按 ${YES} 读（不扫门槛）。${c.turns} 轮，每轮问一次，${c.unansweredCalls} 次没有可用的回答（按“没人”算，照样计分）。`,
    '',
    '| | 和标注一致 | 提问后没人接（或接错人） | 道别/叫停后还接话 | 单个对话误接最多 |',
    '|---|---|---|---|---|',
    `| 结果 | ${c.agree} / ${c.turns}（${pct(c.agree, c.turns)}） | ${c.unanswered} / ${c.questions} | ${c.afterStop} / ${c.stops} | ${c.falseMax} |`,
    `| 上限（按这一半算） | ${of('agree')} | ${of('unanswered')} | ${of('after_stop')} | ${of('false_continues_max')} |`,
  )
  if (verdicts) {
    lines.push('')
    for (const v of verdicts) lines.push(`- ${v.key}：${v.ok ? 'PASS' : 'FAIL'}（${v.count} ${v.min !== undefined ? '≥' : '≤'} ${v.min ?? v.max}）`)
  }
  const counts = { turns: c.turns, unansweredCalls: c.unansweredCalls, agree: c.agree, questions: c.questions, unanswered: c.unanswered, stops: c.stops, afterStop: c.afterStop, falseMax: c.falseMax }
  const limits = Object.fromEntries(bounds.map((b) => [b.key, b.min !== undefined ? { min: b.min } : { max: b.max }]))
  lines.push('', `<!-- data ${JSON.stringify({ bench: 'continue', part, hash: wordingHash('continue'), table: TABLE, model, yes: YES, counts, bounds: limits, ...(verdicts ? { verdicts, passed: verdicts.every((v) => v.ok) } : {}) })} -->`)
  return lines.join('\n')
}
/** START's section: the sweep (tuning) or the chosen step's verdicts (held out). */
function startReport(part, records, outages, model, at, verdicts) {
  const lines = [`## START（安静之后谁主动开口）：${part === 'tuning' ? '调门槛部分' : '留出部分'}`, '']
  lines.push(`模型 \`${model}\`，问法 hash \`${wordingHash('start')}\`；${records.length} 次判断有完整回答，${outages} 次没有回答（没有回答按“没人”算，不进下表）。`, '')
  if (part === 'tuning') {
    lines.push('| 门槛 | 道别/叫停后误接 | 其他误接 | 提问后没人接 | 其他没人接 | 接错人 | 单个对话误接最多 | 第 95 百分位 |', '|---|---|---|---|---|---|---|---|')
    for (const t of STEPS) {
      const c = countsAt(records, t)
      lines.push(`| ${t.toFixed(2)} | ${c.afterStop} | ${c.elsewhere} | ${c.stopOnQuestion} | ${c.stopElsewhere} | ${c.wrongAgent} | ${c.tailMax} | ${c.tail95} |`)
    }
    lines.push('', at === null ? `按规则（${RULE.start}）选不出门槛：\`${THRESHOLD.start}\` 保持 null。` : `按规则（${RULE.start}）选出 \`${THRESHOLD.start}\` = ${at.toFixed(2)}。它还没有生效：要由人写进 config.ts 和上面“记录的门槛”。`)
  } else {
    const c = countsAt(records, at)
    lines.push(`门槛 ${at.toFixed(2)}（调门槛部分选出的）：道别/叫停后误接 ${c.afterStop}，其他误接 ${c.elsewhere}，提问后没人接 ${c.stopOnQuestion}，其他没人接 ${c.stopElsewhere}，接错人 ${c.wrongAgent}，单个对话误接最多 ${c.tailMax}。`, '')
    for (const v of verdicts) lines.push(`- ${v.key}：${v.ok ? 'PASS' : 'FAIL'}（${v.count} ≤ ${v.bound}）`)
  }
  lines.push('', `<!-- data ${JSON.stringify({ bench: 'start', part, hash: wordingHash('start'), model, chosen: at, answered: records.length, outages, ...(verdicts ? { verdicts, passed: verdicts.every((v) => v.ok) } : {}) })} -->`)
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
  const items = checked.items.filter((v) => v.heldout === args.heldout)
  if (args.dryRun) {
    const first = items[0]
    const body = first === undefined ? null : bench === 'continue' ? continueCall(model, first, 0) : startRequest(model, first).body
    console.log(JSON.stringify(body, null, 2))
    const calls = bench === 'continue' ? `${items.reduce((n, v) => n + v.turns.length, 0)}` : `${items.length}`
    console.log(`--dry-run：${calls} 次判断（${part}），什么都没有发出`)
    return 0
  }
  let chosen = null
  let bounds = null
  if (args.heldout) {
    const doc = readText(p.doc) ?? ''
    const tuning = dataOf(sectionOf(doc, bench, 'tuning'))
    if (!tuning || tuning.hash !== wordingHash(bench)) throw new Error('留出部分要等调门槛部分用现在的问法测完之后才能跑')
    if (bench === 'start') {
      if (tuning.chosen === null || tuning.chosen === undefined) throw new Error('调门槛部分没有选出门槛：留出部分不跑')
      chosen = tuning.chosen
      bounds = boundsOf(doc)
      if (bounds.empty.length > 0) throw new Error(`先在 calibration.md 的“上限”里写好：${bounds.empty.join('、')}`)
    }
    const done = dataOf(sectionOf(doc, bench, 'heldout'))
    if (done && done.hash === wordingHash(bench)) throw new Error(`这个问法的 ${bench} 留出部分已经跑过一次（${done.passed ? '通过' : '没通过'}）：留出部分只跑一次。换问法要换一批新的样本。`)
  }
  const env = { url: process.env.JUDGE_URL, key: process.env.JUDGE_KEY }
  if (!env.url || !env.key) throw new Error('要有 JUDGE_URL 和 JUDGE_KEY（只从环境变量读）')

  if (bench === 'continue') {
    const tasks = continueTasks(items, model)
    const results = await pool(tasks, args.concurrency, (t) => judgeCall(env, t.body))
    const records = tasks.map((t, i) => ({ id: t.id, item: t.item, label: t.label, tag: t.tag, error: results[i].ok ? null : results[i].error, ...continueDecision(t, results[i]) }))
    const c = continueCounts(records)
    if (c.turns > 0 && c.unansweredCalls === c.turns) throw new Error(`没有一次判断有可用的回答（${c.turns} 次都没有）：${secretFree(records.find((r) => r.error)?.error ?? '', env.key)}`)
    const bounds = continueBounds(c)
    const verdicts = args.heldout ? bounds.map((b) => ({ key: b.key, count: c[b.count], ...(b.min !== undefined ? { min: b.min } : { max: b.max }), ok: b.min !== undefined ? c[b.count] >= b.min : c[b.count] <= b.max })) : null
    writeSection(p.doc, bench, part, continueReport(part, c, model, bounds, verdicts))
    if (args.json) writeFileSync(args.json, JSON.stringify({ bench, part, model, hash: wordingHash(bench), table: TABLE, yes: YES, counts: c, bounds, records: records.map((r) => ({ id: r.id, label: r.label, tag: r.tag, answered: r.answered, got: r.got, p: r.p })) }, null, 2))
    const failed = verdicts !== null && verdicts.some((v) => !v.ok)
    const beside = (key, count) => `${count}（上限 ${boundText(bounds.find((b) => b.key === key))}）`
    console.log(
      `continue ${part}：${c.turns} 轮，${c.unansweredCalls} 次没有可用的回答；和标注一致 ${beside('agree', c.agree)}，提问后没人接 ${beside('unanswered', c.unanswered)} / ${c.questions}，道别/叫停后还接话 ${beside('after_stop', c.afterStop)} / ${c.stops}，单个对话误接最多 ${beside('false_continues_max', c.falseMax)}${verdicts ? `；${failed ? 'FAIL' : 'PASS'}（${verdicts.map((v) => `${v.key} ${v.ok ? 'PASS' : 'FAIL'}`).join('，')}）` : ''}；写进了 ${p.doc}`,
    )
    return failed ? 1 : 0
  }

  const tasks = items.map((v) => ({ id: v.id, item: v.id, ...startRequest(model, v), label: v.label, tag: v.ended }))
  const results = await pool(tasks, args.concurrency, (t) => judgeCall(env, t.body))
  const records = []
  let outages = 0
  tasks.forEach((t, i) => {
    const scores = scoresOf(results[i], KEYS.start, t.who)
    if (scores === null) outages++
    else records.push({ id: t.id, item: t.item, who: t.who, label: t.label, tag: t.tag, scores })
  })
  if (records.length === 0) throw new Error(`没有一次判断有完整回答（${outages} 次都没有）：${secretFree(results.find((r) => !r.ok)?.error ?? '', env.key)}`)
  let verdicts = null
  let failed = false
  if (args.heldout) {
    const c = countsAt(records, chosen)
    verdicts = BOUNDS.start.map((b) => ({ key: b.key, count: c[START_BOUND_COUNT[b.key]], bound: bounds.values[b.key], ok: c[START_BOUND_COUNT[b.key]] <= bounds.values[b.key] }))
    failed = verdicts.some((v) => !v.ok)
  } else chosen = choose(records)
  writeSection(p.doc, bench, part, startReport(part, records, outages, model, chosen, verdicts))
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

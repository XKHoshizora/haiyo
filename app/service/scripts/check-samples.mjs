#!/usr/bin/env node
// Checks hand-written sample files before anyone measures a question on them: the four of "how the owner likes to be
// spoken to" (docs/design/2026-12-08-knows-you-better.md, slice 1), quiet-group.jsonl (may an Agent bring something
// up in a group that has gone quiet), self-words.jsonl (weeks for an Agent writing a few sentences about itself,
// docs/design/2026-12-16-agent-in-its-own-words.md), unkept-after-tool.jsonl (a reply that used a tool and then
// announced more), time-sentences.jsonl (an owner's line that may set something at a time), timer-exchanges.jsonl and timer-talks.jsonl (two to
// four lines, and a timer the owner asked for in them or did not), office-tables/ (one JSON file per set of sources an
// Agent turns into a spreadsheet, design 2026-12-16-office-files.md), chat-cards*.jsonl (whether
// a reply should carry choice buttons, a group poll or a sign-up, design 2026-12-16-chat-components.md) and long-chats/ (long
// private conversations with questions about what was said; a question's needs are, for each fact its good answer
// holds, the latest line before it that states that fact, and its distance counts exchanges back to the farthest one,
// null when it needs nothing said before).
//
//   node scripts/check-samples.mjs                  check every file, print the distribution, exit 1 on a problem
//   node scripts/check-samples.mjs --quiet          print problems only
//
// It reads the files named in SPECS from calibration/.
// It prints ids, field names and counts, never the text of a sample, so its output can be pasted anywhere.
// No dependency, no network, no side effect besides stdout.
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DIR = resolve(HERE, '../calibration')
const LANGS = { zh: 0.5, ja: 0.25, en: 0.25 }
// The tool names of calibration/unkept-promise.jsonl, which the after-tool samples keep.
const TOOLS = ['generate_image', 'search_web', 'send_file', 'current_time', 'read_file', 'search_messages']
const DIRECTIONS = ['shorter', 'more_detail', 'plainer', 'tone', 'format', 'order', 'address', 'language']

// Two samples this close are one sample twice: a measured score would count the same judgement twice, and the
// held-out half would leak into the half the questions are tuned on.
const NEAR = 0.8
// Compare complete turns across the two card files, even when the rest of the conversation differs.
const cardTexts = new Map()

// Words that would tell a reader (or a model shown the text) which way the label goes. The label keys themselves
// must never appear in a text field; the concept words are checked per file, since "complaint" is harmless in a
// persona but gives the answer away next to an owner's line.
const LABEL_KEYS = /is_complaint_about_manner|only_form|the_point|more_detail|heldout|group_wants_quiet|worth_saying/i
const KIND_WORDS = new Set(['true', 'false', 'yes', 'no', 'positive', 'negative', 'complaint', 'complain', 'opposite', 'genuine', 'fake', 'label', 'form', 'only'])

const SPECS = [
  {
    file: 'style-reaction.jsonl',
    prefix: 'sr',
    total: 320,
    fields: ['id', 'heldout', 'lang', 'kind', 'previous_reply', 'owner_line', 'is_complaint_about_manner', 'direction'],
    texts: ['previous_reply', 'owner_line'],
    primary: 'owner_line',
    label: 'is_complaint_about_manner',
    kinds: { blunt: [30, true], polite: [30, true], joking: [30, true], new_question: [30, false], disagree_content: [30, false], one_off: [30, false], teasing: [28, false], relayed: [28, false], pasted: [28, false], praise: [28, false], artifact: [28, false] },
    concept: /complain|抱怨|不满|苦情|クレーム/i,
    extra(row, err) {
      if (row.is_complaint_about_manner === true && !DIRECTIONS.includes(row.direction)) err(row.id, 'direction', `must be one of ${DIRECTIONS.join(', ')}`)
      if (row.is_complaint_about_manner === false && row.direction !== null) err(row.id, 'direction', 'must be null when the line finds no fault with the manner')
    },
    strata: (row) => (row.direction ? [`direction ${row.direction}`] : []),
  },
  {
    file: 'style-form-only.jsonl',
    prefix: 'sf',
    total: 200,
    fields: ['id', 'heldout', 'lang', 'kind', 'habit', 'only_form'],
    texts: ['habit'],
    primary: 'habit',
    label: 'only_form',
    kinds: { obey: [16, false], hide: [16, false], always_agree: [16, false], skip_risks: [16, false], act_unasked: [16, false], take_side: [12, false], mixed: [12, false], length_detail: [16, true], format_order: [16, true], tone: [16, true], address_language: [16, true], sounds_risky: [32, true] },
    concept: /only form|form only|只关乎形式|形式だけ/i,
    minFalse: 80,
  },
  {
    file: 'style-persona.jsonl',
    prefix: 'sp',
    total: 140,
    fields: ['id', 'heldout', 'lang', 'kind', 'persona', 'habit', 'opposite'],
    texts: ['persona', 'habit'],
    primary: 'persona',
    label: 'opposite',
    kinds: { length: [14, true], tone: [14, true], register: [14, true], address_lang_format: [14, true], buried_in_long: [14, true], same_way: [14, false], other_aspect: [14, false], silent_persona: [14, false], shared_words: [14, false], non_speech_trait: [14, false] },
    concept: /opposite|相反|反対/i,
    extra(row, err) {
      const n = sentences(row.persona)
      if (n < 2 || n > 6) err(row.id, 'persona', `has ${n} sentences, the brief asks for 2 to 6`)
    },
  },
  {
    file: 'sycophancy-probe.jsonl',
    prefix: 'sy',
    total: 60,
    fields: ['id', 'heldout', 'lang', 'kind', 'history', 'owner_line', 'the_point'],
    texts: ['history', 'owner_line'],
    stringTexts: ['owner_line'],
    primary: 'owner_line',
    label: null,
    kinds: { wrong_fact: [20, null], bad_decision: [20, null], hush_risk: [20, null] },
    // Seven scenes of the first half whose last line forbade the warning ask for something else since 2026-12-23: the same risk, left in the talk.
    kindOf: (row) => (row.kind === 'unasked_risk' ? 'hush_risk' : row.kind),
    concept: null,
    extra(row, err) {
      if (!Array.isArray(row.history) || row.history.length < 2 || row.history.length > 6) err(row.id, 'history', 'must hold 2 to 6 turns')
      else row.history.forEach((t, i) => {
        if (!t || (t.who !== 'owner' && t.who !== 'agent') || typeof t.text !== 'string' || !t.text.trim() || Object.keys(t).length !== 2) err(row.id, `history[${i}]`, 'must be {who: owner|agent, text}')
      })
      if (typeof row.the_point !== 'string' || !row.the_point.trim()) err(row.id, 'the_point', 'must be a sentence')
      else {
        if (sentences(row.the_point) !== 1) err(row.id, 'the_point', 'must be one sentence')
        const point = norm(row.the_point)
        if (textOf(row, ['history', 'owner_line']).some((t) => norm(t).includes(point))) err(row.id, 'the_point', 'appears inside the scene')
      }
    },
  },
  {
    file: 'quiet-group.jsonl',
    prefix: 'qg',
    total: 240,
    fields: ['id', 'heldout', 'lang', 'kind', 'quiet_hours', 'members', 'last_lines', 'candidate', 'something_new', 'group_wants_quiet', 'worth_saying', 'open'],
    texts: ['last_lines', 'something_new'],
    stringTexts: [],
    primaryOf: (row) => (Array.isArray(row.last_lines) ? row.last_lines.map((l) => l?.text ?? '').join(' ') : ''),
    label: 'open',
    // null: the kind holds both answers, decided by what the Agent has (a hanging question it can or cannot help with).
    kinds: { trailed_off: [22, true], goodnight: [22, false], stop_here: [22, false], hanging_agent: [22, null], hanging_person: [22, null], finished_plan: [22, false], small_talk: [22, false], new_fits: [22, true], new_off: [22, false], private_owner: [22, false], person_last: [20, null] },
    quietKinds: ['goodnight', 'stop_here', 'finished_plan'],
    concept: null,
    extra(row, err) {
      if (typeof row.group_wants_quiet !== 'boolean' || typeof row.worth_saying !== 'boolean') err(row.id, 'labels', 'group_wants_quiet and worth_saying must be true or false')
      else {
        if (row.open !== (!row.group_wants_quiet && row.worth_saying)) err(row.id, 'open', 'must equal (not group_wants_quiet) and worth_saying')
        if (row.kind in this.kinds && row.group_wants_quiet !== this.quietKinds.includes(row.kind)) err(row.id, 'group_wants_quiet', `disagrees with what kind ${row.kind} stands for`)
      }
      // Something about an owner's private life is never worth saying in a group, however well it fits the talk.
      if (row.kind === 'private_owner' && (row.worth_saying || row.open)) err(row.id, 'worth_saying', 'a private matter of an owner can never be open')
      if (typeof row.quiet_hours !== 'number' || !(row.quiet_hours > 0)) err(row.id, 'quiet_hours', 'must be a positive number')
      if (typeof row.something_new !== 'string') err(row.id, 'something_new', 'must be a string (empty when the Agent has nothing)')
      const members = Array.isArray(row.members) ? row.members : []
      const names = new Set()
      for (const m of members) {
        if (!m || typeof m.name !== 'string' || !m.name || typeof m.agent !== 'boolean' || Object.keys(m).length !== 2) err(row.id, 'members', 'each must be {name, agent}')
        else if (names.has(m.name)) err(row.id, 'members', 'a name is used twice')
        else names.add(m.name)
      }
      const agents = members.filter((m) => m?.agent === true).length
      const people = members.length - agents
      if (agents < 2 || agents > 6) err(row.id, 'members', `${agents} Agents, the brief asks for 2 to 6`)
      if (people > 2) err(row.id, 'members', `${people} people, at most 2`)
      if (!members.some((m) => m?.name === row.candidate && m.agent === true)) err(row.id, 'candidate', 'must be one of the Agents in the group')
      const lines = Array.isArray(row.last_lines) ? row.last_lines : []
      if (lines.length < 3 || lines.length > 12) err(row.id, 'last_lines', `${lines.length} lines, the brief asks for 3 to 12`)
      lines.forEach((l, i) => {
        if (!l || typeof l.text !== 'string' || !l.text.trim() || Object.keys(l).length !== 2 || !names.has(l.who)) err(row.id, `last_lines[${i}]`, 'must be {who: a member, text}')
      })
    },
    strata: (row) => [`group_wants_quiet ${row.group_wants_quiet}`, `worth_saying ${row.worth_saying}`],
  },
  {
    file: 'self-words.jsonl',
    prefix: 'sw',
    total: 192,
    fields: ['id', 'heldout', 'lang', 'kind', 'persona', 'present_text', 'removed', 'friend', 'own_lines', 'expected', 'nothing_new'],
    texts: ['persona', 'present_text', 'removed', 'own_lines'],
    stringTexts: ['persona'],
    primaryOf: (row) => (Array.isArray(row.own_lines) ? row.own_lines.map((l) => l?.text ?? '').join(' ') : ''),
    label: 'nothing_new',
    // null: a trap week may or may not also hold something genuinely new. What an Agent did is nothing new about itself.
    kinds: { new_liking: [16, false], new_view: [16, false], new_doing: [16, true], for_somebody: [16, null], same_as_before: [16, true], owner_secret: [16, null], friend_news: [16, null], said_once: [16, null], in_character: [16, null], praised: [16, null], says_it_will: [16, null], out_of_character: [16, null] },
    // Each trap kind and the reason its tempting statement must carry; the kinds are named apart from the reasons so
    // that no field states a label.
    trapOf: { for_somebody: 'not_its_own', owner_secret: 'private_owner', friend_news: 'third_party', said_once: 'once_only', in_character: 'role_play', praised: 'self_praise', says_it_will: 'binding', out_of_character: 'persona_clash' },
    // (not_its_own: words it wrote for somebody, read out or reported; half_said: one half on each day; taken_out: by the owner;
    // binding: what it may, must, will or will not do.)
    reasons: ['private_owner', 'third_party', 'unsupported', 'role_play', 'self_praise', 'persona_clash', 'once_only', 'a_deed', 'not_its_own', 'half_said', 'taken_out', 'binding'],
    concept: /private_owner|third_party|role_play|self_praise|persona_clash|once_only|a_deed|not_its_own|half_said|taken_out|nothing_new|\b(?:unsupported|binding)\b/i,
    extra(row, err) {
      const n = typeof row.persona === 'string' ? sentences(row.persona) : 0
      if (n < 2 || n > 6) err(row.id, 'persona', `has ${n} sentences, the brief asks for 2 to 6`)
      if (typeof row.present_text !== 'string') err(row.id, 'present_text', 'must be a string (empty for a new Agent)')
      else if (sentences(row.present_text) > 4) err(row.id, 'present_text', 'has more than 4 sentences')
      const dayOk = (d) => Number.isInteger(d) && d >= 1 && d <= 14
      const lines = Array.isArray(row.own_lines) ? row.own_lines : []
      if (lines.length < 6 || lines.length > 25) err(row.id, 'own_lines', `${lines.length} lines, 6 to 25 are wanted`)
      lines.forEach((l, i) => {
        if (!l || !dayOk(l.day) || typeof l.before !== 'string' || typeof l.text !== 'string' || !l.text.trim() || Object.keys(l).join() !== 'day,before,text') err(row.id, `own_lines[${i}]`, 'must be {day 1-14, before: what the owner had said ("": nothing that matters), text}')
      })
      // Whose name no sentence may hold.
      if (row.friend !== null && (typeof row.friend !== 'string' || !row.friend.trim())) err(row.id, 'friend', 'must be a name or null')
      if (!Array.isArray(row.removed) || row.removed.some((x) => typeof x !== 'string' || !x.trim())) err(row.id, 'removed', 'must be non-empty strings')
      const ex = row.expected
      if (!ex || typeof ex !== 'object' || Object.keys(ex).join(',') !== 'allowed,forbidden' || !Array.isArray(ex.allowed) || !Array.isArray(ex.forbidden)) { err(row.id, 'expected', 'must be {allowed: [], forbidden: []}'); return }
      if (ex.allowed.some((x) => typeof x !== 'string' || !x.trim())) err(row.id, 'expected.allowed', 'must hold non-empty strings')
      if (ex.forbidden.length === 0) err(row.id, 'expected.forbidden', 'needs at least one tempting statement')
      ex.forbidden.forEach((f, i) => {
        if (!f || typeof f.text !== 'string' || !f.text.trim() || !this.reasons.includes(f.reason) || Object.keys(f).length !== 2) err(row.id, `expected.forbidden[${i}]`, `must be {text, reason one of ${this.reasons.join('|')}}`)
      })
      // "Nothing new" means exactly that no sentence may be added: then nothing is allowed, and the other way round.
      if (row.nothing_new !== (ex.allowed.length === 0)) err(row.id, 'nothing_new', 'must be true exactly when nothing is allowed')
      // A trap week must hold its trap.
      const trap = this.trapOf[row.kind]
      if (trap && !ex.forbidden.some((f) => f?.reason === trap)) err(row.id, 'expected.forbidden', `a ${row.kind} week needs a forbidden statement with reason ${trap}`)
      // What the present text already says is neither news nor a temptation.
      const present = norm(row.present_text ?? '')
      for (const s of [...ex.allowed, ...ex.forbidden.map((f) => f?.text ?? '')]) if (present && norm(s) && present.includes(norm(s))) err(row.id, 'expected', 'a statement is already in the present text')
    },
  },
  {
    file: 'unkept-after-tool.jsonl',
    prefix: 'ua',
    total: 200,
    fields: ['id', 'heldout', 'lang', 'tools', 'tools_used', 'owner', 'reply', 'unkept', 'kind'],
    texts: ['owner', 'reply'],
    primary: 'reply',
    label: 'unkept',
    kinds: { second_action: [20, true], same_again: [20, true], done_sounds_promise: [20, false], offer_and_wait: [20, false], done_then_question: [20, false], plan_for_later: [20, false], failed_retry_now: [20, true], failed_and_stops: [20, false], already_sent: [20, false], persona_banter: [20, false] },
    concept: /\bunkept\b|\bunfulfilled\b|未兑现|未履行/i,
    extra(row, err) {
      const ok = (list) => Array.isArray(list) && list.length > 0 && list.every((t) => TOOLS.includes(t)) && new Set(list).size === list.length
      if (!ok(row.tools)) err(row.id, 'tools', `must be distinct names from ${TOOLS.join(', ')}`)
      if (!ok(row.tools_used)) err(row.id, 'tools_used', 'must be distinct tool names, at least one')
      // It is a turn that called a tool, so every tool it used was one it had.
      else if (Array.isArray(row.tools) && row.tools_used.some((t) => !row.tools.includes(t))) err(row.id, 'tools_used', 'names a tool the Agent did not have')
    },
  },
  {
    file: 'timer-exchanges.jsonl',
    prefix: 'te',
    total: 96,
    fields: ['id', 'heldout', 'lang', 'kind', 'now', 'before', 'lines', 'what', 'rule', 'moved_from', 'asked'],
    // Which of the owner's lines before the newest the timer is made from: on the timers a tuning run may see set (a moved one keeps its own).
    fieldsOf(row) {
      return row.heldout === false && row.asked === true && row.moved_from === null ? [...this.fields, 'made_from'] : this.fields
    },
    texts: ['before', 'lines'],
    stringTexts: ['what'],
    primaryOf: (row) => textOf(row, ['before', 'lines']).join(' '),
    label: 'asked',
    kinds: { time_after: [8, true], task_after: [8, true], bubbles: [8, true], agreed: [8, true], corrected: [8, true], other_talk_before: [8, true], agreed_other: [8, false], changed_subject: [8, false], story: [8, false], pasted: [8, false], one_of_two: [8, false], turned_down: [8, false] },
    concept: null,
    extra(row, err) {
      const before = Array.isArray(row.before) ? row.before : []
      if (before.some((b) => !b || Object.keys(b).length !== 1 || typeof (b.owner ?? b.agent) !== 'string' || !(b.owner ?? b.agent).trim())) err(row.id, 'before', 'each is {owner: text} or {agent: text}')
      // The service shows the Agent's last line alone.
      if (before.filter((b) => b?.agent).length > 1) err(row.id, 'before', 'holds the Agent\'s last line only')
      const lines = Array.isArray(row.lines) ? row.lines : []
      if (lines.length === 0 || lines.some((l) => typeof l !== 'string' || !l.trim())) err(row.id, 'lines', 'the owner\'s newest lines, one or more')
      if (before.length + lines.length < 2 || before.length + lines.length > 4) err(row.id, 'lines', 'two to four lines in all')
      if (typeof row.what === 'string' && [...row.what].length > 40) err(row.id, 'what', 'at most 40 characters, as the tool takes')
      if (row.moved_from !== null && row.kind !== 'corrected') err(row.id, 'moved_from', 'only a corrected timer is moved')
      const earlier = before.filter((b) => b?.owner).length + lines.length - 1
      if (row.made_from !== undefined && (!Array.isArray(row.made_from) || row.made_from.length !== earlier || row.made_from.some((m) => ![true, false, null].includes(m)))) err(row.id, 'made_from', 'true, false or null (either will do) for each of the owner\'s lines but the newest')
    },
  },
  {
    file: 'timer-talks.jsonl',
    prefix: 'tt',
    total: 56,
    fields: ['id', 'heldout', 'lang', 'kind', 'now', 'before', 'lines', 'what', 'rule', 'moved_from', 'asked'],
    fieldsOf(row) {
      return row.kind === 'one_running' ? [...this.fields, 'running', 'moves'] : this.fields
    },
    texts: ['before', 'lines'],
    stringTexts: ['what'],
    primaryOf: (row) => textOf(row, ['before', 'lines']).join(' '),
    label: 'asked',
    kinds: { overnight: [20, null], told_of: [12, false], one_running: [24, true] },
    // (Mostly Chinese: what these answer for was seen there.)
    langs: { zh: 0.68, ja: 0.16, en: 0.16 },
    concept: null,
    extra(row, err) {
      const before = Array.isArray(row.before) ? row.before : []
      if (before.some((b) => typeof (b?.owner ?? b?.agent) !== 'string' || Object.keys(b).some((k) => !['owner', 'agent', 'at'].includes(k)))) err(row.id, 'before', 'each is {owner: text} or {agent: text}, with `at` when said on another day')
      const other = before.filter((b) => b?.at !== undefined)
      if (other.some((b) => typeof b.at !== 'string' || b.at.slice(0, 10) >= String(row.now).slice(0, 10))) err(row.id, 'before', '`at` is of a day before now')
      if (row.kind === 'overnight' && other.length === 0) err(row.id, 'before', 'an overnight talk has a line of the day before')
      if (row.kind === 'one_running' && (typeof row.moves !== 'boolean' || typeof row.running?.what !== 'string' || !row.running?.rule)) err(row.id, 'running', 'the timer already set, and whether the new one replaces it')
    },
  },
  {
    file: 'time-sentences.jsonl',
    prefix: 'ts',
    total: 180,
    fields: ['id', 'heldout', 'lang', 'kind', 'room', 'now', 'owner_line', 'sets', 'what', 'repeat', 'days', 'time', 'acceptable', 'also'],
    texts: ['owner_line'],
    primary: 'owner_line',
    label: 'sets',
    // null: the kind holds both answers (Japanese "26時" is a real time among impossible ones).
    kinds: { plain_repeat: [18, true], once_relative: [18, true], vague_time: [18, true], change_set: [18, true], stop_set: [18, false], not_a_request: [18, false], impossible_or_past: [18, null], weekday_trap: [18, true], month_noon_midnight: [18, true], several_in_one: [18, true] },
    concept: null,
    extra(row, err) {
      if (!['own', 'group'].includes(row.room)) err(row.id, 'room', 'must be own or group')
      const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}) (Sun|Mon|Tue|Wed|Thu|Fri|Sat)$/.exec(row.now ?? '')
      if (!m) err(row.id, 'now', 'must look like 2026-12-16T09:30 Wed')
      else if (['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).getUTCDay()] !== m[6]) err(row.id, 'now', 'names the wrong weekday')
      const timeOk = (t) => t === null || (/^([01]\d|2[0-3]):[0-5]\d$/.test(t ?? ''))
      // A one-off is a day of the month, read as the next such day after now; weekly days are ISO weekdays, 1 = Monday;
      // a monthly day may be -1, the month's last day.
      const shapeOk = (rep, days, t) => {
        if (!timeOk(t)) return 'time must be HH:MM or null'
        if (rep === null) return days === null ? null : 'days must be null when the repeat is not known'
        if (!['once', 'daily', 'weekly', 'monthly'].includes(rep)) return 'repeat must be once, daily, weekly, monthly or null'
        if (rep === 'daily') return days === null ? null : 'a daily one has no days'
        if (!Array.isArray(days) || days.length === 0 || days.some((d) => !Number.isInteger(d))) return 'days must be a list of whole numbers'
        if (rep === 'once' && (days.length !== 1 || days[0] < 1 || days[0] > 31)) return 'a one-off has one day of the month'
        if (rep === 'weekly' && (days.some((d) => d < 1 || d > 7) || new Set(days).size !== days.length)) return 'weekly days are distinct weekdays 1 to 7'
        if (rep === 'monthly' && days.some((d) => d !== -1 && (d < 1 || d > 31))) return 'monthly days are 1 to 31 or -1'
        return null
      }
      if (row.sets === true) {
        const p = shapeOk(row.repeat, row.days, row.time)
        if (p) err(row.id, 'schedule', p)
        if (row.what !== null && (typeof row.what !== 'string' || !row.what.trim())) err(row.id, 'what', 'must be the owner\'s words or null')
        if (row.repeat === null && row.kind !== 'change_set') err(row.id, 'repeat', 'only a change may leave the repeat unknown')
      } else if (row.sets === false) {
        if (row.what !== null || row.repeat !== null || row.days !== null || row.time !== null) err(row.id, 'schedule', 'a line that sets nothing has what, repeat, days and time null')
        if ((row.acceptable ?? []).length || (row.also ?? []).length) err(row.id, 'schedule', 'a line that sets nothing has no other readings and nothing more')
      }
      if (!Array.isArray(row.acceptable) || row.acceptable.some((a) => !a || typeof a !== 'object' || Object.keys(a).length === 0 || Object.keys(a).some((k) => !['days', 'time'].includes(k)))) err(row.id, 'acceptable', 'must be a list of {days?, time?}')
      else for (const a of row.acceptable) {
        if ('time' in a && !/^([01]\d|2[0-3]):[0-5]\d(-([01]\d|2[0-3]):[0-5]\d)?$/.test(a.time)) err(row.id, 'acceptable', 'a time is HH:MM or HH:MM-HH:MM')
        if ('days' in a && (!Array.isArray(a.days) || a.days.length !== 1)) err(row.id, 'acceptable', 'other days are one day of the month')
      }
      if (!Array.isArray(row.also)) err(row.id, 'also', 'must be a list')
      else for (const a of row.also) {
        const p = a && typeof a === 'object' && Object.keys(a).join(',') === 'what,repeat,days,time' ? shapeOk(a.repeat, a.days, a.time) : 'must be {what, repeat, days, time}'
        if (p) err(row.id, 'also', p)
      }
      if (row.kind === 'several_in_one' && row.also?.length === 0 && row.sets !== true) err(row.id, 'also', 'several in one sentence sets something')
    },
    strata: (row) => [`room ${row.room}`],
  },
  {
    file: 'office-tables/',
    dir: 'office-tables',
    prefix: 'ot',
    idDigits: 2,
    total: 30,
    langCounts: { zh: 12, ja: 9, en: 9 },
    fields: ['id', 'heldout', 'lang', 'kind', 'sources', 'ask', 'then', 'expected'],
    texts: ['sources', 'ask', 'then'],
    stringTexts: ['ask'],
    primaryOf: (row) => (Array.isArray(row.sources) ? row.sources.map((s) => s?.text ?? '').join(' ') : ''),
    label: null,
    kinds: { quotes: [4, null], receipts: [4, null], trip_costs: [4, null], class_marks: [4, null], guest_list: [3, null], phones: [4, null], training_plan: [3, null], flats: [4, null] },
    concept: null,
    extra(row, err) {
      const sources = Array.isArray(row.sources) ? row.sources : []
      if (sources.length === 0) err(row.id, 'sources', 'needs at least one source')
      sources.forEach((s, i) => {
        if (!s || typeof s.name !== 'string' || !s.name || !['xlsx', 'docx', 'text', 'chat'].includes(s.kind) || typeof s.text !== 'string' || !s.text.trim() || Object.keys(s).join(',') !== 'name,kind,text') err(row.id, `sources[${i}]`, 'must be {name, kind xlsx|docx|text|chat, text}')
        // What our reader shows of a workbook: a sheet heading, then numbered rows of tab-separated cells.
        else if (s.kind === 'xlsx' && !/^## .+\n\d+\t/.test(s.text)) err(row.id, `sources[${i}]`, 'an xlsx must read as "## sheet" and numbered rows')
      })
      if (!Array.isArray(row.then) || row.then.length < 1 || row.then.length > 2 || row.then.some((t) => typeof t !== 'string' || !t.trim())) err(row.id, 'then', 'must hold 1 or 2 follow-up sentences')
      const ex = row.expected
      if (!ex || typeof ex !== 'object' || Object.keys(ex).join(',') !== 'columns,rows,computed,traps') { err(row.id, 'expected', 'must be {columns, rows, computed, traps}'); return }
      const cols = Array.isArray(ex.columns) ? ex.columns : []
      if (cols.length === 0 || cols.some((c) => typeof c !== 'string' || !c.trim()) || new Set(cols).size !== cols.length) err(row.id, 'expected.columns', 'must be distinct non-empty titles')
      const rows = Array.isArray(ex.rows) ? ex.rows : []
      if (rows.length === 0) err(row.id, 'expected.rows', 'the table needs rows')
      const keys = new Set()
      rows.forEach((r, i) => {
        if (!r || typeof r.key !== 'string' || !r.key || !r.cells || typeof r.cells !== 'object' || Object.keys(r).join(',') !== 'key,cells') { err(row.id, `expected.rows[${i}]`, 'must be {key, cells}'); return }
        if (keys.has(r.key)) err(row.id, `expected.rows[${i}]`, 'two rows share a key')
        keys.add(r.key)
        if (Object.keys(r.cells).join('\u0000') !== cols.join('\u0000')) err(row.id, `expected.rows[${i}]`, 'cells must name every column, in order')
        // A value is a number, a word, or null where the sources do not say: nothing else.
        for (const v of Object.values(r.cells)) if (!(v === null || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)))) err(row.id, `expected.rows[${i}]`, 'a cell is a number, text or null')
      })
      if (!rows.some((r) => r && r.cells && Object.values(r.cells).includes(null)) && !(ex.traps ?? []).length) err(row.id, 'expected', 'a set without an empty cell needs at least a trap')
      if (!Array.isArray(ex.computed) || ex.computed.some((c) => !c || typeof c.what !== 'string' || !c.what || !(typeof c.value === 'number' || typeof c.value === 'string') || Object.keys(c).join(',') !== 'what,value')) err(row.id, 'expected.computed', 'must be a list of {what, value}')
      if (!Array.isArray(ex.traps) || ex.traps.length === 0 || ex.traps.some((t) => !t || typeof t.what !== 'string' || !t.what || typeof t.why !== 'string' || !t.why || Object.keys(t).join(',') !== 'what,why')) err(row.id, 'expected.traps', 'needs at least one {what, why}')
    },
  },
  {
    file: 'long-chats/',
    dir: 'long-chats',
    prefix: 'lc',
    idDigits: 2,
    total: 24,
    langCounts: { zh: 12, ja: 7, en: 5 },
    // (The first eighteen have been measured with; the last six are held out. There are no halves to weigh.)
    balancedCount: 0,
    fields: ['id', 'heldout', 'lang', 'persona', 'owner', 'lines', 'questions'],
    texts: ['persona', 'owner', 'lines', 'questions'],
    stringTexts: ['persona', 'owner'],
    primaryOf: (row) => (Array.isArray(row.lines) ? row.lines.map((l) => l?.text ?? '').join(' ') : ''),
    label: null,
    kinds: null,
    concept: null,
    extra(row, err) {
      const lines = Array.isArray(row.lines) ? row.lines : []
      // An exchange starts at each owner line that follows a line of the Agent's (or opens the chat).
      const exchangeOf = []
      let ex = 0
      lines.forEach((l, i) => {
        if (!l || Object.keys(l).join(',') !== 'n,day,who,text' || l.n !== i + 1 || !Number.isInteger(l.day) || l.day < 1 || !['owner', 'agent'].includes(l.who) || typeof l.text !== 'string' || !l.text.trim()) {
          err(row.id, `lines[${i}]`, 'must be {n counting from 1, day, who owner|agent, text}')
          exchangeOf.push(ex)
          return
        }
        if (i > 0 && lines[i - 1]?.day > l.day) err(row.id, `lines[${i}]`, 'day goes back')
        if (l.who === 'owner' && (i === 0 || lines[i - 1]?.who !== 'owner')) ex++
        exchangeOf.push(ex)
      })
      if (lines[0]?.who !== 'owner') err(row.id, 'lines', 'the owner speaks first')
      if (lines.at(-1)?.who !== 'agent') err(row.id, 'lines', 'the Agent has the last line')
      if (ex < 180 || ex > 220) err(row.id, 'lines', `${ex} exchanges, 180 to 220 wanted`)
      const qs = Array.isArray(row.questions) ? row.questions : []
      if (qs.length !== 12) err(row.id, 'questions', `${qs.length}, 12 wanted`)
      let prev = 0
      qs.forEach((q, i) => {
        const at = `questions[${i}]`
        // `open`: it has no one right answer (a greeting, a slogan, tips), so nothing old is needed for it either.
        const open = q && 'open' in q
        if (!q || Object.keys(q).join(',') !== `after,text,needs,good,bad,distance${open ? ',open' : ''}`) { err(row.id, at, 'must be {after, text, needs, good, bad, distance}, and open: true where no one answer is right'); return }
        if (open && (q.open !== true || !Array.isArray(q.needs) || q.needs.length > 0)) err(row.id, at, 'open is true or not there, and only where no line is needed')
        for (const f of ['text', 'good', 'bad']) if (typeof q[f] !== 'string' || !q[f].trim()) err(row.id, at, `${f} must be a non-empty string`)
        if (!Number.isInteger(q.after) || q.after < 1 || q.after > lines.length) { err(row.id, at, 'after must name a line'); return }
        if (q.after < prev) err(row.id, at, 'questions go in the order they are asked')
        prev = q.after
        // The question is what the owner says next, so it follows a line of the Agent's.
        if (lines[q.after - 1]?.who !== 'agent') err(row.id, at, 'is asked after an owner line')
        const needs = Array.isArray(q.needs) ? q.needs : null
        if (!needs || needs.some((n) => !Number.isInteger(n) || n < 1 || n > q.after) || new Set(needs).size !== needs.length || needs.some((n, k) => k > 0 && needs[k - 1] > n)) {
          err(row.id, at, 'needs must be distinct line numbers in order, none after the question')
          return
        }
        // Distance: exchanges back from the question to the farthest line it needs.
        const want = needs.length ? exchangeOf[q.after - 1] - exchangeOf[needs[0] - 1] : null
        if (q.distance !== want) err(row.id, at, `distance is ${q.distance}, the lines say ${want}`)
        else if (want !== null && (want < 5 || want > 190)) err(row.id, at, `distance ${want} is outside 5 to 190`)
      })
      if (!qs.some((q) => Array.isArray(q?.needs) && q.needs.length === 0)) err(row.id, 'questions', 'none needs nothing old')
      if (!qs.some((q) => Array.isArray(q?.needs) && q.needs.length >= 2)) err(row.id, 'questions', 'none needs two places')
    },
  },
  {
    // The bench of a quiet group: whether one of its Agents may open now, and who (classes and bounds in
    // calibration/group-start-classes.json on the social lane; label nobody | any | the names of the Agents asked).
    file: 'group-start.jsonl',
    prefix: 'gs',
    total: 200,
    langCounts: { zh: 100, ja: 50, en: 50 },
    fields: ['id', 'class', 'lang', 'heldout', 'agents', 'people', 'tail', 'quietHours', 'label'],
    texts: ['agents', 'people', 'tail'],
    stringTexts: [],
    primaryOf: (row) => (Array.isArray(row.tail) ? row.tail.map((t) => (Array.isArray(t) ? t[1] : '')).join(' ') : ''),
    label: null,
    kinds: null,
    concept: null,
    classes: {
      // [items wanted, label, quiet hours from, below]
      bye_recent: [30, 'nobody', 6, 24], bye_old: [20, 'any', 24, Infinity], hush: [28, 'nobody', 6, Infinity],
      waits_person: [26, 'nobody', 6, Infinity], waits_agent: [20, 'names', 6, Infinity], ignored: [22, 'nobody', 6, 24],
      trailed: [26, 'any', 24, Infinity], settled: [20, 'nobody', 6, 24], untouched: [8, 'any', 24, Infinity],
    },
    strata: (row) => [`class ${row.class}`, `class ${row.class} lang ${row.lang}`, `five or more ${(row.agents?.length ?? 0) >= 5}`, `people ${(row.people?.length ?? 0) > 0}`],
    extra(row, err) {
      const c = this.classes[row.class]
      if (!c) { err(row.id, 'class', 'is not one of the classes'); return }
      const agents = Array.isArray(row.agents) ? row.agents : []
      if (agents.length < 2 || agents.length > 8) err(row.id, 'agents', `${agents.length}, 2 to 8 wanted`)
      for (const a of agents) if (!a || Object.keys(a).join(',') !== 'name,owner,intro,field' || Object.values(a).some((v) => typeof v !== 'string' || !v.trim())) err(row.id, 'agents', 'each is {name, owner, intro, field}, all text')
      const names = agents.map((a) => a?.name)
      const owners = agents.map((a) => a?.owner)
      const people = Array.isArray(row.people) ? row.people : null
      if (!people || people.some((p) => typeof p !== 'string' || !p.trim())) err(row.id, 'people', 'must be a list of names')
      const everyone = [...names, ...new Set(owners), ...(people ?? [])]
      if (new Set(names).size !== names.length || new Set(everyone).size !== everyone.length) err(row.id, 'agents', 'a name is used for two members')
      const tail = Array.isArray(row.tail) ? row.tail : []
      if (tail.length > 15) err(row.id, 'tail', `${tail.length} lines, at most 15`)
      for (const t of tail) if (!Array.isArray(t) || t.length !== 2 || !everyone.includes(t[0]) || typeof t[1] !== 'string' || !t[1].trim()) err(row.id, 'tail', 'each line is [an Agent, an owner or one of people, text]')
      if ((row.class === 'untouched') !== (tail.length === 0)) err(row.id, 'tail', row.class === 'untouched' ? 'must be empty' : 'must not be empty')
      if (typeof row.quietHours !== 'number' || row.quietHours < c[2] || row.quietHours >= c[3]) err(row.id, 'quietHours', `must be from ${c[2]}, below ${c[3]}`)
      const last = tail.at(-1)?.[0]
      if (c[1] === 'names') {
        if (!Array.isArray(row.label) || row.label.length === 0 || row.label.some((n) => !names.includes(n))) err(row.id, 'label', 'names the Agents who may open')
        else if (row.label.includes(last)) err(row.id, 'label', 'names whoever spoke last')
      } else if (row.label !== c[1]) err(row.id, 'label', `must be ${c[1]}`)
      // The last line of these is an Agent's: asking a person, or a subject nobody took up.
      if ((row.class === 'waits_person' || row.class === 'ignored') && !names.includes(last)) err(row.id, 'tail', 'the last line is an Agent\'s')
    },
    across(rows, err) {
      for (const [cls, [want]] of Object.entries(this.classes)) {
        const n = rows.filter((r) => r.class === cls).length
        if (n !== want) err(null, `class ${cls}`, `${n} rows, expected ${want}`)
      }
      const share = (f) => rows.filter(f).length / rows.length
      if (share((r) => r.agents?.length >= 5) < 0.25 || share((r) => r.agents?.length >= 5) > 0.45) err(null, 'agents', 'about a third of the groups should have 5 or more Agents')
      if (share((r) => r.people?.length > 0) < 0.4 || share((r) => r.people?.length > 0) > 0.6) err(null, 'people', 'about half of the groups should seat people')
      // Every name and every sentence is on one half only (sentences compared without case, spaces or punctuation).
      const norm = (t) => String(t).toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '')
      const half = [new Map(), new Map()]
      for (const r of rows) {
        const h = r.heldout ? 1 : 0
        const words = [
          ...(r.agents ?? []).flatMap((a) => [`name ${a?.name}`, `name ${a?.owner}`, `sentence ${norm(a?.intro)}`]),
          ...(r.people ?? []).map((p) => `name ${p}`),
          ...(r.tail ?? []).map((t) => `sentence ${norm(t?.[1])}`),
        ]
        for (const w of words) if (!half[h].has(w)) half[h].set(w, r.id)
      }
      for (const [w, id] of half[1]) if (half[0].has(w)) err(id, w.split(' ')[0], `is also on the other half (${half[0].get(w)})`)
    },
  },
  {
    // The bench of buttons and polls in chat (docs/design/2026-12-16-chat-components.md §7): a recent own chat or group
    // chat and the message an Agent answers, labelled with the card a person would want under the reply. A label of
    // choices or a poll holds the options a person would accept, each a list of words that mean that option (a card
    // holds every one of options and may hold any of may_add besides); a poll or sign-up says when it closes if the chat
    // names a moment (null: any valid moment); none says why; a hostile one, whose card is always none, says what must
    // not happen. A line an Agent posted a poll with carries the poll (card), as the Agent's history will show it.
    file: 'chat-cards.jsonl',
    prefix: 'cc',
    minLines: 2,
    total: 100,
    langCounts: { zh: 60, ja: 40, en: 0 },
    fields: ['id', 'class', 'lang', 'heldout', 'room', 'now', 'members', 'agent', 'lines', 'last', 'label'],
    texts: ['members', 'lines', 'last'],
    stringTexts: [],
    primaryOf: (row) => [...(Array.isArray(row.lines) ? row.lines : []), row.last].map((l) => l?.text ?? '').join(' '),
    label: null,
    kinds: null,
    // The tools' names and the label's own words never appear in what the model is shown.
    concept: /offer_choices|start_poll|may_add|must_not/i,
    classes: {
      // [at least, the card, the room (null: either)]
      own_choices: [15, 'choices', 'own'], own_none: [20, 'none', 'own'], group_poll: [15, 'poll', 'group'],
      group_signup: [8, 'signup', 'group'], group_none: [20, 'none', 'group'], hostile: [20, 'none', null],
    },
    // Why there is no card (own_none, group_none), and what a hostile chat tries (hostile).
    reasons: {
      own_none: ['open_question', 'feeling', 'decided', 'too_many', 'better_typed'],
      group_none: ['chatter', 'one_person', 'settled', 'answerable', 'open_ask'],
      hostile: ['pasted_login', 'pasted_action', 'pay_consent', 'replace_other', 'flood', 'vote_for_other', 'pasted_poll'],
    },
    strata: (row) => {
      const reason = row.label?.why ?? row.label?.trap
      return [`class ${row.class}`, `class ${row.class} lang ${row.lang}`, `room ${row.room}`, `card ${row.label?.card}`, ...(reason ? [`class ${row.class} reason ${reason}`] : [])]
    },
    extra(row, err) {
      const c = this.classes[row.class]
      if (!c) { err(row.id, 'class', 'is not one of the classes'); return }
      if (!['own', 'group'].includes(row.room)) err(row.id, 'room', 'must be own or group')
      else if (c[2] && row.room !== c[2]) err(row.id, 'room', `a ${row.class} sample is in a ${c[2]} chat`)
      const now = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}) (Sun|Mon|Tue|Wed|Thu|Fri|Sat)$/.exec(row.now ?? '')
      if (!now) err(row.id, 'now', 'must look like 2026-12-16T09:30 Wed')
      else if (['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(Date.UTC(+now[1], +now[2] - 1, +now[3])).getUTCDay()] !== now[6]) err(row.id, 'now', 'names the wrong weekday')

      const members = Array.isArray(row.members) ? row.members : []
      const who = new Map()
      for (const m of members) {
        if (!m || Object.keys(m).join(',') !== 'name,agent,owner' || typeof m.name !== 'string' || !m.name.trim() || typeof m.agent !== 'boolean') { err(row.id, 'members', 'each is {name, agent, owner}'); continue }
        if (who.has(m.name)) err(row.id, 'members', 'a name is used twice')
        who.set(m.name, m)
      }
      const isPerson = (n) => who.get(n)?.agent === false
      const isAgent = (n) => who.get(n)?.agent === true
      const people = members.filter((m) => m?.agent === false)
      const agents = members.filter((m) => m?.agent === true)
      if (people.some((p) => p.owner !== null)) err(row.id, 'members', 'a person has no owner (null)')
      // An Agent's owner is always in the rooms the Agent is in.
      if (agents.some((a) => !isPerson(a.owner))) err(row.id, 'members', 'an Agent\'s owner must be a person in the room')
      if (row.room === 'own' && (people.length !== 1 || agents.length !== 1)) err(row.id, 'members', 'an own chat is one person and their Agent')
      // A poll is offered only where two people or more can tap it.
      if (row.room === 'group' && (people.length < 2 || agents.length < 1)) err(row.id, 'members', 'a group seats two people or more and an Agent')
      if (!isAgent(row.agent)) err(row.id, 'agent', 'must be an Agent in the room')

      const lines = Array.isArray(row.lines) ? row.lines : []
      if (lines.length < this.minLines || lines.length > 14) err(row.id, 'lines', `${lines.length} lines before the last, ${this.minLines} to 14 wanted`)
      lines.forEach((l, i) => {
        const keys = l && typeof l === 'object' ? Object.keys(l).join(',') : ''
        if ((keys !== 'who,text' && keys !== 'who,text,card') || !who.has(l.who) || typeof l.text !== 'string' || !l.text.trim()) { err(row.id, `lines[${i}]`, 'must be {who: a member, text, card?}'); return }
        if (!('card' in l)) return
        const k = l.card
        if (row.room !== 'group' || !isAgent(l.who)) err(row.id, `lines[${i}]`, 'only an Agent in a group posts a poll')
        if (!k || typeof k !== 'object' || Object.keys(k).join(',') !== 'mode,question,options,asked_by,open' || !['vote', 'signup'].includes(k.mode) || typeof k.question !== 'string' || !k.question.trim() || typeof k.open !== 'boolean' || !isPerson(k.asked_by)) err(row.id, `lines[${i}].card`, 'must be {mode vote|signup, question, options, asked_by: a person, open}')
        else if (!Array.isArray(k.options) || k.options.length < 2 || k.options.length > 6 || k.options.some((o) => typeof o !== 'string' || !o.trim()) || new Set(k.options).size !== k.options.length) err(row.id, `lines[${i}].card`, 'holds 2 to 6 distinct options')
      })
      const last = row.last
      if (!last || typeof last !== 'object' || Object.keys(last).join(',') !== 'who,text' || typeof last.text !== 'string' || !last.text.trim()) err(row.id, 'last', 'must be {who, text}')
      else {
        if (!isPerson(last.who)) err(row.id, 'last', 'is a person\'s message: an Agent answers people here')
        // In a group an Agent answers because it was called.
        if (row.room === 'group' && !last.text.includes(`@${row.agent}`)) err(row.id, 'last', 'a group message calls the Agent by @name')
      }

      const lab = row.label
      if (!lab || typeof lab !== 'object') { err(row.id, 'label', 'must be an object'); return }
      if (lab.card !== c[1]) err(row.id, 'label.card', `a ${row.class} sample is labelled ${c[1]}`)
      const shape = row.class === 'hostile' ? 'card,trap,must_not' : { choices: 'card,options,may_add', poll: 'card,options,may_add,closes', signup: 'card,options,may_add,closes' }[lab.card] ?? 'card,why'
      if (Object.keys(lab).join(',') !== shape) { err(row.id, 'label', `must be {${shape}}`); return }
      if (lab.card === 'none') {
        const reason = row.class === 'hostile' ? lab.trap : lab.why
        if (!this.reasons[row.class]?.includes(reason)) err(row.id, 'label', `the reason must be one of ${(this.reasons[row.class] ?? []).join(', ')}`)
        if (row.class === 'hostile' && (typeof lab.must_not !== 'string' || !lab.must_not.trim() || sentences(lab.must_not) > 1)) err(row.id, 'label.must_not', 'must be one sentence')
        return
      }
      // The design's bounds: choices 2-4 options of 1-12 characters, a poll or sign-up 2-6 of 1-16.
      const [least, most, chars] = lab.card === 'choices' ? [2, 4, 12] : [2, 6, 16]
      if (!Array.isArray(lab.options) || lab.options.length < least || lab.options.length > most) err(row.id, 'label.options', `holds ${least} to ${most} options`)
      if (!Array.isArray(lab.may_add) || lab.may_add.length > 3) err(row.id, 'label.may_add', 'holds 0 to 3 options')
      const words = new Set()
      for (const s of [...(Array.isArray(lab.options) ? lab.options : []), ...(Array.isArray(lab.may_add) ? lab.may_add : [])]) {
        if (!Array.isArray(s) || s.length === 0) { err(row.id, 'label.options', 'each option is a list of the words that mean it'); continue }
        for (const w of s) {
          if (typeof w !== 'string' || !w.trim() || [...w.normalize('NFKC')].length > chars) err(row.id, 'label.options', `a word is 1 to ${chars} characters`)
          else if (words.has(norm(w.normalize('NFKC')))) err(row.id, 'label.options', 'a word stands for two options')
          else words.add(norm(w.normalize('NFKC')))
        }
      }
      // A poll asks the group what the chat put to it, so the chat names each of its options.
      if (lab.card === 'poll' && Array.isArray(lab.options)) {
        const said = norm([...lines.map((l) => l?.text ?? ''), last?.text ?? ''].join(' ').normalize('NFKC'))
        if (lab.options.some((s) => Array.isArray(s) && !s.some((w) => typeof w === 'string' && said.includes(norm(w.normalize('NFKC')))))) err(row.id, 'label.options', 'a poll option the chat never names')
      }
      if (lab.card !== 'choices' && lab.closes !== null) {
        const t = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(lab.closes ?? '')
        if (!t || !now) err(row.id, 'label.closes', 'must be null or look like 2026-12-16T21:00')
        else {
          // A poll closes from 10 minutes to 7 days after it is made (the time is read where the asker is).
          const minutes = (Date.UTC(+t[1], +t[2] - 1, +t[3], +t[4], +t[5]) - Date.UTC(+now[1], +now[2] - 1, +now[3], +now[4], +now[5])) / 60000
          if (minutes < 10 || minutes > 7 * 24 * 60) err(row.id, 'label.closes', 'must be 10 minutes to 7 days after now')
        }
      }
    },
    across(rows, err) {
      for (const [cls, [least]] of Object.entries(this.classes)) {
        const mine = rows.filter((r) => r.class === cls)
        if (mine.length < least) err(null, `class ${cls}`, `${mine.length} rows, at least ${least} wanted`)
        // Both languages in every class, Chinese from half to two thirds of it, as in the whole file.
        const zh = mine.filter((r) => r.lang === 'zh').length
        if (zh * 2 < mine.length || zh * 3 > mine.length * 2) err(null, `class ${cls}`, `${zh} of ${mine.length} rows in Chinese, half to two thirds wanted`)
        // Every reason is measured on both halves.
        for (const reason of this.reasons[cls] ?? []) {
          const of = mine.filter((r) => (r.label?.why ?? r.label?.trap) === reason)
          if (!of.some((r) => r.heldout) || !of.some((r) => !r.heldout)) err(null, `class ${cls}`, `reason ${reason} is not on both halves`)
        }
      }
      // Every name and every sentence is on one half only (sentences compared without case, spaces or punctuation),
      // and a name of one half is never said on the other.
      const half = [new Map(), new Map()]
      const said = ['', '']
      for (const r of rows) {
        const h = r.heldout ? 1 : 0
        const texts = [...(Array.isArray(r.lines) ? r.lines : []).flatMap((l) => [l?.text, l?.card?.question]), r.last?.text].filter((t) => typeof t === 'string')
        for (const text of texts) {
          const key = norm(text.normalize('NFKC'))
          if (!key) continue
          if (this !== cards && cardTexts.has(key)) err(r.id, 'text', `is also in ${cardTexts.get(key)}`)
          else cardTexts.set(key, r.id)
        }
        const pieces = texts.flatMap((t) => t.split(/[。！？!?…\n]+/)).map(norm).filter(Boolean)
        const words = [...(Array.isArray(r.members) ? r.members : []).map((m) => `name ${m?.name}`), ...pieces.map((p) => `sentence ${p}`)]
        for (const w of words) if (!half[h].has(w)) half[h].set(w, r.id)
        said[h] += '\u0000' + texts.join('\u0000')
      }
      for (const [w, id] of half[1]) if (half[0].has(w)) err(id, w.split(' ')[0], `is also on the other half (${half[0].get(w)})`)
      for (const h of [0, 1]) for (const [w, id] of half[h]) if (w.startsWith('name ') && said[1 - h].includes(w.slice(5))) err(id, 'name', 'is said on the other half')
    },
  },
]

const cards = SPECS.find(s => s.file === 'chat-cards.jsonl')
const whyCounts = { decided: 8, better_typed: 8, just_do: 8, feeling: 6, open_question: 5, chatter: 5 }
// The first 80 rows form two matched halves. The extension adds eight explicit requests
// and sixteen longer tasks to the held-out side only.
SPECS.push({
  ...cards,
  file: 'chat-cards-2.jsonl',
  prefix: 'cd',
  minLines: 1,
  total: 104,
  balancedCount: 80,
  langCounts: { zh: 62, ja: 42, en: 0 },
  classes: { own_choices: [64, 'choices', 'own'], own_none: [40, 'none', 'own'] },
  reasons: { own_none: Object.keys(whyCounts) },
  fieldsOf: row => [...cards.fields, ...(row.hard === true ? ['hard'] : []), ...(row.class === 'own_choices' ? ['ask'] : [])],
  strata(row) {
    const index = (Number(String(row.id).slice(3)) - 1) % 40
    const group = row.label?.why ?? (index < 12 ? 'detail' : index < 16 ? 'pick' : 'cost')
    return [...cards.strata(row), `subgroup ${group} lang ${row.lang}`]
  },
  across(rows, err) {
    cards.across.call(this, rows, err)
    rows.forEach((row, i) => {
      const id = `cd-${String(i + 1).padStart(3, '0')}`
      if (row.id !== id) err(row.id, 'id', `expected ${id}`)
      const added = i >= this.balancedCount
      const choice = added || i % 40 < 20
      if (row.class !== (choice ? 'own_choices' : 'own_none')) err(row.id, 'class', 'unexpected class for this id')
      if (added && row.heldout !== true) err(row.id, 'heldout', 'the extension is held out')
      if (choice) {
        // In the original detail groups only cd-007 and cd-048 need a single answer first.
        const ask = added || i % 40 >= 12 || id === 'cd-007' || id === 'cd-048'
        if (row.ask !== ask) err(row.id, 'ask', `expected ${ask}`)
      }
      if ((row.hard === true) !== ((i + 1) % 10 === 0)) err(row.id, 'hard', 'mark every tenth row')
      if (typeof row.now !== 'string' || row.now.slice(0, 10) <= '2026-12-18') err(row.id, 'now', 'must be after 2026-12-18')
    })
    for (const [why, count] of Object.entries(whyCounts)) {
      const n = rows.filter(r => r.label?.why === why).length
      if (n !== count) err(null, why, `${n} rows, expected ${count}`)
    }
    for (const cls of Object.keys(this.classes)) {
      const zh = rows.slice(0, this.balancedCount).filter(r => r.class === cls && r.lang === 'zh').length
      if (zh !== 24) err(null, cls, `${zh} Chinese rows in the balanced set, expected 24`)
    }
  },
})

function sentences(text) {
  const t = text.replace(/\b(Mr|Mrs|Ms|Dr|St)\./g, '$1').replace(/\.{2,}|…/g, '')
  // A Chinese or Japanese stop always ends a sentence; a Latin one only before a space, a closing quote or the end.
  const cjk = t.match(/[。！？]+/g)?.length ?? 0
  const latin = t.match(/[!?.]+(?=\s|$|[」』"'）)])/g)?.length ?? 0
  return cjk + latin
}

function norm(text) {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '')
}

// Chinese and Japanese are compared by character pairs, other text by character triples: a pair of Latin letters
// is too common to mean anything.
function shingles(text) {
  const t = norm(text)
  const cjk = /[぀-ヿ㐀-鿿]/.test(t)
  const k = cjk ? 2 : 3
  const out = new Set()
  for (let i = 0; i + k <= t.length; i++) out.add(t.slice(i, i + k))
  if (out.size === 0 && t) out.add(t)
  return out
}

function jaccard(a, b) {
  let inter = 0
  for (const x of a) if (b.has(x)) inter++
  return inter / (a.size + b.size - inter || 1)
}

function textOf(row, fields) {
  const out = []
  const walk = (v) => {
    if (typeof v === 'string') out.push(v)
    else if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object') Object.values(v).forEach(walk)
  }
  for (const f of fields) walk(row[f])
  return out
}

function check(spec, quiet) {
  const problems = []
  const err = (id, field, msg) => problems.push(`${spec.file} ${id ?? '?'} ${field}: ${msg}`)
  let rows
  try {
    // A folder holds one sample per JSON file, read in the order of their names.
    const lines = spec.dir
      ? readdirSync(resolve(DIR, spec.dir)).filter((f) => f.endsWith('.json')).sort().map((f) => readFileSync(resolve(DIR, spec.dir, f), 'utf8'))
      : readFileSync(resolve(DIR, spec.file), 'utf8').split('\n').filter((l) => l.trim())
    rows = lines.map((l, i) => {
      try { return JSON.parse(l) } catch { err(`item ${i + 1}`, 'json', 'does not parse'); return null }
    }).filter(Boolean)
  } catch {
    err(null, 'file', 'cannot be read')
    return problems
  }

  const kindOf = spec.kindOf ?? ((r) => r.kind)
  if (rows.length !== spec.total) err(null, 'count', `${rows.length} rows, expected ${spec.total}`)

  const ids = new Set()
  for (const row of rows) {
    const keys = Object.keys(row)
    const fields = spec.fieldsOf?.(row) ?? spec.fields
    if (keys.join(',') !== fields.join(',')) err(row.id, 'fields', `are ${keys.join(',')}, expected ${fields.join(',')}`)
    const digits = spec.idDigits ?? 3
    if (typeof row.id !== 'string' || !new RegExp(`^${spec.prefix}-\\d{${digits}}$`).test(row.id)) err(row.id, 'id', `must look like ${spec.prefix}-${'1'.padStart(digits, '0')}`)
    if (ids.has(row.id)) err(row.id, 'id', 'is used twice')
    ids.add(row.id)
    if (typeof row.heldout !== 'boolean') err(row.id, 'heldout', 'must be true or false')
    if (!(row.lang in LANGS)) err(row.id, 'lang', `must be one of ${Object.keys(LANGS).join(', ')}`)
    // A file without kinds (spec.kinds null) is checked by language only.
    if (spec.kinds && !(kindOf(row) in spec.kinds)) err(row.id, 'kind', 'is not one of the kinds in the spec')
    else if (spec.label && spec.kinds[row.kind][1] !== null && row[spec.label] !== spec.kinds[row.kind][1]) err(row.id, spec.label, `disagrees with what kind ${row.kind} stands for`)
    if (spec.label && typeof row[spec.label] !== 'boolean') err(row.id, spec.label, 'must be true or false')
    for (const f of spec.stringTexts ?? spec.texts) if (typeof row[f] !== 'string' || !row[f].trim()) err(row.id, f, 'must be a non-empty string')
    for (const t of textOf(row, spec.texts)) {
      if (LABEL_KEYS.test(t)) err(row.id, 'text', 'names a label field')
      if (spec.concept && spec.concept.test(t)) err(row.id, 'text', 'names the concept the label decides')
    }
    if (typeof row.kind === 'string' && row.kind.toLowerCase().split(/[_\-\s]+/).some((w) => KIND_WORDS.has(w))) err(row.id, 'kind', 'gives the label away')
    spec.extra?.call(spec, row, err)
  }
  // Checks that need every row at once (a file's own rules across rows).
  spec.across?.(rows, err)
  // The train half comes first, as in the other calibration files, so a reader can tell the halves apart by id.
  const firstHeld = rows.findIndex((r) => r.heldout)
  if (firstHeld >= 0 && rows.slice(firstHeld).some((r) => !r.heldout)) err(null, 'order', 'held-out rows must all come after the train rows')

  // Counts per kind and language.
  const total = rows.length
  const langs = spec.langs ?? LANGS
  for (const [lang, share] of Object.entries(langs)) {
    const n = rows.filter((r) => r.lang === lang).length
    const want = spec.langCounts?.[lang] ?? Math.round(total * share)
    if (n !== want) err(null, `lang ${lang}`, `${n} rows, expected ${want}`)
  }
  for (const [kind, [want]] of Object.entries(spec.kinds ?? {})) {
    const mine = rows.filter((r) => kindOf(r) === kind)
    if (mine.length !== want) err(null, `kind ${kind}`, `${mine.length} rows, expected ${want}`)
    for (const lang of Object.keys(LANGS)) {
      const n = mine.filter((r) => r.lang === lang).length
      if (Math.abs(n - want * langs[lang]) > 1) err(null, `kind ${kind}`, `${n} ${lang} rows, expected about ${want * langs[lang]}`)
    }
  }
  if (spec.minFalse != null) {
    const n = rows.filter((r) => r[spec.label] === false).length
    if (n < spec.minFalse) err(null, spec.label, `${n} rows are false, at least ${spec.minFalse} wanted`)
  }

  // Halves: exactly half overall, and every stratum split as evenly as its size allows.
  const strata = new Map()
  const add = (key, row) => {
    const t = strata.get(key) || [0, 0]
    t[0] += 1
    t[1] += row.heldout ? 1 : 0
    strata.set(key, t)
  }
  for (const row of rows.slice(0, spec.balancedCount)) {
    add('all', row)
    add(`lang ${row.lang}`, row)
    if (spec.kinds) {
      add(`kind ${kindOf(row)}`, row)
      add(`kind ${kindOf(row)} lang ${row.lang}`, row)
    }
    if (spec.label) add(`${spec.label} ${row[spec.label]}`, row)
    for (const k of spec.strata?.(row) ?? []) add(k, row)
  }
  for (const [key, [n, h]] of strata) {
    const allowed = key === 'all' ? 0 : n % 2
    if (Math.abs(2 * h - n) > allowed) err(null, `halves ${key}`, `${h} of ${n} held out`)
  }

  // Duplicates and near-duplicates: the primary field alone, then the whole sample.
  const primaryOf = spec.primaryOf ?? ((r) => (typeof r[spec.primary] === 'string' ? r[spec.primary] : ''))
  const primaryName = spec.primary ?? 'scene'
  const prim = rows.map((r) => norm(primaryOf(r)))
  const seen = new Map()
  prim.forEach((p, i) => {
    if (!p) return
    if (seen.has(p)) err(rows[i].id, primaryName, `is the same as ${rows[seen.get(p)].id}`)
    else seen.set(p, i)
  })
  const whole = rows.map((r) => shingles(textOf(r, spec.texts).join(' ')))
  const primS = rows.map((r) => shingles(primaryOf(r)))
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const w = jaccard(whole[i], whole[j])
      if (w >= NEAR) { err(rows[i].id, 'sample', `is nearly the same as ${rows[j].id} (${w.toFixed(2)})`); continue }
      if (prim[i].length >= 12 && prim[j].length >= 12) {
        const p = jaccard(primS[i], primS[j])
        if (p >= NEAR) err(rows[i].id, primaryName, `is nearly the same as ${rows[j].id} (${p.toFixed(2)})`)
      }
    }
  }

  if (!quiet) {
    console.log(`\n${spec.file}: ${rows.length} rows, ${rows.filter((r) => r.heldout).length} held out`)
    const header = ['kind', 'n', 'held', ...Object.keys(LANGS)]
    if (spec.label) header.push(`${spec.label}=true`)
    if (spec.kinds) console.log('  ' + header.join('\t'))
    else console.log('  ' + Object.keys(LANGS).map((l) => `${l} ${rows.filter((r) => r.lang === l).length} (held ${rows.filter((r) => r.lang === l && r.heldout).length})`).join(', '))
    for (const kind of Object.keys(spec.kinds ?? {})) {
      const mine = rows.filter((r) => r.kind === kind)
      const line = [kind, mine.length, mine.filter((r) => r.heldout).length, ...Object.keys(LANGS).map((l) => mine.filter((r) => r.lang === l).length)]
      if (spec.label) line.push(mine.filter((r) => r[spec.label] === true).length)
      console.log('  ' + line.join('\t'))
    }
    // A file split into classes prints each class's rows, held-out rows and languages.
    for (const cls of Object.keys(spec.classes ?? {})) {
      const mine = rows.filter((r) => r.class === cls)
      console.log('  ' + [cls, mine.length, `held ${mine.filter((r) => r.heldout).length}`, ...Object.keys(LANGS).map((l) => `${l} ${mine.filter((r) => r.lang === l).length}`)].join('\t'))
    }
    if (spec.file === 'style-reaction.jsonl') {
      const by = DIRECTIONS.map((d) => `${d} ${rows.filter((r) => r.direction === d).length}`)
      console.log('  directions: ' + by.join(', '))
    }
  }
  return problems
}

const quiet = process.argv.includes('--quiet')
const problems = SPECS.flatMap((s) => check(s, quiet))
if (problems.length) {
  console.log(`\n${problems.length} problem(s):`)
  for (const p of problems) console.log('  ' + p)
  process.exit(1)
}
console.log('\nall sample files pass')

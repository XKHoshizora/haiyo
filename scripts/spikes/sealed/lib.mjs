// Shared by the spike's scripts (docs/design/2026-12-23-sealed-measured.md). Not product code.
// Run any of them FROM app/service: `node ../../scripts/spikes/sealed/<script>.mjs`. They read the test database's address
// from ./.env, work in databases of their own named mai_sealed_*, and print numbers only.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { createCipheriv, createDecipheriv, hash, randomBytes } from "node:crypto";

const require = createRequire(path.join(process.cwd(), "package.json"));
export const pg = require("pg");

const address = new URL(
  readFileSync(path.join(process.cwd(), ".env"), "utf8")
    .split(/\r?\n/)
    .find((l) => l.startsWith("TEST_DATABASE_URL="))
    .slice("TEST_DATABASE_URL=".length)
    .trim(),
);

/** The address of one of the spike's own databases; no other name is ever used for anything but `create database`. */
export function urlOf(name) {
  if (!/^mai_sealed_[a-z0-9_]+$/.test(name)) throw new Error("not one of the spike's databases");
  const u = new URL(address);
  u.pathname = `/${name}`;
  return u.toString();
}

export async function connect(name) {
  const c = new pg.Client({ connectionString: name === null ? address.toString() : urlOf(name) });
  await c.connect();
  return c;
}

export async function makeDatabase(name) {
  urlOf(name);
  const c = await connect(null);
  try {
    if ((await c.query("select 1 from pg_database where datname = $1", [name])).rowCount === 0) await c.query(`create database ${name}`);
  } finally {
    await c.end();
  }
}

export async function dropDatabase(name) {
  urlOf(name);
  const c = await connect(null);
  try {
    await c.query(`drop database if exists ${name}`);
  } finally {
    await c.end();
  }
}

/** Milliseconds of `fn`, run `times` times after `warm` runs that are not counted: median and the 95th of a hundred. */
export async function timed(fn, { times = 30, warm = 3 } = {}) {
  for (let i = 0; i < warm; i++) await fn(i);
  const ms = [];
  for (let i = 0; i < times; i++) {
    const from = process.hrtime.bigint();
    await fn(i + warm);
    ms.push(Number(process.hrtime.bigint() - from) / 1e6);
  }
  ms.sort((a, b) => a - b);
  const at = (p) => ms[Math.min(ms.length - 1, Math.floor(ms.length * p))];
  return { median: round(at(0.5)), p95: round(at(0.95)) };
}

export const round = (n) => (n >= 100 ? Math.round(n) : n >= 10 ? Math.round(n * 10) / 10 : Math.round(n * 100) / 100);

// --- the cipher of src/providers/crypto.ts: version(1) | nonce(12) | tag(16) | ciphertext -------------------------------

export function seal(plain, key, aad) {
  const nonce = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
  c.setAAD(aad);
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return Buffer.concat([Buffer.from([1]), nonce, c.getAuthTag(), body]);
}

export function open(cipher, key, aad) {
  const d = createDecipheriv("aes-256-gcm", key, cipher.subarray(1, 13), { authTagLength: 16 });
  d.setAAD(aad);
  d.setAuthTag(cipher.subarray(13, 29));
  return Buffer.concat([d.update(cipher.subarray(29)), d.final()]).toString("utf8");
}

export const aadOf = (conversationId, seq) => Buffer.from(`haiyo/message/v1\u0000${conversationId}\u0000${seq}`, "utf8");

// --- way A, in place: the sealed text stands where the text stood ----------------------------------------------------------
// The column stays text (or a string inside the jsonb), its value is `⟦hz1:<key's id, nonce, tag, cipher in base64url>⟧`, and the one
// door every statement goes through (src/db.ts `query`) opens whatever carries the mark in the rows it hands on: also in the middle of a
// string, so what SQL joined, concatenated or put into a json object arrives opened. What it costs in safety: `doorRefuses`.

const MARK = /⟦hz1:([A-Za-z0-9_-]+)⟧/g;
const inPlace = (keyId) => Buffer.from(`haiyo/in-place/v1\u0000${keyId}`, "utf8");

/** An empty text stays empty, so every `… <> ''` in the service's SQL means what it meant. */
export function sealInPlace(plain, keyId, key) {
  if (plain.trim() === "") return plain;
  return `⟦hz1:${Buffer.concat([Buffer.from(keyId.replaceAll("-", ""), "hex"), seal(plain, key, inPlace(keyId))]).toString("base64url")}⟧`;
}

const openMarks = (text, keyOf) =>
  text.includes("⟦hz1:")
    ? text.replace(MARK, (_, b64) => {
        const all = Buffer.from(b64, "base64url");
        const id = all.toString("hex", 0, 16).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
        return open(all.subarray(16), keyOf(id), inPlace(id));
      })
    : text;

/** `value` as the caller may use it: every mark in it opened, however deep. Once only: what an opened text itself says is never opened. */
export function openAll(value, keyOf) {
  if (typeof value === "string") return openMarks(value, keyOf);
  if (value === null || typeof value !== "object" || value instanceof Date || Buffer.isBuffer(value)) return value;
  if (Array.isArray(value)) return value.map((v) => openAll(v, keyOf));
  for (const k of Object.keys(value)) value[k] = openAll(value[k], keyOf);
  return value;
}

/**
 * The door's other half. Somebody who holds a stolen copy of the database could write one of its sealed texts into a field that is kept
 * plain (their own display name) and read it back opened. So a parameter that carries the mark and was not made by `sealInPlace` just now
 * (`made`) is refused.
 */
export const doorRefuses = (parameters, made) => parameters.some((p) => typeof p === "string" && p.includes("⟦hz1:") && !made.has(p));

// --- the blind index -----------------------------------------------------------------------------------------------------

const CJK = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/u;

/** The pieces a text is found by: every pair of neighbours in a run of CJK, every lower-cased run of letters and digits. */
export function piecesOf(text) {
  const out = new Set();
  for (const run of text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    let word = "";
    let cjk = "";
    const endCjk = () => {
      const chars = [...cjk];
      if (chars.length === 1) out.add(chars[0]);
      for (let i = 0; i + 1 < chars.length; i++) out.add(chars[i] + chars[i + 1]);
      cjk = "";
    };
    for (const ch of run) {
      if (CJK.test(ch)) {
        if (word) out.add(word);
        word = "";
        cjk += ch;
      } else {
        if (cjk) endCjk();
        word += ch;
      }
    }
    if (word) out.add(word);
    if (cjk) endCjk();
  }
  return [...out];
}

/**
 * 32 bits of HMAC-SHA-256, as Postgres' int4: a GIN index over int4[] has a built-in operator class. (Written out over the one-shot
 * `hash`: an `createHmac` object for each piece took 15 µs, five times as long. in-place.mjs checks the two agree.)
 */
export function blind(key, piece) {
  let pads = padsOf.get(key);
  if (!pads) {
    const k = Buffer.concat([key, Buffer.alloc(64 - key.length)]);
    padsOf.set(key, (pads = { inner: k.map((b) => b ^ 0x36), outer: k.map((b) => b ^ 0x5c) }));
  }
  const inner = hash("sha256", Buffer.concat([pads.inner, Buffer.from(piece, "utf8")]), "buffer");
  return hash("sha256", Buffer.concat([pads.outer, inner]), "buffer").readInt32LE(0);
}
const padsOf = new WeakMap();

// --- words -----------------------------------------------------------------------------------------------------------------

/** A small generator that gives the same messages each time (mulberry32). */
export function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ZH_TOP = "的 了 是 在 和 也 就 都 很 吧 吗 呢 我们 今天 明天 晚上 一起 吃饭 可以 不行 觉得 喜欢 电影 音乐 工作 学习 问题 时间 地方 朋友 孩子 妈妈 天气 下雨 出门 回家 公司 会议 文件 图片 看看 知道 需要 帮忙 谢谢 没有 什么 怎么 为什么 真的 可能 已经 开始 结束 准备 旅行 火车 飞机 酒店 价格 便宜 好吃 餐厅 咖啡 早上 下午 周末 计划 想法 故事 游戏 手机 电脑 网站 代码 测试 数据 消息 语言 日本 中国 上海 北京 东京 春天 夏天 秋天 冬天 健康 运动 跑步 睡觉 起床 作业 考试 老师 学生 房子 搬家 买菜 做饭 猫 狗 花 书 茶".split(" ");
const JA_TOP = "は が を に で も と ね よ です ます 今日 明日 昨日 一緒 ご飯 映画 音楽 仕事 勉強 時間 場所 友達 子供 天気 雨 会社 会議 資料 写真 ありがとう お願いします わかりました 大丈夫 すみません 本当 たぶん もう 始める 終わる 準備 旅行 電車 飛行機 ホテル 値段 安い 美味しい レストラン コーヒー 朝 午後 週末 予定 話 ゲーム スマホ パソコン サイト テスト データ メッセージ 東京 大阪 京都 春 夏 秋 冬 健康 運動 でした から けど ので".split(" ");
const EN_TOP = "the a to and of in is it you that we for on with this are be have not but they can will just about time work today tomorrow maybe think need want help thanks meeting file picture weather rain train flight hotel price cheap dinner lunch coffee morning weekend plan idea story game phone computer site code test data message language spring summer autumn winter health running sleep homework teacher student house moving cooking cat dog flower book tea project schedule budget report question answer review update server database release garden kitchen market station airport library museum".split(" ");

const pick = (r, all) => all[Math.floor(r() * all.length)];

/**
 * A language's words, the commonest first: the real ones above, then made-up ones up to `size`, so that the rare words a search is
 * usually for exist, and an index has as many different entries as a real one.
 */
function vocabulary(top, size, make) {
  const r = random(size);
  const all = new Set(top);
  while (all.size < size) all.add(make(r));
  return [...all];
}
const HAN = Array.from({ length: 3000 }, (_, i) => String.fromCodePoint(0x4e00 + i * 6));
const KATA = [..."アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワンガギグゲゴザジズデドバビブベボパピプペポ"];
const ZH = vocabulary(ZH_TOP, 20000, (r) => pick(r, HAN) + pick(r, HAN) + (r() < 0.2 ? pick(r, HAN) : ""));
const JA = vocabulary(JA_TOP, 10000, (r) => (r() < 0.6 ? pick(r, HAN) + pick(r, HAN) : Array.from({ length: 3 + Math.floor(r() * 3) }, () => pick(r, KATA)).join("")));
const EN = vocabulary(EN_TOP, 10000, (r) => Array.from({ length: 2 + Math.floor(r() * 3) }, () => pick(r, [..."bcdfghlmnprstvw"]) + pick(r, [..."aeiou"])).join("") + (r() < 0.4 ? pick(r, [..."nrst"]) : ""));
/** The word at a place of the Chinese or English list (0 is the commonest): what the search measurements look for. */
export const wordAt = (language, rank) => (language === "zh" ? ZH : language === "ja" ? JA : EN)[rank];

/**
 * One message: 60% Chinese, 20% Japanese, 20% English; three in four a line (3 to 24 words), one in four an Agent's answer (80 to 280
 * words). The word at place k comes about 1/k as often as the first (Zipf's law, as in real text).
 */
export function messageText(r) {
  const kind = r();
  const [words, between, stop] = kind < 0.6 ? [ZH, "", "，"] : kind < 0.8 ? [JA, "", "、"] : [EN, " ", ", "];
  const count = r() < 0.25 ? 80 + Math.floor(r() * 200) : 3 + Math.floor(r() * 22);
  const span = Math.log(words.length);
  let text = "";
  for (let i = 0; i < count; i++) {
    const w = words[Math.floor(Math.exp(r() * span)) - 1];
    text += i === 0 ? w : (r() < 0.12 ? stop : between) + w;
  }
  return text;
}

/** The text of row `i`: the same one each time, so a test can compare what it opened with what was sealed. */
export const textOf = (i) => messageText(random(i * 7919 + 13));

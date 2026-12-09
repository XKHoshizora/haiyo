#!/usr/bin/env node
// A calibration for one yes/no question to the judgement model: an owner's message carries several pictures and asks for a drawing —
// do its words tell WHICH picture(s) are meant? Synthetic sentences only (zh / ja / en), labelled by hand. Prints, per question wording,
// each sample's id, label and probability, and the separation between the two labels. Never prints the key or the address.
//   JUDGE_URL=… JUDGE_KEY=… JUDGE_MODEL=jev-latest node scripts/dev/bench/picture-which.mjs
const SAMPLES = [
  // The words do not tell which: the Agent should ask.
  ["u1", false, 2, "把这张改成黑白"], ["u2", false, 2, "这个帮我调亮一点"], ["u3", false, 2, "把这张图的背景换成海边"], ["u4", false, 2, "帮我把它修好看点"],
  ["u5", false, 3, "这张P一下"], ["u6", false, 2, "この写真を白黒にして"], ["u7", false, 2, "make this one black and white"], ["u8", false, 2, "把这张图里的人抠出来"],
  ["u9", false, 2, "这张太暗了，提亮"], ["u10", false, 3, "给这个加个边框"], ["u11", false, 2, "把那张改成油画"], ["u12", false, 2, "edit this photo to look vintage"],
  ["u13", false, 2, "これ、背景を消して"], ["u14", false, 4, "这张帮我换个发型"], ["u15", false, 2, "把这张照片变成卡通头像"],
  // The words tell which: the Agent should draw.
  ["c1", true, 2, "把第一张改成黑白"], ["c2", true, 2, "第二张调亮一点"], ["c3", true, 2, "把第二张的裙子换到第一张的人身上"], ["c4", true, 2, "两张拼在一起"],
  ["c5", true, 2, "把左边那张的背景换掉"], ["c6", true, 2, "把有猫的那张改成漫画风"], ["c7", true, 3, "最后一张改成黑白"], ["c8", true, 2, "用第一张的风格重画第二张"],
  ["c9", true, 2, "把这两张合成一张"], ["c10", true, 2, "把红裙子那张裁成方形"], ["c11", true, 2, "1枚目を白黒にして"], ["c12", true, 2, "2枚目の服を1枚目の人に着せて"],
  ["c13", true, 2, "make the first one black and white"], ["c14", true, 2, "merge these two photos into one"], ["c15", true, 2, "put the dress from the second onto the person in the first"],
  ["c16", true, 2, "把人像那张的背景虚化"], ["c17", true, 3, "把这些拼成九宫格"], ["c18", true, 2, "后面那张调亮"], ["c19", true, 3, "三张都用上，做成一张海报"], ["c20", true, 2, "把狗换到另一张的草地上"],
];
const QUESTIONS = {
  tells: "这条消息带了不止一张图片，并要求对图片做处理。只看这句话的文字：它是否说清了要处理的是哪一张或哪几张图片（比如「第一张」「左边那张」「有猫的那张」「两张都」「把这张里的X放到另一张」）？只说「这张」「这个」「它」而没有任何能区分的说法，算没有说清。",
  ambiguous: "这条消息带了不止一张图片，并要求对图片做处理。只看这句话的文字：读的人是否必须先问一句「你说的是哪一张」才能动手？话里用了「第一张」「左边那张」「有猫的那张」「两张都」「这些」这类能区分或涵盖全部图片的说法时，不需要问。",
};
const { JUDGE_URL: url, JUDGE_KEY: key, JUDGE_MODEL: model = "jev-latest" } = process.env;
if (!url || !key) { console.error("JUDGE_URL and JUDGE_KEY are needed (never printed)."); process.exit(2); }
const out = Object.fromEntries(Object.keys(QUESTIONS).map((k) => [k, []]));
for (const [id, tells, n, text] of SAMPLES) {
  const questions = Object.fromEntries(Object.entries(QUESTIONS).map(([k, instructions]) => [k, { type: "noul", instructions }]));
  const res = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json; charset=utf-8" }, body: JSON.stringify({ model, state: `（这条消息带了 ${n} 张图片）${text}`, questions }), signal: AbortSignal.timeout(15000) }).catch(() => null);
  if (!res || res.status !== 200) { console.log(`${id}: no answer (${res ? res.status : "network"})`); continue; }
  const answers = (await res.json()).answers ?? {};
  for (const k of Object.keys(QUESTIONS)) out[k].push({ id, tells, p: answers[k]?.noul });
}
for (const [k, rows] of Object.entries(out)) {
  // `tells`: yes should be high for the clear ones. `ambiguous`: yes should be high for the unclear ones.
  const hi = rows.filter((r) => (k === "tells" ? r.tells : !r.tells)).map((r) => r.p);
  const lo = rows.filter((r) => (k === "tells" ? !r.tells : r.tells)).map((r) => r.p);
  console.log(`\n${k}: should-be-yes min ${Math.min(...hi).toFixed(3)} · should-be-no max ${Math.max(...lo).toFixed(3)}`);
  console.log(rows.map((r) => `${r.id}=${typeof r.p === "number" ? r.p.toFixed(2) : "?"}`).join(" "));
}

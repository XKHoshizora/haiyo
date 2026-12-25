// Fixed wording used both in the back office and in its plain-text owner notices.
export const REASONS = [
  { value: "trial", label: "试用补充" },
  { value: "compensation", label: "补偿问题" },
  { value: "test", label: "测试" },
  { value: "other", label: "其他" },
];
/** Why no more than `most` points can be taken back now: some of the balance is `held` by running replies, or there is no more of it (points as text). */
export const takeBackLimit = ({ most, held }) =>
  held !== "0" ? `余额里有 ${held} 点被正在进行的回复占用，现在最多能收回 ${most} 点` : most === "0" ? "余额里没有可以收回的点数" : `余额只有 ${most} 点，最多能收回 ${most} 点`;
export const TRIAL_LINES = {
  key_refused: "这家供应商不认这个密钥，请检查有没有复制完整",
  unpaid: "这家供应商的账户余额不足，请先去充值",
  unreachable: "连不上这家供应商，请稍后再试",
  address_refused: "这个地址不能用：要以 https:// 开头，而且不能是内网地址",
  nothing_answers: "这个地址没有回答，请检查地址和密钥",
  model_refused: "供应商说这个模型不能用",
  no_key: "这家供应商还没有密钥，请先换一把",
  trial_gone: "试过的结果已经过期（10 分钟），请再试一次",
  key_needed_again: "这家的地址变了，原来的密钥不会发到新地址。请重新填写密钥",
};
/** Where a day's money of the site went, in the order it is said; `about`: worked out from what one is taken to cost. */
export const SPEND_PARTS = [
  { key: "models", label: "聊天和记忆", about: false },
  { key: "searches", label: "联网搜索", about: false },
  { key: "pictures", label: "画图", about: true },
  { key: "judgements", label: "判断", about: true },
];
export const NUMBERS = {
  freeDaily: { label: "每人每天的免费点数", hint: "每个人每天免费用的点数，用完后再从余额扣。" },
  othersDaily: { label: "别人每天最多能用多少", hint: "别人用某人的 Agent，每天合计最多花掉这个人多少点；本人在自己的设置里改过的，按本人的。" },
  memoryDaily: { label: "记忆整理，站点每天出", hint: "每个人的 Agent 整理记忆，每天由站点出的点数，不占本人的免费点数。" },
  searchPrice: { label: "联网搜索一次", hint: "每次搜索扣的点数。" },
  picturePrice: { label: "画一张图", hint: "每张图扣的点数。" },
};

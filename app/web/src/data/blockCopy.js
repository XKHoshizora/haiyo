// What a block means, in the same words wherever a page says it: before one is set (the dialog, the offer after a report), on the page that
// lists them, and where one stands.

export const BLOCK_MEANS = "拉黑后，你们不能再私聊，也不能互相加好友。对方不会收到通知，你随时可以解除。";
/** The same for somebody's Agent, which is not a friend but one I find and add. */
export const agentBlockMeans = (name) => `拉黑后，你和${name}的对话会结束，你也找不到${name}。聊天记录还在，你随时可以解除。`;
/** Where my block on `name` stands: their card, and the chat in place of its box. */
export const blockedLine = (name) => `你已拉黑${name}，你们不能再私聊，也不能互相加好友。`;

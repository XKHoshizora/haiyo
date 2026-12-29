// Why a message or its file could not be sent, in the words the timeline and the toasts use. Input: {code, reason, status}
// as `ApiError`s and the unsent entries carry them.

/**
 * Each person has a fixed room for files (and the site one for everybody's), and this file is more than what is left of it: taking it off makes
 * none, so it says what still goes.
 */
const NO_SPACE = "存附件的空间不够了，文字照常能发";

export function failureText(error, otherwise = "文件未能发送，请稍后重试") {
  const code = error?.code;
  if (code === "too_large" && error?.reason === "quota") return NO_SPACE;
  // A proxy in front of the service may refuse a big body with its own plain 413.
  if (code === "too_large" || error?.status === 413) return "文件太大，请换个小一点的文件";
  switch (code) {
    case "rate_limited":
      return "上传太频繁，请稍后再试";
    case "cannot_send":
      return error.lifted ? "现在可以发了，点重试" : "当前无法在这个会话发送新消息";
    case "not_found":
      return "这个会话已不可用";
    case "network_error":
      return "网络不通，连上后点重试";
    case "stale":
      return "会话状态已变化，请重新发送";
    // One of its picked mentions is no longer here: 改一下 (编辑 on a file) puts it back in the composer.
    case "bad_mentions":
      return "有一个 @ 的对象已经不在这里了，改一下再发。";
    // Its file is not at the service, nor here any more (the page was loaded again before it had gone up).
    case "expired":
      return "附件已失效，请重新选择文件";
    default:
      return otherwise;
  }
}

/**
 * The other person of a direct chat blocked me. The message alone says so, once, as WeChat does: never beforehand, and it is no verdict on
 * the conversation (the service's `canSend` says nothing of it either: social/relations.ts `toldRefusal`).
 */
export const isTurnedAway = (error) => error?.code === "cannot_send" && error?.reason === "refused";
export const TURNED_AWAY_TEXT = "消息已发出，但被对方拒收了";
/**
 * `error` as it stands now: nothing could be sent in the conversation then, and it can be again (`canSend`: their account is restored, we are
 * friends again) — `lifted`.
 */
export const asOfNow = (error, canSend) => (error?.code === "cannot_send" && !isTurnedAway(error) && canSend?.ok ? { ...error, lifted: true } : error);

/** Why a text was not sent: as a file, but for what would speak of a file. */
export function textFailureText(error) {
  if (error?.code === "rate_limited") return "发得太快了，过一会儿再试";
  if (error?.code === "invalid_request") return "这条消息发不出去，改一下再发";
  return failureText(error, "暂时发不出去，请稍后重试");
}

/** The answer to a forward never came: it may have reached the chat. The same key goes with 重试, so it is there once either way. */
export const FORWARD_UNSURE_TEXT = "没收到回音，不确定有没有发到。点重试，不会重复发";

/** Why a forward did not reach a chat: as a text, but for what is said of the messages it was made from. */
export function forwardFailureText(error) {
  if (error?.code === "too_much_to_forward") return "内容太多了，分几次转发吧";
  if (error?.code === "not_forwardable") return "选的消息里有不能转发的，重新选一下";
  if (error?.code === "not_found") return "这个会话或要转发的消息已经看不到了";
  return isTurnedAway(error) ? TURNED_AWAY_TEXT : textFailureText(error);
}

/** A retry would be refused the same way: the file itself is the problem. */
export const retryHopeless = (error) => error?.code === "too_large" || error?.status === 413;

// ───────── staged files and albums (design 2026-12-01 §5)

/** A file whose upload the line breaks goes up again by itself this often, then waits for 重试: every try may store a copy whose answer is lost, out of the day's room. */
export const UPLOADS_AGAIN = 3;
/**
 * Only the network kept it back, and it goes by itself once there is one (data/actions.js): a staged file, a message. `cut`: how many
 * uploads of its file the line has broken since the person last had a hand in it; a text has none.
 */
export const goesAgain = ({ error, cut = 0 }) => error?.code === "network_error" && cut <= UPLOADS_AGAIN;

/** Why a staged file's chip failed, short, under its name. `cut`: as `goesAgain` counts it. */
export function chipFailureText(error, limit, cut = 0) {
  const code = error?.code;
  if (retryHopeless(error)) return limit && error?.reason !== "quota" ? `超过 ${limit}` : failureText(error);
  if (code === "unreadable") return "读不出这个文件（是文件夹吗？）";
  // Another tab of mine holds the three upload places (`busy`): tried again by itself; this is said once that has not helped.
  if (code === "rate_limited" && error?.reason === "busy") return "同时上传的文件太多，稍后重试";
  if (code === "rate_limited") return "上传太频繁，稍后重试";
  // A file of a refused album whose upload the service swept: its kept bytes go up again on 重试.
  if (code === "expired") return "这个附件已失效，重试会重新上传";
  if (goesAgain({ error, cut })) return "等网络恢复后自动上传";
  return failureText(error);
}

const ID_STATE_TEXT = [
  ["sent", "已在另一条消息里发出"],
  ["expired", "已失效"],
  ["not_yours", "不可用"],
];

/** Why an album was not sent: an `attachment_unavailable` counted by state (sent, expired, not yours), else as any file message's. */
export function albumRefusalText(error) {
  if (error?.code === "attachment_unavailable" && Array.isArray(error.ids) && error.ids.length > 0) {
    return ID_STATE_TEXT.map(([state, said]) => [error.ids.filter((x) => x?.state === state).length, said])
      .filter(([n]) => n > 0)
      .map(([n, said]) => `${n} 个附件${said}`)
      .join("，");
  }
  // A 404 from the album route is a service without it, as actions.js `albumsOff` reads it, not a conversation gone (whose unsent
  // messages go with it at the next sync). A failed album's entry keeps the status too (model.js `failedEntry`).
  if (error?.code === "albums_unavailable" || error?.code === "not_found" || error?.status === 404) return ALBUMS_OFF_REFILL_TEXT;
  return failureText(error);
}

/** Said when a refused album came back into the composer whole (the route is off here, or not there). */
export const ALBUMS_OFF_REFILL_TEXT = "暂时不能一次发多个附件，内容都还在";
/** Said when a refused album came back without files that expired and are no longer kept here (a sign-out let them go): pick them again. */
export const lostFilesText = (n) => `${n} 个附件已失效，请重新选择文件`;
/** Said where 2+ files are staged and the site allows one file a message. */
export const ONE_FILE_ONLY_TEXT = "现在一条消息只能带 1 个附件";
/** Said when more files were picked than one message may carry. */
export const ignoredText = (n, max) => `一条消息最多 ${max} 个附件，已忽略 ${n} 个`;
/** Why 发送 waits: files still uploading (done of all). */
export const uploadingText = (done, all) => `附件还在上传（${done}/${all}）`;
/** Why 发送 waits: files whose upload failed; those of `goesAgain` need nothing from me. */
export function failedChipsText(n, items) {
  if (items.some((i) => retryHopeless(i.error))) return `有 ${n} 个附件上传失败，请移除后再发送`;
  if (items.every((i) => i.status !== "failed" || goesAgain(i))) return `网络恢复后会自动上传 ${n} 个附件，传完就能发送`;
  return `有 ${n} 个附件上传失败：重试或移除后再发送`;
}

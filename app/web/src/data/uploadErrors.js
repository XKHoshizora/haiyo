// Why a file could not be sent, in the words the timeline and the toasts use. Input: {code, reason, status}
// as `ApiError`s and the unsent entries carry them.

/** The most a file may weigh, as people read it (the limit itself is `MAX_FILE_BYTES` in actions.js). */
export const FILE_LIMIT_TEXT = "1 GB";

export function failureText(error) {
  const code = error?.code;
  if (code === "too_large" && error?.reason === "quota") return "你的附件空间已用完，无法再发送文件";
  // A proxy in front of the service may refuse a big body with its own plain 413.
  if (code === "too_large" || error?.status === 413) return `文件超过 ${FILE_LIMIT_TEXT}，无法发送`;
  switch (code) {
    case "rate_limited":
      return "上传太频繁，请稍后再试";
    case "cannot_send":
      return "当前无法在这个会话发送新消息";
    case "not_found":
      return "这个会话已不可用";
    case "network_error":
      return "网络连接失败，请检查网络后重试";
    case "stale":
      return "会话状态已变化，请重新发送";
    default:
      return "文件未能发送，请稍后重试";
  }
}

/** A retry would be refused the same way: the file itself is the problem. */
export const retryHopeless = (error) => error?.code === "too_large" || error?.status === 413;

// ───────── staged files and albums (design 2026-12-01 §5)

/** Why a staged file's chip failed, short, under its name. */
export function chipFailureText(error) {
  const code = error?.code;
  if (code === "too_large" && error?.reason === "quota") return "你的附件空间已用完，无法再发送文件";
  if (code === "too_large" || error?.status === 413) return `超过 ${FILE_LIMIT_TEXT}`;
  if (code === "unreadable") return "读不出这个文件（是文件夹吗？）";
  // Another tab of mine holds the three upload places (`busy`): tried again by itself; this is said once that has not helped.
  if (code === "rate_limited" && error?.reason === "busy") return "同时上传的文件太多，稍后重试";
  if (code === "rate_limited") return "上传太频繁，稍后重试";
  // A file of a refused album whose upload the service swept: its kept bytes go up again on 重试.
  if (code === "expired") return "这个附件已失效，重试会重新上传";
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
  // messages go with it at the next sync). A failed entry keeps the code, not the status (model.js `failedEntry`).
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
/** Why 发送 waits: files whose upload failed. */
export const failedChipsText = (n) => `有 ${n} 个附件上传失败：重试或移除后再发送`;

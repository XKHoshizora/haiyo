// 复制图片 in a picture's menu (pages/messageActions.js): the picture goes on the clipboard as a PNG, the one kind every browser takes there.

/** A picture of more pixels is copied smaller: a phone's browser draws no canvas over about this. */
const MAX_PIXELS = 16_000_000;

/** Whether this browser can put a picture on the clipboard (else nothing offers it). */
export const canCopyPictures = () =>
  typeof ClipboardItem === "function" && typeof navigator.clipboard?.write === "function" && (ClipboardItem.supports?.("image/png") ?? true);

async function pngOf(url) {
  const image = new Image();
  image.src = url;
  await image.decode();
  const scale = Math.min(1, Math.sqrt(MAX_PIXELS / (image.naturalWidth * image.naturalHeight)));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.floor(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.floor(image.naturalHeight * scale));
  canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
  const png = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!png) throw new Error("no PNG of this picture");
  return png;
}

/**
 * Puts the picture at `url` on the clipboard; resolves with whether it worked. The clipboard is asked at once, in the press itself, and
 * given the PNG as a promise: Safari refuses one asked for after the picture was made.
 */
export async function copyPicture(url) {
  const png = pngOf(url);
  // (A clipboard that says no at once asks nothing more of it: a picture that fails then is not news to anybody.)
  png.catch(() => {});
  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
    return true;
  } catch {
    return false;
  }
}

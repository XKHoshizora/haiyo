// 「保存图片」 of 我的二维码 (pages/MyQrCard.jsx): the card as one PNG, to send or to print. Its colours are its own, the light theme's whatever
// the page wears: dark on white is what a camera reads, and the picture goes where no theme of ours is.
import { firstChars } from "./graphemes.js";
import { QR_QUIET, darkRuns } from "./qr.js";

const INK = "#1d1b2e";
const MUTED = "#585571";
const FACE = { side: 72, ground: "#e9e4fb", ink: "#4a3fc0" };

/** The picture's width and its margins; the code is at most this wide. In points, of which each is `SCALE` pixels. */
const WIDTH = 360;
const MARGIN = 32;
const CODE = 264;
const SCALE = 3;

/** `text` in lines of at most `width`: broken at a space where there is one, else between two characters (a name may be forty without a space). */
function linesOf(ctx, text, width) {
  const lines = [];
  let line = "";
  for (let rest = text.trim(); rest !== ""; ) {
    const letter = firstChars(rest, 1);
    rest = rest.slice(letter.length);
    if (line !== "" && ctx.measureText(line + letter).width > width) {
      const space = line.lastIndexOf(" ");
      const cut = letter === " " || space < 1 ? line.length : space;
      lines.push(line.slice(0, cut).trim());
      line = line.slice(cut).trimStart();
    }
    line += letter;
  }
  return [...lines, line.trim()];
}

/** The picture at `src`, or null when there is none or it cannot be had: the card then shows the name's first letter, as the page does. */
async function faceAt(src) {
  if (!src) return null;
  try {
    const image = new Image();
    image.src = src;
    await image.decode();
    return image;
  } catch {
    return null;
  }
}

function drawFace(ctx, image, name, font, x, y) {
  const { side, ground, ink } = FACE;
  ctx.save();
  ctx.beginPath();
  ctx.arc(x + side / 2, y + side / 2, side / 2, 0, 2 * Math.PI);
  ctx.clip();
  ctx.fillStyle = ground;
  ctx.fillRect(x, y, side, side);
  if (image) {
    const scale = Math.max(side / image.naturalWidth, side / image.naturalHeight);
    const [w, h] = [image.naturalWidth * scale, image.naturalHeight * scale];
    ctx.drawImage(image, x + (side - w) / 2, y + (side - h) / 2, w, h);
  } else {
    ctx.fillStyle = ink;
    ctx.font = font(700, 30);
    ctx.textBaseline = "middle";
    ctx.fillText(firstChars(name, 1), x + side / 2, y + side / 2 + 1);
  }
  ctx.restore();
}

/**
 * The card as a PNG (a Blob): the face at `face` (an address, or null), `name`, `account` (@…), the code `matrix` (ui/qr.js) with its light
 * edge, and `line` under it. Every module is a whole number of pixels. Throws when this browser makes no PNG.
 */
export async function qrPicture({ matrix, face, name, account, line }) {
  const image = await faceAt(face);
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  const family = getComputedStyle(document.documentElement).fontFamily || "sans-serif";
  const font = (weight, size) => `${weight} ${size}px ${family}`;
  ctx.font = font(700, 22);
  const names = linesOf(ctx, name, WIDTH - 2 * MARGIN);

  const modules = matrix.length + 2 * QR_QUIET;
  const module = Math.max(1, Math.floor((CODE * SCALE) / modules));
  const code = (module * modules) / SCALE;
  const at = { face: MARGIN, name: MARGIN + FACE.side + 34 };
  at.account = at.name + (names.length - 1) * 30 + 24;
  at.code = at.account + 12;
  at.line = at.code + code + 20;

  // (Its size set, a canvas forgets all else: everything is drawn after.)
  canvas.width = WIDTH * SCALE;
  canvas.height = Math.ceil((at.line + MARGIN) * SCALE);
  ctx.scale(SCALE, SCALE);
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, WIDTH, at.line + MARGIN + 1);
  ctx.textAlign = "center";
  drawFace(ctx, image, name, font, (WIDTH - FACE.side) / 2, at.face);
  ctx.fillStyle = INK;
  ctx.font = font(700, 22);
  names.forEach((words, i) => ctx.fillText(words, WIDTH / 2, at.name + i * 30));
  ctx.fillStyle = MUTED;
  ctx.font = font(400, 15);
  ctx.fillText(account, WIDTH / 2, at.account);
  ctx.fillText(line, WIDTH / 2, at.line);

  // The code in pixels, not in points: no edge of it falls between two.
  ctx.setTransform(1, 0, 0, 1, Math.round((canvas.width - module * modules) / 2) + QR_QUIET * module, Math.round(at.code * SCALE) + QR_QUIET * module);
  ctx.fillStyle = "#000";
  for (const { x, y, width } of darkRuns(matrix)) ctx.fillRect(x * module, y * module, width * module, module);

  const png = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!png) throw new Error("no PNG of this card");
  return png;
}

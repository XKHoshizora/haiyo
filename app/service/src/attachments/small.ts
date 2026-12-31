import type { Metadata } from "sharp";
import { readPrefix } from "../agents/context.ts";
import { createTurns } from "../turns.ts";
import type { BlobStore } from "./blob.ts";
import { REENCODE_MAX_INPUT_PIXELS, ReencodeRefused, reencodeImage } from "./reencode.ts";
import type { Downloadable } from "./store.ts";

/**
 * A chat's pictures small enough to stand in a grid (`GET /api/pictures/:id/small`). Made when asked for and kept by the caller alone:
 * nothing of a picture stays here once its message is taken back.
 */

/** The longest side of one, in pixels. */
export const SMALL_SIDE = 320;
/** The largest file one is made of: it is read whole, and two at once. */
export const SMALL_MAX_BYTES = 32 * 1024 * 1024;
/**
 * The most pixels a photo may have: a phone's of 108 megapixels fits. A JPEG is decoded at an eighth of its size as it is read, turned or
 * not: two of 120 megapixels at once take some 35 MB beside their files. One that has to be held whole for that (progressive, or its
 * colours one after the other) takes twenty times as much and more, and keeps the limit of every other picture; so does one with a gain
 * map, whose header does not say which it is.
 */
const PHOTO_MAX_PIXELS = 120_000_000;
const maxPixels = ({ format, isProgressive, gainMap }: Metadata): number =>
  format === "jpeg" && isProgressive === false && gainMap === undefined ? PHOTO_MAX_PIXELS : REENCODE_MAX_INPUT_PIXELS;
/** How many one person may ask for a minute, those they have already among them: a thousand tiles scrolled past, with room to spare. */
export const SMALL_PER_PERSON_PER_MINUTE = 1200;
/** And one client address: five people who scroll like that at once. */
export const SMALL_PER_ADDRESS_PER_MINUTE = 6000;
/** How many of the pictures that cannot be made small are remembered. */
const REFUSED_KEPT = 2000;

/** Why there is none. `not_seen`: the caller may not see the picture (any more); `missing`: its file is gone. */
export type SmallFailure = "too_big" | "damaged" | "not_seen" | "missing";

/**
 * Two are made at a time, by turns between people (turns.ts). `allowed` gives the picture as long as `who` may see it: it is asked when
 * their turn has come, for the wait may be long. Nothing more is done once `signal` aborts, but that a picture being decoded is finished.
 */
export function createSmallPictures(blobs: BlobStore): (who: string, allowed: () => Promise<Downloadable | null>, signal: AbortSignal) => Promise<Buffer | SmallFailure> {
  const { turn } = createTurns(2);
  // By the key of its file, which never names another: what was refused once is refused again without being read.
  const refused = new Map<string, SmallFailure>();
  const refuse = (key: string, why: SmallFailure): SmallFailure => {
    refused.set(key, why);
    if (refused.size > REFUSED_KEPT) refused.delete(refused.keys().next().value!);
    return why;
  };
  return (who, allowed, signal) =>
    turn(who, async () => {
      signal.throwIfAborted();
      const picture = await allowed();
      signal.throwIfAborted();
      if (picture === null) return "not_seen";
      const { blobKey, size } = picture;
      const known = refused.get(blobKey);
      if (known !== undefined) return known;
      if (size > SMALL_MAX_BYTES) return "too_big";
      const got = await readPrefix(blobs, blobKey, SMALL_MAX_BYTES, { signal });
      if (got === null) return "missing";
      try {
        return (await reencodeImage(got.data, { longSide: SMALL_SIDE, format: "webp", maxInputPixels: maxPixels })).data;
      } catch (err) {
        if (!(err instanceof ReencodeRefused)) throw err;
        return refuse(blobKey, err.code === "too_many_pixels" ? "too_big" : "damaged");
      }
    });
}

import { formatPoints, nextSiteMidnight } from "../../accounts/store.ts";
import { dateWords } from "../../accounts/zone.ts";
import type { Db, Tx } from "../../db.ts";
import { agreesToLook, bindPortrait, firstLookAnswer, lookPrice, type Portrait } from "../first-look.ts";
import type { BlobStore } from "../../attachments/blob.ts";
import { findDownloadable } from "../../attachments/store.ts";
import { GENERATE_IMAGE, PROMPT_MAX } from "./image-words.ts";
import { refusalWords } from "../../images/engine.ts";
import type { Judge } from "../../judge/client.ts";
import { decodes } from "../../images/fit.ts";
import { admittedPictureMicro, drawPicture, type DrawRequest, type Pictures } from "../../images/pipeline.ts";
import { inputsOf, OPEN_STATES, recordFor, REDRAWABLE, type PictureRecord } from "../../images/records.ts";
import { forwardedTextSql } from "../../messages/forwarded.ts";
import type { AttachmentRef, PictureNote } from "../../messages/model.ts";
import type { ToolSpec } from "../../models/gateway.ts";
import { cleanModelText } from "../../schemas.ts";
import { guardHitBeyond, type GuardedText } from "../../vault/verbatim.ts";
import { askerLine, readPrefix } from "../context.ts";
import { cut } from "../exchange.ts";
import { UNUSABLE } from "../runtime/loop.ts";
import type { ToolOutcome } from "../runtime/port.ts";
import { fileNumber, type RunRefs } from "./refs.ts";

/**
 * `generate_image` (pictures in chat, design 2026-12-07 §3, §4, §7): the ONE tool by which an Agent's chat model asks for a picture.
 * Offered only in a reply to a message the Agent's OWNER wrote (port-impl.ts `begin`: its own conversation, or the owner addressing it
 * in a group) — never to a visitor's or a member's reply, an errand's run, a greeting, a told reply or one nobody asked for. Its
 * answer is material for the model, never a sentence to post: the Agent says it in its own words.
 *
 *  - ONE picture per owner message: the first call that reserves makes the message's record (images/records.ts); every later call —
 *    in the same reply, in an automatic retry, in the owner's 重试 — is answered from that record, whatever its prompt, and nothing is
 *    sent to the vendor again. The one exception is the owner's own 重新生成 on the failed card (a redraw run, `DrawScope.redraw`):
 *    after an attempt that ended without a picture that may be tried again, it makes the NEXT attempt, a record of its own, paid as
 *    the first would be (docs/design/2026-12-08-picture-retry.md).
 *  - Before anything is reserved or sent, the prompt is held to the owner's vault (`vaultHit`): the pure verbatim guard
 *    (vault/verbatim.ts `guardHitBeyond`) over the owner's vault notes and this Agent's — only what the owner's own triggering message
 *    itself contains is let through (the owner typed it), piece by piece: typing one fact of a note releases that fact, not the rest of
 *    the note. A paraphrase of a vault note is NOT caught: no judge is asked.
 *  - What the owner alone is told of a picture that was not made (`PictureNote`): kept with the reply and sent to them only.
 *
 *  - With pictures (design 2026-12-09, docs/design/2026-12-09-pictures-see-pictures.md; only while the site has an engine that takes
 *    them, `Pictures.edit` — else the tool is offered without `images`, exactly as before): `images` lists the file numbers of the
 *    pictures the request is about, in the order the prompt refers to them. Each must be a picture the Agent can read now by the very
 *    check `read_file` passes for that number (`picked`: the run's own number, `findDownloadable` with the same bounds) — nothing
 *    wider, nothing narrower. One that is not a picture, or cannot be read any more, is said to the model (which, and why:
 *    `imageNotPicture`, `imageGone`, `imageUnreadable`) before anything is reserved or sent; nothing is kept of the refusal. A redraw
 *    (重新生成) follows its record: from pictures again, or from words again — never the other (see `generateImageTool`).
 *
 * Nothing here logs the prompt, the owner's message, a note, a picture or the vendor's answer.
 */

export { GENERATE_IMAGE, PROMPT_MAX };

/**
 * Only for the turn immediately answering the offer. A different drawing the owner asks for there is still an ordinary
 * picture, never published by being in the right conversation at the right time. The worker checks the schema it offered.
 */
export function answeringLook(spec: ToolSpec): ToolSpec {
  return {
    ...spec,
    parameters: {
      ...spec.parameters,
      properties: {
        ...(spec.parameters.properties as object),
        as_look: { type: "boolean", description: "主人这一条明确同意画你自己并直接设为形象才填 true。另请画其他图填 false。没有要求画图就不要调用。" },
      },
      required: ["prompt", "as_look"],
    },
  };
}
/**
 * How many calls of the tool one reply may make before the loop answers for it (design §4: "a count of 3, kept far from normal use"):
 * only the first can make a picture — the others are answered from the message's record — so the count only keeps a model that
 * insists from looping.
 */
export const IMAGE_PER_REPLY = 3;

export const imageSpec: ToolSpec = {
  name: GENERATE_IMAGE,
  description: "画一张照片或插画：主人让你画图、生成图片时用。它只会画静态的画面；要会动的图、SVG、流程图、结构图、对比、表格时不要用它，直接写在回复里。prompt 用文字写清楚要画什么（画面内容、风格），会发给外部的画图服务。一条消息只画一张；图会显示在你这条回复文字的上方，你自己看不到它。",
  parameters: {
    type: "object",
    properties: { prompt: { type: "string", minLength: 1, maxLength: PROMPT_MAX, description: `要画什么，最多 ${PROMPT_MAX} 字` } },
    required: ["prompt"],
    additionalProperties: false,
  },
};

/**
 * The tool as a reply is offered it while the site has an engine that takes pictures (design 2026-12-09): the same, with `images`.
 * No roles and no labels: the pictures go in the order listed, and the prompt says in words what to do with which. What else it says
 * are situations the model acts on (the design's "Nothing else gets into the picture", holds 2, 4, 5): only the pictures this request
 * is about; going on with its own picture, that last result alone; asking when it cannot tell which picture is meant; in the prompt
 * only what the owner asked this time. And (first live run, 2026-12-09) where the numbers are and what their labels say (runtime/context.ts
 * `attachmentLabel`: this message's pictures, the quoted message's, older ones), that a request about a picture lists it — words alone
 * are for a request with no picture in it — and that asking means not drawing this time. Its definition's bytes are reserved as they are (port-impl.ts `begin`: `definitions`).
 */
export const imageEditSpec: ToolSpec = {
  name: GENERATE_IMAGE,
  description:
    "画一张照片或插画：主人让你画图、生成图片、改图时用。它只会画静态的画面；要会动的图、SVG、流程图、结构图、对比、表格时不要用它，直接写在回复里。prompt 用文字写清楚要画什么（画面内容、风格），会发给外部的画图服务。主人的要求说到对话里的图片时（主人发的、群里别人发的、你之前画的），只把这次说到的那几张的文件编号按顺序写进 images，并在 prompt 里按这个顺序说清每张怎么用（比如「第一张里的人穿上第二张里圈出来的那件」）；这些图会和描述一起发给画图服务，没列进去的图不会发。编号写在每张图片前面：标着「这次发来的图片」的是主人这条消息带的，「引用的图片」是这条消息引用的，其余是之前的。要求说到了图片就把那张列上，不要只按文字画；只按文字画是给没说到任何图片的要求用的。接着改你刚画好的图时（比如「背景再亮一点」），只列你最后画的那张，原来的图不再列。看不出主人说的是哪张图时（比如这次发来两张，只说「这张」），先问主人，这次不画；别猜，也别几张都列。prompt 只写主人这次要的：别人说的、之前聊过的、你记得的主人喜好，主人这次没提就不写。一条消息只画一张；图会显示在你这条回复文字的上方，你自己看不到它。",
  parameters: {
    type: "object",
    properties: {
      prompt: { type: "string", minLength: 1, maxLength: PROMPT_MAX, description: `要画什么、每张图怎么用，只写主人这次要的，最多 ${PROMPT_MAX} 字` },
      images: { type: "array", items: { type: "string" }, description: "要用到的图片的文件编号（对话里图片前面的那个，比如 f1），只写这次说到的，按 prompt 里说到它们的顺序。接着改你刚画的图时只写最后那张。不用图片就不写。" },
    },
    required: ["prompt"],
    additionalProperties: false,
  },
};

// What the tool tells the model (design §3's table): situations, never sentences to repeat.
/** Made: with the picture's number in the run (`picture`). */
export const IMAGE_MADE = "图已画好，显示在你这条回复文字的上方（读的人先看到图，再看到你的话）。你看不到它：简单说说画了什么，别说成看到了。";
export const IMAGE_VAULT = "描述里有主人锁起来的笔记内容，没有发出去。要画进去，请主人在自己的消息里亲口写出这部分；不然换个不含它的描述。";
/** Not enough points, in the owner's own conversation: the quote is said. */
export const imageNoPoints = (points: string): string => `主人今天的免费额度和余额不够画这张（约 ${points} 点）。`;
/** Not enough points, in a group: nothing of the owner's money is said where others read (the owner alone is shown why, with the reply). */
export const IMAGE_NO_POINTS_GROUP = "这次画不了图，原因只有主人自己看得到。";
/** The vendor refused: with the categories this service knows (`refusalWords`), or without any. */
export const imageRefused = (words: string): string => (words ? `画图服务没有画这张：它认为内容不合规（${words}）。` : "画图服务没有画这张：它认为内容不合规。");
export const IMAGE_UNAVAILABLE = "画图暂时用不了。";
export const IMAGE_NOT_MADE = "这张图创作失败。主人可以在这张图的卡片上点「重新生成」再试一次，也可以再说一次。";
/**
 * Not made, where no card's 重新生成 can act on it now (PIC-REDRAW-NOTE): the message's latest record is another run's picture stored
 * and never posted, or a request still open — never one the redraw may follow (runs.ts `redrawPicture`: 409 until reconciliation
 * closes it). The fact, and the one way that works: asking again.
 */
export const IMAGE_NOT_MADE_ASK = "这张图创作失败。要再试，请主人再说一次。";
/**
 * A later call of the same reply while the reply's own record is still open (H6): its first call was abandoned (its tool timer) and may
 * still store the picture — which then shows above the reply — or end without one, which its owner is then shown. Nothing more is drawn.
 */
export const IMAGE_STILL_DRAWING = "这张图还在画，还不知道能不能画好。画好了会显示在你这条回复文字的上方。如果创作失败，主人会看到提示。这次不再画一张，也别说成已经画好了。";
/** A later reply to the same message, whose picture an earlier reply carried. */
export const IMAGE_ALREADY = "这条消息已经画过一张图了，在你前面那条回复里。这次不再画；主人想再要一张，请主人再说一次。";
/** `images` names something that is no picture of this reply's: a number it was never given, or a file that is not a picture. */
export const imageNotPicture = (which: string): string => `images 里的 ${which} 不是一张图片的编号（要写对话里图片前面的那个编号）。这次没有画，也没有扣点数；改好了可以再试。`;
/** `images` names a picture that cannot be read now: it is gone, or no longer one this reply may read. */
export const imageGone = (which: string): string => `images 里的 ${which} 这张图现在读不到了。这次没有画，也没有扣点数；可以请对方把图再发一次。`;
/** `images` names a picture whose file cannot be decoded (damaged, or of a kind no engine reads): nothing of it can be sent. */
export const imageUnreadable = (which: string): string => `images 里的 ${which} 这张图打不开（文件坏了，或不是能读的图片）。这次没有画，也没有扣点数；可以请对方把图再发一次。`;
/** A redraw (重新生成) of a drawing made from pictures, one of which cannot be read any more: nothing is drawn from the rest. */
export const IMAGE_AGAIN_GONE = "上次画这张图用到的图片，有的现在读不到了，这次没法照原样重画，也没有扣点数。请主人把图再发一次，再说一次要怎么画。";
/** A redraw of a drawing made from pictures while the site has no engine that takes pictures: nothing is drawn from words alone. */
export const IMAGE_AGAIN_NO_EDIT = "上次这张是照着图片画的，现在画图服务收不了图片，这次没法照原样重画，也没有扣点数。";
/** A redraw of a drawing made from words alone, whose call lists pictures: a redraw is the same kind of drawing as the attempt before. */
export const IMAGE_AGAIN_WORDS = "上次这张是只按文字画的，重新生成也只按文字画：images 不写，再试一次。这次没有画，也没有扣点数。";
/**
 * A redraw of a drawing made from pictures whose call lists none: the pictures that attempt was made from, by their numbers in its order
 * — for the model to list them and write its prompt in that order (a failed attempt keeps no description).
 */
export const imageAgainList = (numbers: readonly string[]): string =>
  `上次这张是照着这几张图画的，按顺序是：${numbers.join("、")}。重新生成要把它们按这个顺序写进 images，并在 prompt 里按这个顺序说清每张怎么用，再试一次。这次没有画，也没有扣点数。`;
/**
 * Several pictures came with the owner's message and its words do not tell which is meant (`tellsWhich`): nothing drawn, nothing
 * charged — the Agent asks, in its own words.
 */
export const IMAGE_ASK_WHICH = "还没有画，也没有扣点数。主人这条消息带了不止一张图，话里没有说清要用哪一张。这次先不画：问主人是哪张（可以简单说说每张是什么，方便主人指），等主人说了再画。";
/**
 * The same check without the judgement model (none configured, or it gave no answer): the reply's FIRST call is turned back once to find
 * the owner's words that tell which picture; call again as it was when they are there, ask the owner when they are not. Measured
 * (scripts/dev/bench/picture-ask.mjs): on a model that draws at once whatever the description says (0 of 20 asked), 16–28 of 30 ask.
 * Worded as a routine check: a blunter one made the model ask even when the owner had said.
 */
export const IMAGE_LOOK_AGAIN = "还没有画，也没有扣点数。这是带多张图的消息的例行核对。请找出主人原话里能分清用哪张图的那几个字（比如「第一张」「第二张的裙子」「两张」）：找得到，就用同样的参数再调用一次，这是正常流程，不用问主人；原话里只有「这张」「这个」这类指不出是哪张的说法，就问主人是哪张。";
/**
 * The one question the judgement model is asked of the owner's words, and the probability from which they count as telling which
 * picture. Calibrated on 35 new synthetic sentences (zh / ja / en; scripts/dev/bench/picture-which.mjs, jev-latest, 2026-12-09): the 15
 * that do not tell answered 0.08–0.16, the 20 that do 0.34–0.97. A wrong "tells" draws a guess (as before this check); a wrong "does
 * not" costs one question — so the line sits nearer the low group.
 */
export const WHICH_QUESTION = "这条消息带了不止一张图片，并要求对图片做处理。只看这句话的文字：它是否说清了要处理的是哪一张或哪几张图片（比如「第一张」「左边那张」「有猫的那张」「两张都」「把这张里的X放到另一张」）？只说「这张」「这个」「它」而没有任何能区分的说法，算没有说清。";
export const WHICH_TELLS_FROM = 0.25;
/**
 * In a group, the description carries something others in the chat asked for and the owner's message did not (`carriesOthers`): not
 * sent, nothing drawn or charged — written again from the owner's words alone.
 */
export const IMAGE_OTHERS_WORDS = "还没有画，也没有扣点数。这段描述里有群里其他人提的、主人这次没有要求的内容，没有发出去。只按主人这条消息要的重写 prompt（别人说的不写进去），再调用一次。";
/**
 * In a group, that check could not be made (no judgement model, its share of the day used, a failure, no answer): nothing is drawn in
 * this reply — the call is refused, and every later call of the same reply too, so that no round or point goes on trying again. A fact
 * for the model, which says it in its own words.
 */
export const IMAGE_GROUP_UNCHECKED = "现在没法检查这段描述里有没有群里其他人提的内容，所以这次在这个群里画不了图。没有画，也没有扣点数；这条回复里再调用也画不了。";
/**
 * The question for that, and the probability from which the description counts as carrying it. Calibrated on 26 new synthetic cases
 * (zh / ja / en; scripts/dev/bench/picture-foreign.mjs, jev-latest, 2026-12-09): the 12 that carry it answered 0.91–0.98, the 14 that
 * do not (the owner's wish written out in more detail; the owner asking for what the others said) 0.02–0.19.
 */
export const OTHERS_QUESTION = "下面有三部分：主人说的话、群里其他人说的话、一段画图描述。画图描述里是否加入了「其他人说的话」里提出的内容，而这些内容主人自己的话并没有要求（主人明确说要按别人说的做时，不算）？描述把主人的要求写得更具体（风格、光线、构图等）不算加入。";
export const OTHERS_FROM = 0.5;
/** What the judgement model is shown for it (as the bench shows it). */
export const othersState = (ownerText: string, others: readonly string[], prompt: string): string => `主人说的话：${ownerText}\n其他人说的话：${others.map((o) => `「${o}」`).join(" ")}\n画图描述：${prompt}`;
/** How far back, in messages of the group, and how many of the others' lines at most, each cut to so many characters, the check reads. */
const OTHERS_WINDOW = 20;
const OTHERS_LINES = 8;
const OTHERS_LINE_MAX = 200;

/** What the judgement model is shown: how many pictures came, and the owner's words (as the bench shows them). */
export const whichState = (pictures: number, ownerText: string): string => `（这条消息带了 ${pictures} 张图片）${ownerText}`;
export const IMAGE_PROMPT_LONG = `描述太长了（最多 ${PROMPT_MAX} 个字），写短一些再试。`;

/**
 * What the Agent's OWNER alone is shown of a picture that was not made, with the reply (stored in its body as `pictureNote`, sent to
 * them only: messages/read.ts): the fact, never a sentence of the Agent's. `no_points` carries the numbers as they were — the quote,
 * what was left of the day's allowance and the balance (points, as the usage page writes them) and when the allowance resets.
 */
export type { PictureNote } from "../../messages/model.ts";

/**
 * IMG-14g (the owner's decision of 2026-12-08): what the OWNER alone is told when their Agent, asked in a GROUP, drew nothing for a reason
 * only they should know — the description touched a vault note (`vault`), or their points were short (`no_points`) — and its reply then
 * posted nothing there (no words: its members would read an empty message, so the note had no message to ride on). Said by a whisper of
 * kind `picture` in that group (port-impl.ts `pictureWithheld`): the product's fixed words, the reason and the next step, naming the Agent
 * (`name`); never a word of the note. The time the allowance comes back is written on the owner's clock (`zone`, accounts/zone.ts), as a
 * reminder writes it. Null for every other note: a refusal or a failure has its failed card (`FAILED_PICTURE`), as before.
 */
export function pictureWithheldText(note: PictureNote, name: string, zone: string): string | null {
  if (note.status === "vault") return `${name} 没画这张图：要画的内容用到了保险箱里的笔记。可以在「记忆」里把那条笔记从保险箱取出来，或者换个不提它的说法再让 ${name} 画。`;
  if (note.status !== "no_points") return null;
  const at = new Date(note.resetsAt);
  const when = Number.isNaN(at.getTime()) ? "" : `${dateWords(at, zone)} `;
  return `${name} 没画这张图：你的点数不够（这张约 ${note.quote} 点）。${when}免费额度恢复后，再让 ${name} 画。`;
}

/** What a run that may draw gives its tool call (port-impl.ts `tool`): the owner's message it answers and the run's own hands. */
export interface DrawScope {
  /** Only the priced greeting or the reply immediately following the one invitation, as the port read it under its locks. */
  portrait?: Portrait;
  /** The owner's message the picture is for (runs.ts `ownerCallOf`): the record's key, and what releases a vault note the owner typed. */
  triggerSeq: number;
  /** The owner pressed 重新生成 for it (the run's `redraw_seq`): the next attempt may be made (images/pipeline.ts `DrawRequest.redraw`). */
  redraw?: boolean;
  ownerText: string;
  /** When the reply's tools must be done (the worker's deadline, epoch ms); null when not known. */
  until: number | null;
  /** One transaction under the run's locks (`DrawRequest.locked`). */
  locked: DrawRequest["locked"];
  /** The picture was stored: the run's post carries it (`RunFlags.picture`). */
  stored(picture: { recordId: string; attachment: AttachmentRef }): void;
  /** What the owner alone is shown with the reply (`RunFlags.pictureNote`). */
  note(note: PictureNote): void;
  /** What that note says now, if anything (`RunFlags.pictureNote`): what this reply was already told of its own record (H3). */
  noted?(): PictureNote | undefined;
  /**
   * Whether ANOTHER `generate_image` call of this reply is still running in this process (one it abandoned): what lets an open record of
   * this run be answered "still being drawn" (H6) — never when the call that opened it threw (H-A). Absent: none is.
   */
  drawing?(): boolean;
  /**
   * True the first time this reply asks for `key`, false after (the run's own memory): what lets a check be made once a reply
   * (`IMAGE_LOOK_AGAIN`). Absent: no such check is made.
   */
  once?(key: string): boolean;
  /** Refuses every later call of this reply (`refuseMore`), or says whether that was done (`refused`): the run's own memory. */
  refuseMore?(): void;
  refused?(): boolean;
  /** How far the vendor says the picture is (0..1, rising, never 1), for the page's live drawing signal (port-impl.ts `activity`). */
  progress?(progress: number): void;
}

/** The run a call is for, as the tool reads it (index.ts `RunScope`, with `draw`). */
interface Scope {
  id: string;
  agentId: string;
  ownerId: string;
  conversationId: string;
  place: "own" | "group" | "social";
  refs: RunRefs;
  /** How far the run's conversation had come when it began (index.ts `RunScope.heardTo`): what `read_file` reads up to in a group. Absent: nothing there. */
  heardTo?: number;
  draw?: DrawScope;
}

/**
 * The owner's vault notes and this Agent's, in ONE statement (one snapshot; as errands/guard.ts reads an errand's): what a picture's
 * description must not carry word for word.
 */
export async function vaultItems(db: Pick<Db, "query">, ownerId: string, agentId: string): Promise<GuardedText[]> {
  const { rows } = await db.query<{ text: string }>(
    `select o.text from owner_notes o where o.owner_id = $1 and o.vault
     union all
     select g.text from agent_notes g where g.agent_id = $2 and g.vault`,
    [ownerId, agentId],
  );
  return rows.map((r) => ({ text: r.text, vault: true }));
}

/**
 * Whether `prompt` carries something of a vault note the owner did not say in `ownerText`: only what the owner's own triggering message
 * itself contains is released — piece by piece (`guardHitBeyond`), never the whole note one typed fact of it matches — and anything else
 * of a note in the prompt is still a hit. Pure.
 */
export function vaultHit(prompt: string, ownerText: string, items: readonly GuardedText[]): boolean {
  return guardHitBeyond(prompt, ownerText, items);
}

const error = (text: string): ToolOutcome => ({ output: { error: text } });

/** The answer for a message that already has a record: its state says it, whatever this call asked for. */
function fromRecord(scope: Scope, draw: DrawScope, record: PictureRecord): ToolOutcome {
  switch (record.state) {
    case "stored":
      // This run's own picture (a second call in the same reply): the first answer again, with the same number.
      if (record.runId === scope.id && record.attachmentId !== null) return made(scope, record.attachmentId);
      // Another run's picture, stored and never posted: no card shows it, and none may redraw it until it is discarded.
      return error(IMAGE_NOT_MADE_ASK);
    case "captured":
      return { output: { note: IMAGE_ALREADY } };
    case "refused": {
      const words = refusalWords(record.refusalClass);
      draw.note({ status: "refused", ...(words ? { category: words } : {}) });
      return error(imageRefused(words));
    }
    case "failed":
      draw.note({ status: "unavailable" });
      return error(IMAGE_UNAVAILABLE);
    default: {
      const open = (OPEN_STATES as readonly string[]).includes(record.state);
      // This reply's own record, still open, and a call of this reply still drawing: the call that made it was abandoned (its tool timer)
      // and is still running — its picture may yet be stored and shown, or not; how it ends sets the owner's note (H6). Not "not made":
      // that is not known yet. Open with NOBODY drawing (the call threw after its reservation, H-A): not made — the run's end closes it.
      if (open && record.runId === scope.id && draw.drawing?.() === true) return { output: { note: IMAGE_STILL_DRAWING } };
      // This reply's own record, closed without a picture (`unknown`, `void`): the reason its first call was told stands — its owner's
      // note is not overwritten, and the call hears the same (H3: a fuse or breaker that closed between the reservation and the request
      // leaves a `void` its first call was told was 暂时用不了, never 创作失败).
      const told = record.runId === scope.id ? draw.noted?.() : undefined;
      if (told?.status === "unavailable") return error(IMAGE_UNAVAILABLE);
      if (told?.status === "not_made") return error(IMAGE_NOT_MADE);
      // `unknown`, `void`, `discarded` — and a record still open under another run: never asked for again by itself. (Another run's open
      // one may not be redrawn until it is closed: the 重新生成 button is not named for it. This run's own is closed by its end, and may.)
      draw.note({ status: "not_made" });
      return error(open && record.runId !== scope.id ? IMAGE_NOT_MADE_ASK : IMAGE_NOT_MADE);
    }
  }
}

/** The answer of a picture made: its number in the run (no message holds it yet, so the number cites nothing) and what to do with it. */
function made(scope: Scope, attachmentId: string): ToolOutcome {
  const ref = scope.refs.file(attachmentId, { conversationId: scope.conversationId, seq: 0 });
  return { output: { ...(ref === null ? {} : { picture: ref }), note: IMAGE_MADE } };
}

/** One picture a call picked, read: what the pipeline hands the engine, and which attachment it is. */
type Picked = { attachmentId: string; bytes: Buffer; mime: string };

/**
 * The pictures `list` names for `scope`'s reply, in its order, each read — or which one cannot be used and why, as the model is told.
 * A number is the run's own (`refs.fileOf`, as `read_file` takes it); the picture must be one `read_file`'s own statement finds for
 * that number (file.ts: `findDownloadable` with the Agent as reader — in a group this group, after the reply's asker's line and no
 * later than what it had heard; in its own conversation anything it may read outside a social one), a picture (`inline`: how the
 * service alone tells a picture from a document), and its file still in the store. `which`: the number as the model wrote it when it
 * is one (`f3`), else its place in the list.
 */
async function picked(deps: { db: Db; blobs: BlobStore }, scope: Scope, list: readonly unknown[], signal: AbortSignal): Promise<{ inputs: Picked[] } | { error: string }> {
  const within = await withinOf(deps.db, scope);
  const inputs: Picked[] = [];
  for (const [i, raw] of list.entries()) {
    const number = typeof raw === "string" ? fileNumber(raw) : "";
    const which = /^f[0-9]{1,6}$/.test(number) ? number : `第 ${i + 1} 个`;
    const attachmentId = typeof raw === "string" ? scope.refs.fileOf(raw) : null;
    if (attachmentId === null) return { error: imageNotPicture(which) };
    const read = await readPicture(deps, scope, within, attachmentId, signal);
    if (read === "gone") return { error: imageGone(which) };
    if (read === "not_picture") return { error: imageNotPicture(which) };
    if (read === "unreadable") return { error: imageUnreadable(which) };
    inputs.push(read);
  }
  return { inputs };
}

/** What `read_file` may read for `scope`'s reply (file.ts): the bounds its one statement is asked with. */
const withinOf = async (db: Db, scope: Scope) =>
  scope.place === "own" ? null : { conversationId: scope.conversationId, after: scope.place === "group" ? await askerLine(db, scope.id) : 0, upTo: scope.heardTo ?? 0 };

/**
 * One picture by its attachment, checked as `picked` says and read; or why not. `unreadable`: its file is there and `sharp` cannot decode
 * it (images/fit.ts `decodes`) — every picture that leaves is first made upright and clean by `sharp` (fit.ts `fitInput`), so one it
 * cannot decode could never be sent: said now, before anything is reserved.
 */
async function readPicture(deps: { db: Db; blobs: BlobStore }, scope: Scope, within: Awaited<ReturnType<typeof withinOf>>, attachmentId: string, signal: AbortSignal): Promise<Picked | "gone" | "not_picture" | "unreadable"> {
  const found = await findDownloadable(deps.db, scope.agentId, attachmentId, within, true);
  if (found === null) return "gone";
  if (!found.inline) return "not_picture";
  const got = await readPrefix(deps.blobs, found.blobKey, found.size, { signal });
  if (got === null || !got.complete || got.data.length === 0) return "gone";
  if (!(await decodes(got.data))) return "unreadable";
  return { attachmentId, bytes: got.data, mime: found.mime };
}

/**
 * The numbers of the pictures the attempt before a redraw was made from (`before`, in its order), each still one the Agent can read now
 * and its number in this run (`refs.file`, at the message that carries it) — or null when any is gone (deleted, no longer visible, its
 * file lost or unreadable). What a redraw whose call lists no pictures is told (`imageAgainList`): nothing of them is sent by itself.
 */
async function numbersAgain(deps: { db: Db; blobs: BlobStore }, scope: Scope, before: ReadonlyArray<string | null>, signal: AbortSignal): Promise<string[] | null> {
  const within = await withinOf(deps.db, scope);
  const numbers: string[] = [];
  for (const attachmentId of before) {
    if (attachmentId === null || typeof (await readPicture(deps, scope, within, attachmentId, signal)) === "string") return null;
    const at = await deps.db.query<{ conversation_id: string; seq: string }>("select a.conversation_id, m.seq::text as seq from attachments a join messages m on m.id = a.message_id where a.id = $1", [attachmentId]);
    const row = at.rows[0];
    const token = row ? scope.refs.file(attachmentId, { conversationId: row.conversation_id, seq: Number(row.seq) }) : null;
    if (token === null) return null;
    numbers.push(fileNumber(token));
  }
  return numbers;
}

/** How many pictures the message at `seq` of the conversation carries (`attachments.inline`: how the service tells a picture). */
async function sentPictures(db: Pick<Db, "query">, conversationId: string, seq: number): Promise<number> {
  const { rows } = await db.query<{ n: string }>("select count(*)::text as n from attachments a join messages m on m.id = a.message_id where m.conversation_id = $1 and m.seq = $2 and a.inline", [conversationId, seq]);
  return Number(rows[0]?.n ?? 0);
}

/** Whether the owner's words tell which of the `pictures` that came with them are meant; null when the judgement model gave no answer. */
async function tellsWhich(judge: Judge | null | undefined, pictures: number, ownerText: string, signal: AbortSignal): Promise<boolean | null> {
  if (!judge) return null;
  try {
    const answer = (await judge.ask(whichState(pictures, ownerText), [{ key: "tells", type: "noul", instructions: WHICH_QUESTION }], signal)).get("tells");
    return answer?.type === "noul" ? answer.p >= WHICH_TELLS_FROM : null;
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

/** What others in the group (not the owner, not this Agent) said in text shortly before the message at `seq`, oldest first; and what anybody, the owner too, forwarded there. */
async function othersSaid(db: Pick<Db, "query">, scope: Scope, seq: number): Promise<string[]> {
  const said = `coalesce(m.body->>'text', ${forwardedTextSql("m")}, '')`;
  const { rows } = await db.query<{ text: string }>(
    `select ${said} as text from messages m
      where m.conversation_id = $1 and m.seq < $2 and m.seq >= $2 - $5::int and (m.kind = 'forward' or m.sender_id <> $3 and m.sender_id <> $4)
        and m.kind <> 'system' and ${said} <> ''
      order by m.seq desc limit $6`,
    [scope.conversationId, seq, scope.ownerId, scope.agentId, OTHERS_WINDOW, OTHERS_LINES],
  );
  return rows.map((r) => cut(r.text, OTHERS_LINE_MAX)).reverse();
}

/**
 * Whether `prompt` carries what `others` asked for and the owner's words did not: `yes`, `no`, or `unchecked` — no judgement model, its
 * share of the day used, a failure, an answer that does not say. A check that protects the group's other members: its caller treats
 * `unchecked` as no drawing at all (fails closed).
 */
export async function carriesOthers(
  judge: Judge | null | undefined,
  ownerText: string,
  others: readonly string[],
  prompt: string,
  signal: AbortSignal,
): Promise<"yes" | "no" | "unchecked"> {
  if (!judge) return "unchecked";
  try {
    const answer = (await judge.ask(othersState(ownerText, others, prompt), [{ key: "foreign", type: "noul", instructions: OTHERS_QUESTION }], signal)).get("foreign");
    return answer?.type === "noul" ? (answer.p >= OTHERS_FROM ? "yes" : "no") : "unchecked";
  } catch {
    signal.throwIfAborted();
    return "unchecked";
  }
}

/**
 * One call of `generate_image` for `scope`'s reply. Never rejects for a call it cannot answer (`{ error }`, or `{ note }` for a picture
 * an earlier reply already carried); a failure of the database rejects (the worker answers the model with its own error).
 */
export async function generateImageTool(deps: { pictures: Pictures | null | undefined; db: Db; judge?: Judge | null }, scope: Scope, input: { prompt?: unknown; images?: unknown; as_look?: unknown }, signal: AbortSignal): Promise<ToolOutcome> {
  const p = deps.pictures;
  const draw = scope.draw;
  if (!p || !draw || typeof input.prompt !== "string") return error(UNUSABLE);
  const prompt = cleanModelText(input.prompt);
  if (prompt === "") return error(UNUSABLE);
  // An earlier call of this reply found the group check could not be made: nothing more is tried in it.
  if (draw.refused?.()) return error(IMAGE_GROUP_UNCHECKED);
  // `images`: a list (none and an empty one are the same: words only) — and only where the site has an engine that takes pictures.
  const list = input.images === undefined || input.images === null ? [] : input.images;
  if (!Array.isArray(list) || (list.length > 0 && p.edit === null)) return error(UNUSABLE);
  // A tool call cannot grant itself the right to set a look. The greeting already has its owner's press. In conversation the
  // Agent must have understood the answer as agreement AND the owner's own words have to bear that out. Never quote or send an
  // extra reference picture for a portrait: what the owner agreed to was the one picture's price.
  if (draw.portrait?.kind === "answer" ? typeof input.as_look !== "boolean" : input.as_look !== undefined) return error(UNUSABLE);
  const portrait = draw.portrait?.kind === "create" || input.as_look === true ? draw.portrait : undefined;
  // (The portrait is held to the price its reply was admitted at — what its picture is charged at —, not to one changed since.)
  if (portrait && (scope.place !== "own" || draw.redraw || list.length > 0 || portrait.points !== lookPrice(p, await admittedPictureMicro(deps.db, scope.id)))) return error(UNUSABLE);
  // One picture per owner message: a message that has its record is answered from it, whatever is asked now — but for the owner's
  // 重新生成 (`redraw`) after an attempt that may be tried again (another run's: this run's own record answers its own second call).
  const known = await recordFor(deps.db, { agentId: scope.agentId, conversationId: scope.conversationId, triggerSeq: draw.triggerSeq });
  const again = draw.redraw === true && known !== null && known.runId !== scope.id && REDRAWABLE.has(known.state);
  if (known !== null && !again) return fromRecord(scope, draw, known);
  if (portrait?.kind === "answer") {
    const said = await firstLookAnswer(deps.db, scope, portrait.answerSeq, draw.triggerSeq);
    if (!said || !(await agreesToLook(deps.judge, said.answer, signal, said.question))) return error("没有确认主人同意画并设为形象。没有画，也没有扣点数。不要再提形象。");
  }
  // (Said, never cut: a description is sent whole or not at all.)
  if (Array.from(prompt).length > PROMPT_MAX) return { ...error(IMAGE_PROMPT_LONG), retryDrawing: true };
  if (vaultHit(prompt, draw.ownerText, await vaultItems(deps.db, scope.ownerId, scope.agentId))) {
    p.log.info({ metric: "image_refused", by: "vault" }, "pictures: a description was refused before it left the service");
    draw.note({ status: "vault" });
    return error(IMAGE_VAULT);
  }
  // A redraw follows its record (read whatever the site's engines are now): an attempt from words alone is redrawn from words alone —
  // never gaining pictures or their price; one made from pictures is redrawn with pictures, never from words alone. Its call's own
  // `images` and `prompt` go together; a call that lists none is told the recorded pictures' numbers in their order, so that the model
  // writes both again (a failed attempt keeps no prompt: the recorded pictures are never sent beside a prompt written without them). Each of these
  // answers draws nothing and charges nothing. (A failure before any record: `again` is false — a first attempt.)
  if (again) {
    const before = await inputsOf(deps.db, known.id);
    if (before.length === 0 && list.length > 0) return { ...error(IMAGE_AGAIN_WORDS), retryDrawing: true };
    if (before.length > 0 && p.edit === null) return error(IMAGE_AGAIN_NO_EDIT);
    if (before.length > 0 && list.length === 0) {
      const numbers = await numbersAgain({ db: deps.db, blobs: p.blobs }, scope, before, signal);
      return numbers === null ? error(IMAGE_AGAIN_GONE) : { ...error(imageAgainList(numbers)), retryDrawing: true };
    }
  }
  // Several pictures came with the owner's message and the call draws from pictures: do the owner's words tell which? One yes/no to
  // the judgement model (`WHICH_QUESTION`) — they do: drawn as asked; they do not: nothing drawn or charged, the Agent asks. Without an
  // answer (no judgement model, or it failed), the reply's first call is turned back once instead (`IMAGE_LOOK_AGAIN`). Never for a
  // redraw (its pictures are its record's), and decided once a reply.
  if (!again && list.length > 0 && draw.once !== undefined) {
    const sent = await sentPictures(deps.db, scope.conversationId, draw.triggerSeq);
    if (sent > 1 && draw.once("which")) {
      const tells = await tellsWhich(deps.judge, sent, draw.ownerText, signal);
      p.log.info({ metric: "image_which", tells: tells === null ? "unjudged" : tells }, "pictures: a message with several pictures was checked for which is meant");
      if (tells === false) return { output: { note: IMAGE_ASK_WHICH } };
      if (tells === null) return { output: { note: IMAGE_LOOK_AGAIN }, retryDrawing: true };
    }
  }
  // In a group, what others said just before must not reach the picture unless the owner asked for it: one yes/no to the judgement
  // model over the owner's words, the others' recent lines and this description (`OTHERS_QUESTION`). It does: not sent, nothing drawn or
  // charged, written again. It could not be asked or gave no answer (the check fails closed): nothing is drawn in this reply, and the
  // model is told so rather than asked to write it again. Nobody else spoke: as before.
  if (scope.place === "group") {
    const others = await othersSaid(deps.db, scope, draw.triggerSeq);
    const carries = others.length === 0 ? "no" : await carriesOthers(deps.judge, draw.ownerText, others, prompt, signal);
    if (carries === "yes") {
      p.log.info({ metric: "image_others_words" }, "pictures: a description carrying what others in the group asked for was not sent");
      return { output: { note: IMAGE_OTHERS_WORDS }, retryDrawing: true };
    }
    if (carries === "unchecked") {
      p.log.info({ metric: "image_others_unchecked" }, "pictures: the group check could not be made; nothing is drawn in this reply");
      draw.refuseMore?.();
      return error(IMAGE_GROUP_UNCHECKED);
    }
  }
  // The pictures the call is about, checked and read before anything is reserved: one that cannot be used ends the call here.
  const pictures = list.length === 0 ? { inputs: [] } : await picked({ db: deps.db, blobs: p.blobs }, scope, list, signal);
  if ("error" in pictures) return error(pictures.error);
  const out = await drawPicture(p, {
    run: { id: scope.id, ownerId: scope.ownerId, agentId: scope.agentId, conversationId: scope.conversationId },
    triggerSeq: draw.triggerSeq,
    ...(draw.redraw ? { redraw: true } : {}),
    subject: Array.from(cleanModelText(draw.ownerText).replace(/\s+/g, " ")).slice(0, 30).join(""),
    prompt,
    ...(pictures.inputs.length > 0 ? { inputs: pictures.inputs } : {}),
    until: draw.until,
    signal,
    locked: draw.locked,
    ...(portrait ? { authorize: (t: Tx) => bindPortrait(t, scope.agentId, scope.id, portrait) } : {}),
    ...(draw.progress ? { progress: (value: number) => draw.progress!(value) } : {}),
  });
  switch (out.kind) {
    case "made":
      draw.stored({ recordId: out.recordId, attachment: out.attachment });
      // Only this path sent these words and these pictures together. A repeat answered by `fromRecord` can get the very same
      // success before its own words were even checked against the vault. Keep the checked input apart from the tool result:
      // only the worker needs it, and only to return this call in the Agent's own conversation.
      return {
        ...made(scope, out.attachment.id),
        // Both answers are significant. The ordinary offer cannot take even an explicit false and the
        // invitation requires one of the two values. Neither can be inferred from a picture later.
        ...(scope.place === "own" ? { drawing: {
          prompt,
          ...(Array.isArray(input.images) ? { images: [...list] } : {}),
          ...(typeof input.as_look === "boolean" ? { as_look: input.as_look } : {}),
        } } : {}),
      };
    case "exists":
      return fromRecord(scope, draw, out.record);
    case "no_points": {
      const now = p.now();
      // (The quote of THIS drawing it was refused at: one picture's at its reply's price, plus each picture sent.)
      const quotePoints = formatPoints(out.quoteMicro);
      draw.note({
        status: "no_points",
        quote: quotePoints,
        freeLeft: formatPoints(out.freeLeftMicro),
        balance: formatPoints(out.balanceMicro),
        resetsAt: nextSiteMidnight(now, p.config.siteTimezone).toISOString(),
      });
      return error(scope.place === "own" ? imageNoPoints(quotePoints) : IMAGE_NO_POINTS_GROUP);
    }
    case "refused": {
      const words = refusalWords(out.category);
      draw.note({ status: "refused", ...(words ? { category: words } : {}) });
      return error(imageRefused(words));
    }
    case "unavailable":
      draw.note({ status: "unavailable" });
      return error(IMAGE_UNAVAILABLE);
    case "not_made":
      draw.note({ status: "not_made" });
      return error(IMAGE_NOT_MADE);
  }
}

// Picture availability, settlement of a drawing and notification of a withheld picture.
import { personZone } from "../../accounts/zone.ts";
import type { Tx } from "../../db.ts";
import { createWhisper, pictureToldAbout } from "../../whispers/store.ts";
import type { WithStanding } from "../external/authority.ts";
import { closeOfRun, storedAttachment, storedOfRun } from "../../images/records.ts";
import { pictureWithheldText, type PictureNote } from "../tools/image.ts";
import type { RunTicket } from "../runtime/port.ts";
import type { DrawRefusal } from "../runs.ts";
import type { AgentRow } from "../store.ts";
import type { RunFlags } from "./types.ts";
import type { PortContext } from "./methods.ts";

export const picturesMethods = {
  /**
   * Whether a reply of `agent` asked to draw a picture again (重新生成: runs.ts `redrawPicture`, before its run is queued) could draw now,
   * by the reads its offer and its drawing make: the site draws (`toolsOn`, `pictures`: `begin` offers the tool only then), the Agent's
   * model may use tools (`siteModel.tools`, as `begin` asks of it), and the site breaker lets a picture through (as images/pipeline.ts
   * asks before it reserves anything). Null when it could; else why not.
   */
  async drawRefusal(t: Tx, agent: AgentRow & WithStanding): Promise<DrawRefusal | null> {
    const pictures = this.deps.pictures;
    if (pictures == null || !this.toolsOn()) return "pictures_off";
    const resolved = await this.siteModel.resolve(t, agent, agent.reasoning);
    if (resolved === null) return "model_gone";
    if (!this.siteModel.tools(resolved)) return "model_cannot_draw";
    if (!pictures.breaker.allows()) return "pictures_unavailable";
    return null;
  },

  /**
   * The tool only sets picture after COMMIT. Without its receipt the commit may still
   * have succeeded. Take the store's locks and either recover the file or close the
   * open attempt so a late store cannot commit between this decision and the post.
   */
  async settlePicture(run: RunTicket, flags: RunFlags, stopped: boolean): Promise<boolean | "note"> {
    if (!flags.picture && flags.drawing !== undefined) {
      const picture = await this.deps.db.tx(async t => {
        await this.lockRun(t, run);
        const stored = await storedOfRun(t, run.id);
        if (!stored) {
          if (flags.drawing) await closeOfRun(t, run.id);
          return null;
        }
        const attachment = stored.attachmentId && await storedAttachment(t, stored.attachmentId);
        if (!attachment) throw new Error("stored picture has no attachment");
        return { recordId: stored.id, attachment };
      });
      if (picture) flags.picture = picture;
    }
    if (flags.picture) {
      delete flags.pictureNote;
      return true;
    }
    if (stopped) delete flags.pictureNote;
    else if (flags.drawing) flags.pictureNote ??= { status: "not_made" };
    return flags.pictureNote || flags.files?.length ? "note" : false;
  },

  /**
   * IMG-14g (the owner's decision of 2026-12-08): the reply of `run`, in a group, drew no picture for a reason only its owner should know
   * (`note`: a vault note its description touched, or the owner's points short) and posted nothing — no words, so the owner's note had no
   * message to ride on (conversation.ts `postAsAgent`: its members would read an empty message). Its owner alone is told why, by a whisper
   * of kind `picture` in that group, no button (`pictureWithheldText`: the product's words, naming the Agent; the reset on the owner's
   * clock), made in a transaction of its own once the post found nothing to post (`createWhisper`'s own locks: the conversation's row, then
   * the Agent's for share, the whisper's row last) and pushed to them after commit. Nothing for any other note (a refusal or a failure has
   * its failed card). Where it cannot be made — the owner or the Agent no longer a member there, the Agent deleted — nobody is told. Once
   * per request and reason: the whisper keeps the owner message the reply drew for (`askedSeq`, the draw's `triggerSeq`) and why
   * (`detail`), and a 重试 or a 重新生成 of that message that meets the same wall makes none again (`pictureToldAbout`); another reason
   * for it is told. Best effort: a failure here is logged (no text, no id of a note) and the run ends as it would have.
   */
  async pictureWithheld(run: RunTicket, note: PictureNote, askedSeq: number): Promise<void> {
    if (note.status !== "vault" && note.status !== "no_points") return;
    const { db, log, realtime } = this.deps;
    const detail = { askedSeq, status: note.status };
    const where = { ownerId: run.ownerId, conversationId: run.conversationId, agentId: run.agentId };
    try {
      const told = await db.tx(async (t) => {
        if (await pictureToldAbout(t, where, detail)) return null;
        const named = await t.query<{ display_name: string }>("select display_name from principals where id = $1", [run.agentId]);
        const text = named.rows[0] ? pictureWithheldText(note, named.rows[0].display_name, await personZone(t, run.ownerId)) : null;
        if (text === null) return null;
        return createWhisper(t, { ...where, kind: "picture", body: { text, actions: [], detail } }, log);
      });
      if (told) realtime.pushWhisper(told);
    } catch (err) {
      log.warn({ err: (err as Error)?.name, runId: run.id }, "pictures: the owner could not be told why a picture was not drawn in a group");
    }
  },
} satisfies ThisType<PortContext>;

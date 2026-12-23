import type { Queryable } from "../db.ts";
import { NO_GROUP_TITLE, NO_NOTES, type PromptNote, type PromptNotes } from "../agents/runtime/prompt.ts";
import { mannersSql, type MannerAt } from "./manners.ts";
import { listHearsay, notesFor, type NoteKind } from "./store.ts";
import { coveredIdsSql } from "./permits.ts";
import { listRoomVersioned, listRoomWith } from "./write.ts";

/**
 * What a group the Agent's owner is no longer a member of is called in the passage: after leaving, the group's title is
 * not read again (renames after the owner left are not theirs to learn). Lines written while they were a member — a memory
 * notice's — keep the title they were written with (the controller's ruling, Task R fix round 1).
 */
export const LEFT_GROUP_TITLE = "一个已离开的群";

/**
 * Where a run's notes are read for: the owner's own conversation with the Agent, a group, or a social conversation (whoever the
 * reply speaks to: ring 1b, option A, makes no distinction between people). A group's comes with the reply's asker's line
 * (agents/context.ts `askerLine`; 0 when nothing bounds it) and the Agent's current stay there (its joining: `notesFor` `stay`),
 * which `notesFor` keeps to. Only the owner's own place can ask for how they like to be spoken to (`manners`, memory/manners.ts): the
 * other two have no word for it. `to`: the person a social conversation's reply is for, whom the owner may have allowed to be told something
 * (permits.ts) — the one who writes there, or whose Agent asks; null when it is nobody the owner could have named (another Agent for itself).
 */
export type NotesPlace =
  | { place: "own"; manners?: MannerAt | null }
  | { place: "group"; conversationId: string; line: number; stay?: { joinedSeq: number; joinedAt: Date } }
  | { place: "social"; to: string | null };

/** A note a reply was shown: its kind, its id, and the version shown (the note's `updated_at` in `exactTs` form, memory/write.ts:30, compared in SQL only). */
export interface ShownNote {
  kind: NoteKind;
  id: string;
  version: string;
}

/** A note of a social reply's passage with the reference that records it as shown. */
export interface SocialNote extends PromptNote {
  ref: ShownNote;
}

type NotesAgent = { id: string; ownerId: string; memory: boolean; sharedNotes: boolean };

/**
 * What a social reply is shown of its Agent's memory (ring 1b, option A: the vault, exactly as in a group): nothing when its memory
 * is off; the notes about its owner (when it uses the shared ones) and its own that are not in the vault, and of the vault only what the
 * owner allowed `to` to be told (permits.ts; `allowed`: the passage says so of it) — no other, not even one that began in this very
 * conversation (a group's origin exception is not a social reply's), and never hearsay. Each note
 * carries its reference at the version read (`exactTs`, in the same read as its text), so that what `fitNotes` keeps can be recorded
 * on the run. Read once, at the run's start, as a group's are: no check after.
 */
async function socialNotes(q: Queryable, agent: NotesAgent, to: string | null): Promise<PromptNotes> {
  if (!agent.memory) return NO_NOTES;
  const shown = (entries: Awaited<ReturnType<typeof listRoomVersioned>>, allowed: ReadonlySet<string> = new Set()): SocialNote[] =>
    entries
      .filter((e) => !e.note.vault || allowed.has(e.note.id))
      .map((e) => ({ ...e.note, ref: { kind: e.note.kind, id: e.note.id, version: e.version }, ...(e.note.vault ? { allowed: true as const } : {}) }));
  // In sequence: `q` is one transaction client, which runs one query at a time.
  let owner: SocialNote[] = [];
  if (agent.sharedNotes) {
    const { notes, value } = await listRoomWith(q, { kind: "owner", ownerId: agent.ownerId }, coveredIdsSql("$1", "$2::uuid"), [to]);
    owner = shown(notes, new Set(value as string[]));
  }
  return { owner, self: shown(await listRoomVersioned(q, { kind: "self", agentId: agent.id })), hearsay: [] };
}

/**
 * What a reply in the owner's OWN conversation with the Agent is shown of its notes (`notesFor`'s rule for that place: everything —
 * nothing with memory off, none about the owner when it does not use the shared ones), each note with its reference at the version read
 * (`exactTs`, in the same read as its text), as a social reply's are: what `fitNotes` keeps of the NEW ones can then be recorded on the
 * run (agents/port-impl.ts; 越用越懂你 T0.2). The texts given to the model are exactly `notesFor`'s.
 *
 * With `manners` (`MEMORY.learn.manner` "on") the read of the Agent's own room also returns how the owner likes to be spoken to: a column
 * of a statement that is made anyway (`mannersSql`), never a statement more. This is the one place it is read for a model.
 */
async function ownRoomNotes(q: Queryable, agent: NotesAgent, manners: MannerAt | null): Promise<{ owner: SocialNote[]; self: SocialNote[]; manners?: string[] }> {
  if (!agent.memory) return { owner: [], self: [] };
  const withRef = (entries: Awaited<ReturnType<typeof listRoomVersioned>>): SocialNote[] =>
    entries.map((e) => ({ ...e.note, ref: { kind: e.note.kind, id: e.note.id, version: e.version } }));
  // In sequence: `q` is one transaction client, which runs one query at a time.
  const owner = agent.sharedNotes ? withRef(await listRoomVersioned(q, { kind: "owner", ownerId: agent.ownerId })) : [];
  const room = { kind: "self", agentId: agent.id } as const;
  if (manners === null) return { owner, self: withRef(await listRoomVersioned(q, room)) };
  const { notes, value } = await listRoomWith(q, room, mannersSql("$1", manners));
  return { owner, self: withRef(notes), manners: value as string[] };
}

/**
 * What the owner's desk session with the Agent is given of its memory (agents/external/chat.ts `/chat/self`; docs/design/2026-12-12-dsh-
 * native-session.md §How 1): the owner's own place's two rooms exactly as a reply there is given them (`ownRoomNotes`: nothing with memory
 * off, none about the owner when it does not use the shared ones, the locked ones included — it is the owner's own chat), and NEVER the
 * room 听说的: a heard thing is nobody's word to the owner, and the session it goes to has the computer's tools. A heard thing the owner
 * confirmed is an owner note already: the owner's confirmation is the boundary. How the owner likes to be spoken to (`manners`) comes
 * along as it does for a reply there: it is the same Agent speaking to the same person.
 */
export async function loadOwnRooms(q: Queryable, agent: NotesAgent, manners: MannerAt | null): Promise<PromptNotes> {
  return { ...(await ownRoomNotes(q, agent, manners)), hearsay: [] };
}

/**
 * The references of the notes among `notes` (what `fitNotes` kept of a passage) that are new at `now`: written or last changed within
 * `freshDays` days. What a reply of the owner's own conversation records (`agent_runs.shown_notes`): only the new ones, so the row
 * stays small, and only they can later be marked used — those of them that were LEARNED then, not merely touched, which is asked once a
 * review and not at every reply (memory/used.ts `usable`).
 */
export function freshRefs(notes: Pick<PromptNotes, "owner" | "self">, now: Date, freshDays: number): ShownNote[] {
  const since = now.getTime() - freshDays * 86_400_000;
  return [...notes.owner, ...notes.self].flatMap((n) => {
    const note = n as Partial<SocialNote> & { createdAt?: Date };
    if (note.ref === undefined) return [];
    return Math.max(n.updatedAt.getTime(), note.createdAt?.getTime() ?? 0) > since ? [note.ref] : [];
  });
}

/**
 * What a run is given of its Agent's memory (`notesFor`'s answer, rule for rule), with each piece of hearsay carrying
 * the title of the group it was said in — read here for just the conversations `notesFor` returned, and only while the
 * Agent's owner is a current member there (else `LEFT_GROUP_TITLE`); a group that has no title is
 * `某个群`. `notesPassage` (agents/runtime/prompt.ts) turns the result into text.
 *
 * A social conversation is shown what `socialNotes` says. Every place only reads, and takes any `Queryable` (a run reads in its own
 * transaction; memory/routes.ts's measure reads on `db`).
 */
export async function loadNotes(q: Queryable, agent: NotesAgent, where: NotesPlace): Promise<PromptNotes> {
  if (where.place === "social") return socialNotes(q, agent, where.to);
  // The owner's own conversation: the two rooms whole, each note with its version (`ownRoomNotes`), and all it heard, as `notesFor` says.
  const found =
    where.place === "group"
      ? await notesFor(q, agent, { conversationId: where.conversationId, group: true, line: where.line, stay: where.stay })
      : { ...(await ownRoomNotes(q, agent, where.manners ?? null)), hearsay: agent.memory ? await listHearsay(q, agent.id) : [] };
  const ids = [...new Set(found.hearsay.map((h) => h.conversationId))];
  const titles = new Map<string, string>();
  if (ids.length > 0) {
    const { rows } = await q.query<{ id: string; title: string | null; member: boolean }>(
      `select c.id, c.title, exists (select 1 from memberships m where m.conversation_id = c.id and m.principal_id = $2 and m.left_seq is null) as member
         from conversations c where c.id = any($1::uuid[])`,
      [ids, agent.ownerId],
    );
    for (const r of rows) {
      if (!r.member) titles.set(r.id, LEFT_GROUP_TITLE);
      else if (r.title !== null && r.title !== "") titles.set(r.id, r.title);
    }
  }
  return { ...found, hearsay: found.hearsay.map((h) => ({ ...h, group: titles.get(h.conversationId) ?? NO_GROUP_TITLE })) };
}

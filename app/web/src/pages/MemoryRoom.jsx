// A room of the memory palace: 关于我 (what my Agents know about me, shared; on the Settings page) and an Agent's own notes
// (on its page) are the same component. Its open entries come first, then the vault block, set apart: what is in the vault
// is given to the model only in my own conversation with the Agent, and in the group a note began in. Each row saves itself (as AgentAppellations' rows do): nothing here has a
// 保存 for the room as a whole.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { ROOM_FULL, roomCountFullText } from "../data/errorTexts.js";
import { storedWeight, weight } from "../data/memoryWeight.js";
import { useStore } from "../data/store.jsx";
import { formatAt } from "../data/viewmodel.js";
import { Lock, Pencil, Trash2 } from "../icons.js";
import { Btn, IconBtn, Tag } from "../ui/primitives.jsx";
import { useConfirmClick } from "../ui/useConfirmClick.js";
import { useRowWrite } from "./useAction.js";

/** `已用 N%` of a room: rounded, never above 100. */
export const usedPercent = (used, limit) => (limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 100);

/**
 * Under the vault's heading: where its notes are used — only in my own conversation with the Agent (`name`; 关于我, shared by all my
 * Agents: 「Agent」), and still in the group a note began in (memory/store.ts `notesFor`); while some are marked (`marked`), that the
 * person I allowed is told those too.
 */
export const vaultScope = (name, marked = false) =>
  `保险箱里的记忆只在你和${name ?? " Agent "}单独聊时用；一条记忆最初产生的那个群里仍会用到。${marked ? "标着“可以告诉”的，那个人来问时也会说。" : ""}`;

/** What I call a friend: the name I gave them, else their own. */
const calledOf = (person) => person.remark ?? person.displayName;

/** From this many mentions a note is 常提起 (the service counts every time it was said again). */
const OFTEN = 3;

/** `{date} · {source}`: where an entry was learned. A note made of words from more than one place (a merge, a rewrite, an edit) is `mixed`; one whose origin was deleted is manual, not the owner's. */
function sourceLine(note, agentName) {
  const { kind, title } = note.source;
  let source;
  if (kind === "agent") source = `和${title ?? agentName ?? "Agent"}的对话`;
  else if (kind === "group") source = title ?? "一个已离开的群";
  else if (kind === "mixed") source = "多处整理而成";
  else source = note.origin === "owner" ? "手动添加" : "来源已删除";
  return `${formatAt(Date.parse(note.createdAt), Date.now())} · ${source}`;
}

/**
 * A room as the service holds it (`GET`), read when the page opens, again after every write (`reload`, which keeps
 * what is shown meanwhile and says whether it got the room), and, for 关于我, when the service says that whom I let be told of
 * something changed (`state.memoryNews`: which notes a permission reaches is decided a moment after the note is written).
 * `agentId` null is 关于我. `failure` is the sentence of the last read that failed; `stale` says the last read failed (a page with a room shows `StaleLine`, one without shows `failure`).
 * `capLeft(n)` takes the room's remaining characters from a refusal ("room_full") at once.
 */
export function useMemoryRoom(agentId = null) {
  const { actions, state } = useStore();
  const news = agentId === null ? state.memoryNews : 0;
  const [room, setRoom] = useState(null);
  const [failure, setFailure] = useState("");
  const [stale, setStale] = useState(false);
  const alive = useRef(true);
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const mine = ++latest.current;
    const res = await actions.loadMemoryRoom(agentId);
    if (!alive.current || mine !== latest.current) return true;
    if (res.ok && res.value) {
      setRoom(res.value);
      setFailure("");
      setStale(false);
      return true;
    }
    setFailure(res.ok ? "读取失败了，请稍后再试。" : res.text);
    setStale(true);
    return false;
  }, [actions, agentId]);
  const capLeft = useCallback((left) => setRoom((r) => (r ? { ...r, used: Math.max(0, r.limit - left) } : r)), []);
  useEffect(() => {
    alive.current = true;
    reload();
    return () => {
      alive.current = false;
    };
  }, [reload, news]);
  return { room, failure, stale, reload, capLeft };
}

/**
 * The writes of one row (`useRowWrite`) with what the rooms do after them: the room is read again (the row stays locked
 * meanwhile), a note gone elsewhere is read again, and a full room's remaining characters are taken at once.
 */
export function useNoteWrite(memory) {
  const row = useRef(null);
  const write = useRowWrite({
    after: memory.reload,
    refused: (refusal) => {
      const { code, left, count } = refusal.error ?? {};
      if (code === "not_found") memory.reload();
      if (code === "room_full" && Number.isFinite(left)) memory.capLeft(left);
      // The room is out of room for notes, not for weight: say how many it takes (`left` may still be plenty).
      if (code === "room_full" && count === true) row.current?.(roomCountFullText(memory.room?.maxNotes));
    },
  });
  row.current = write.setError;
  return write;
}

/** Where the focus goes once the room has been read again: `set(find)` where `find()` gives the element; `set(null)` forgets it. */
export function useRefocus(room) {
  const next = useRef(null);
  useEffect(() => {
    const find = next.current;
    if (!find) return;
    next.current = null;
    find()?.focus();
  }, [room]);
  return (find) => {
    next.current = find;
  };
}

/** The first action of the row of `item` in `container`, or what `fallback` gives. */
export const firstActionOf = (container, item, fallback) => () =>
  (item && container.current?.querySelector(`[data-memory-id="${item.id}"] .memory-actions button:not(:disabled)`)) || fallback?.() || null;

/** The row to look at once `item` has left `list`: the next one, else the one before. */
export const neighbourOf = (list, item) => list[list.indexOf(item) + 1] ?? list[list.indexOf(item) - 1] ?? null;

/** Said under a room when a change was saved but the room could not be read again. */
export function StaleLine({ memory }) {
  if (!memory.stale) return null;
  return (
    <p className="muted memory-stale">
      刚才的改动已保存，但列表没刷新出来。 <Btn small onClick={memory.reload}>重试</Btn>
    </p>
  );
}

/**
 * 删除 in two steps, in place: the button turns into 确定删除？ (a second click deletes); it turns back by itself after four
 * seconds, on blur and on Escape. `icon` shows the trash can while idle, otherwise the word.
 */
export function DeleteButton({ onDelete, disabled, describedBy, icon = false }) {
  const { sure, handlers } = useConfirmClick(onDelete);
  const common = { type: "button", disabled, "aria-describedby": describedBy, ...handlers };
  if (sure) {
    return (
      <button {...common} className="btn btn-danger btn-sm" aria-label="确定删除">
        确定删除？
      </button>
    );
  }
  return icon ? (
    <button {...common} className="icon-btn" aria-label="删除" title="删除">
      <Trash2 size={16} aria-hidden="true" />
    </button>
  ) : (
    <button {...common} className="btn btn-ghost btn-sm">
      删除
    </button>
  );
}

/** Whether a text needs more of the room than is left (`left`, in weight, as the service counts it). No number is shown: a count of characters would be wrong for mixed text. */
const tooLong = (text, left) => storedWeight(text) > left;
const TOO_LONG = "这条太长了，这个房间装不下。";

/** The add row at the top of a room: a box, 放进保险箱 (the note is made in the vault, as a lock of the owner) and 添加; what was typed stays when the service refuses it. */
function AddRow({ agentId, left, full, memory, inputRef }) {
  const { actions } = useStore();
  const { pending, error, write } = useNoteWrite(memory);
  const [text, setText] = useState("");
  const [vault, setVault] = useState(false);
  const typed = text.trim();
  const over = typed !== "" && (full || tooLong(typed, left));
  const submit = async (event) => {
    event.preventDefault();
    if (!typed || over || pending) return;
    if (await write(() => actions.addMemoryNote(agentId, vault ? { text: typed, vault: true } : { text: typed }))) {
      setText("");
      setVault(false);
    }
  };
  return (
    <form className="memory-add" onSubmit={submit}>
      <div className="memory-add-line">
        <input ref={inputRef} aria-label="新的笔记" value={text} onChange={(e) => setText(e.target.value)} placeholder="手动加一条" autoComplete="off" readOnly={pending} />
        <label className="memory-add-vault">
          <input type="checkbox" checked={vault} onChange={(e) => setVault(e.target.checked)} disabled={pending} />
          <span>放进保险箱</span>
        </label>
        <Btn type="submit" small variant="primary" disabled={pending || !typed || over}>添加</Btn>
      </div>
      {over && <p className="field-msg">{full ? ROOM_FULL : TOO_LONG}</p>}
      {error && <p className="field-msg" role="alert">{error}</p>}
    </form>
  );
}

/** One entry: its text (or the box it is edited in), the source line, and its actions. In the vault the lock is 取出. */
function NoteRow({ agentId, agentName, note, told, left, memory, leaving }) {
  const { actions } = useStore();
  const { pending, error, write } = useNoteWrite(memory);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(note.text);
  const editButton = useRef(null);
  const returnFocus = useRef(false);
  const typed = text.trim();
  const textId = `memory-text-${note.id}`;
  // Its own weight is the room it may use again.
  const over = tooLong(typed, left + weight(note.text));

  // Back from the box: the focus is on this row's 编辑 again.
  useEffect(() => {
    if (!editing && returnFocus.current) {
      returnFocus.current = false;
      editButton.current?.focus();
    }
  }, [editing]);
  const closeEdit = () => {
    returnFocus.current = true;
    setEditing(false);
  };
  const open = () => {
    setText(note.text);
    setEditing(true);
  };
  const save = async (event) => {
    event.preventDefault();
    if (!typed || over || pending) return;
    if (typed === note.text) return closeEdit();
    if (await write(() => actions.patchMemoryNote(agentId, note.id, { text: typed }))) closeEdit();
  };
  /** A write that takes the row out of its list: the focus goes to its neighbour once the room is read again. */
  const leave = async (call) => {
    leaving(note);
    if (!(await write(call))) leaving(null);
  };

  return (
    <li className="memory-row" data-memory-id={note.id}>
      <div className="memory-body">
        {editing ? (
          <form id={`edit-${note.id}`} onSubmit={save}>
            <input aria-label="编辑这条笔记" value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" readOnly={pending} autoFocus />
          </form>
        ) : (
          <p className="memory-text" id={textId}>{note.text}</p>
        )}
        <p className="memory-source muted">
          {sourceLine(note, agentName)}
          {note.strength >= OFTEN && <Tag tone="muted">常提起</Tag>}
          {note.vault && note.unsure && <Tag tone="muted">拿不准，先锁上了</Tag>}
          {told && <Tag tone="muted">可以告诉 {told}</Tag>}
        </p>
        {editing && over && <p className="field-msg">{TOO_LONG}</p>}
        {error && <p className="field-msg" role="alert">{error}</p>}
      </div>
      <div className="memory-actions">
        {editing ? (
          <>
            <Btn small variant="primary" type="submit" form={`edit-${note.id}`} disabled={pending || !typed || over}>保存</Btn>
            <Btn small disabled={pending} onClick={closeEdit}>取消</Btn>
          </>
        ) : (
          <>
            {note.vault ? (
              <Btn small disabled={pending} aria-describedby={textId} onClick={() => leave(() => actions.patchMemoryNote(agentId, note.id, { vault: false }))}>取出</Btn>
            ) : (
              <IconBtn label="放进保险箱" disabled={pending} aria-describedby={textId} onClick={() => leave(() => actions.patchMemoryNote(agentId, note.id, { vault: true }))}>
                <Lock size={16} aria-hidden="true" />
              </IconBtn>
            )}
            <IconBtn ref={editButton} label="编辑" disabled={pending} aria-describedby={textId} onClick={open}>
              <Pencil size={16} aria-hidden="true" />
            </IconBtn>
            <DeleteButton icon disabled={pending} describedBy={textId} onDelete={() => leave(() => actions.deleteMemoryNote(agentId, note.id))} />
          </>
        )}
      </div>
    </li>
  );
}

/** One thing I allowed a friend to be told, and under it the words I said it in; 删除 takes it back. */
function PermitRow({ permit, memory, leaving }) {
  const { actions } = useStore();
  const { pending, error, write } = useNoteWrite(memory);
  const textId = `memory-text-${permit.id}`;
  const remove = async () => {
    leaving(permit);
    if (!(await write(() => actions.deleteMemoryPermit(permit.id)))) leaving(null);
  };
  return (
    <li className="memory-row" data-memory-id={permit.id}>
      <div className="memory-body">
        <p className="memory-text" id={textId}>{calledOf(permit.person)}：{permit.matter}</p>
        <p className="memory-said muted">你说的是：{permit.words}</p>
        <p className="memory-source muted">
          @{permit.person.handle} · {formatAt(Date.parse(permit.createdAt), Date.now())}
        </p>
        {error && <p className="field-msg" role="alert">{error}</p>}
      </div>
      <div className="memory-actions">
        <DeleteButton icon disabled={pending} describedBy={textId} onDelete={remove} />
      </div>
    </li>
  );
}

/**
 * One room. `agentId` null is 关于我 (shared by all my Agents); an Agent's id is its own notes. `memory` is
 * `useMemoryRoom`'s answer (the Agent's page reads both its rooms in one request); its room must be there.
 */
export function MemoryRoom({ agentId = null, agentName, title, helper, memory }) {
  const { room } = memory;
  const section = useRef(null);
  const addBox = useRef(null);
  const refocus = useRefocus(room);
  const left = room.limit - room.used;
  const open = room.notes.filter((n) => !n.vault);
  const vault = room.notes.filter((n) => n.vault);
  const leaving = (note) =>
    refocus(note ? firstActionOf(section, neighbourOf(note.vault ? vault : open, note), () => addBox.current) : null);
  // Whom each note may be told to, by the name I know them by: only a note in the vault says so, everyone may be told of the others.
  const people = new Map(room.permits.map((p) => [p.person.id, calledOf(p.person)]));
  const toldOf = (note) => (note.vault && Array.isArray(note.toldTo) ? note.toldTo.filter((id) => people.has(id)).map((id) => people.get(id)).join("、") : "");
  const leavingPermit = (permit) => refocus(permit ? firstActionOf(section, neighbourOf(room.permits, permit), () => addBox.current) : null);
  const row = (note) => <NoteRow key={note.id} agentId={agentId} agentName={agentName} note={note} told={toldOf(note)} left={left} memory={memory} leaving={leaving} />;
  return (
    <section className="memory-room" aria-label={title} ref={section}>
      <header className="memory-head">
        <h3>{title}</h3>
        <span className="muted">已用 {usedPercent(room.used, room.limit)}%</span>
      </header>
      {helper && <p className="muted">{helper}</p>}
      {agentId !== null && room.fits === false && <p className="muted">这个模型的上下文较小，每次只带得下一部分记忆。</p>}
      <StaleLine memory={memory} />
      <AddRow agentId={agentId} left={left} full={room.maxNotes !== undefined && room.notes.length >= room.maxNotes} memory={memory} inputRef={addBox} />
      <ul className="memory-rows memory-open">
        {open.map(row)}
        {open.length === 0 && <li className="rows-empty">还没有记下的内容</li>}
      </ul>
      <div className="memory-vault">
        <h4>保险箱 · {vault.length} 条</h4>
        {/* What the vault is for, as it really is (ring 1b): a group may still use a note in the group it began in. */}
        <p className="muted">{vaultScope(agentId !== null && agentName ? agentName : null, vault.some((n) => toldOf(n) !== ""))}</p>
        <ul className="memory-rows">{vault.map(row)}</ul>
      </div>
      {room.permits.length > 0 && (
        <div className="memory-permits">
          <h4>可以告诉谁</h4>
          <ul className="memory-rows">
            {room.permits.map((p) => <PermitRow key={p.id} permit={p} memory={memory} leaving={leavingPermit} />)}
          </ul>
        </div>
      )}
    </section>
  );
}

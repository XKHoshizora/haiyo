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
import { SearchBox } from "./ChatList.jsx";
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

/** The mark of words the owner typed, wherever they stand: added by hand, or typed over what an Agent had written. */
export const YOURS = "你写的";

/** `{date} · {source}`: where an entry was learned. A note made of words from more than one place (a merge, a rewrite) is `mixed`; one whose origin was deleted is manual, not the owner's. */
function sourceLine(note, agentName) {
  const { kind, title } = note.source;
  let source;
  if (kind === "agent") source = `和${title ?? agentName ?? "Agent"}的对话`;
  else if (kind === "group") source = title ?? "一个已离开的群";
  else if (kind === "mixed") source = "多处整理而成";
  else source = note.origin === "owner" ? YOURS : "来源已删除";
  return `${formatAt(Date.parse(note.createdAt), Date.now())} · ${source}`;
}

/**
 * A room as the service holds it (`GET`), read when the page opens, again after every write (`reload`, which keeps
 * what is shown meanwhile and says whether it got the room), and when something else wrote (`reread`): a write was refused because the note
 * is another by now, or the service says that a review changed my notes, or whom I let be told of something (`state.memoryNews`) — that
 * waits while a note is being edited (`hold(on)`), and is made up for once none is.
 * `agentId` null is 关于我. `failure` is the sentence of the last read that failed; `stale` says the last read failed, "saved" when it was
 * the one after a write (a page with a room shows `StaleLine`, one without shows `failure`).
 * `capLeft(n)` takes the room's remaining characters from a refusal ("room_full") at once.
 */
export function useMemoryRoom(agentId = null) {
  const { actions, state } = useStore();
  const news = state.memoryNews;
  const [room, setRoom] = useState(null);
  const [failure, setFailure] = useState("");
  const [stale, setStale] = useState(false);
  const alive = useRef(true);
  const latest = useRef(0);
  const held = useRef(false);
  const owed = useRef(false);
  const read = useCallback(async (after) => {
    const mine = ++latest.current;
    owed.current = false;
    const res = await actions.loadMemoryRoom(agentId);
    if (!alive.current || mine !== latest.current) return true;
    if (res.ok && res.value) {
      setRoom(res.value);
      setFailure("");
      setStale(false);
      return true;
    }
    setFailure(res.ok ? "读取失败了，请稍后再试。" : res.text);
    setStale(after);
    return false;
  }, [actions, agentId]);
  const reload = useCallback(() => read("saved"), [read]);
  const reread = useCallback(() => read("read"), [read]);
  const hold = useCallback(
    (on) => {
      held.current = on;
      if (!on && owed.current && alive.current) reread();
    },
    [reread],
  );
  const capLeft = useCallback((left) => setRoom((r) => (r ? { ...r, used: Math.max(0, r.limit - left) } : r)), []);
  useEffect(() => {
    alive.current = true;
    if (held.current) owed.current = true;
    else reread();
    return () => {
      alive.current = false;
    };
  }, [reread, news]);
  return { room, failure, stale, reload, reread, hold, capLeft };
}

/**
 * The writes of one row (`useRowWrite`) with what the rooms do after them: the room is read again (the row stays locked
 * meanwhile), a note gone or changed elsewhere is read again, and a full room's remaining characters are taken at once.
 */
export function useNoteWrite(memory) {
  const row = useRef(null);
  const write = useRowWrite({
    after: memory.reload,
    refused: (refusal) => {
      const { code, left, count } = refusal.error ?? {};
      if (code === "not_found" || code === "note_changed") memory.reread();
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

/** Said under a room that could not be read again: after a change of mine was saved, or when it had changed elsewhere. */
export function StaleLine({ memory }) {
  if (!memory.stale) return null;
  const saved = memory.stale === "saved";
  return (
    <p className="muted memory-stale">
      {saved ? "刚才的改动已保存，但列表没刷新出来。" : "列表没刷新出来，看到的可能不是最新的。"} <Btn small onClick={saved ? memory.reload : memory.reread}>重试</Btn>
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

/** What I had written in the box of a note that is gone by now (deleted elsewhere, merged into another): still there to add, or to let go. */
function OrphanRow({ agentId, text, memory, onDone }) {
  const { actions } = useStore();
  const { pending, error, write } = useNoteWrite(memory);
  return (
    <div className="memory-orphan" role="status">
      <p className="muted">刚才在改的那条已经不在了。你写的是：「{text}」</p>
      <div className="memory-actions">
        <Btn small variant="primary" disabled={pending} onClick={async () => (await write(() => actions.addMemoryNote(agentId, { text }))) && onDone()}>加成新的一条</Btn>
        <Btn small disabled={pending} onClick={onDone}>不要了</Btn>
      </div>
      {error && <p className="field-msg" role="alert">{error}</p>}
    </div>
  );
}

/**
 * One entry: its text (or the box it is edited in), the source line, and its actions. In the vault the lock is 取出. `draft`: what its box
 * holds (`text`), what the note said when it was opened and in which version (`from`, `at`), null while it is closed; the room keeps it
 * (`setDraft`), for the row may move into the vault meanwhile. Every write carries the version of the note that is shown: in the box's row
 * too, which says what the note reads now once it is another version than I began from.
 */
function NoteRow({ hidden, agentId, agentName, note, draft, setDraft, told, left, memory, leaving }) {
  const { actions } = useStore();
  const { pending, error, setError, write } = useNoteWrite(memory);
  const editing = draft !== null;
  const text = draft?.text ?? note.text;
  const { updatedAt } = note;
  const editButton = useRef(null);
  const returnFocus = useRef(false);
  const typed = text.trim();
  const movedOn = editing && draft.at !== updatedAt;
  const textId = `memory-text-${note.id}`;
  // Its own weight is the room it may use again.
  const over = tooLong(typed, left + weight(note.text));

  // Back from the box: the focus is on this row's 编辑 again, unless it has gone elsewhere while the note was being saved.
  useEffect(() => {
    if (!editing && returnFocus.current) {
      returnFocus.current = false;
      if (document.activeElement === document.body) editButton.current?.focus();
    }
  }, [editing]);
  const closeEdit = () => {
    returnFocus.current = true;
    setError("");
    setDraft(null);
  };
  const open = () => {
    setError("");
    setDraft({ text: note.text, from: note.text, at: updatedAt });
  };
  const save = async (event) => {
    event.preventDefault();
    if (!typed || over || pending) return;
    if (typed === note.text) return closeEdit();
    if (await write(() => actions.patchMemoryNote(agentId, note.id, { text: typed, updatedAt }))) closeEdit();
  };
  /** A write that takes the row out of its list: the focus goes to its neighbour once the room is read again. */
  const leave = async (call) => {
    leaving(note);
    if (!(await write(call))) leaving(null);
  };

  return (
    <li className="memory-row" data-memory-id={note.id} hidden={hidden}>
      <div className="memory-body">
        {movedOn && <p className="memory-text">刚刚在别处变过，现在是：{note.text}</p>}
        {editing ? (
          <form id={`edit-${note.id}`} onSubmit={save}>
            <input aria-label="编辑这条笔记" value={text} onChange={(e) => setDraft({ ...draft, text: e.target.value })} autoComplete="off" readOnly={pending} autoFocus />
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
              <Btn small disabled={pending} aria-describedby={textId} onClick={() => leave(() => actions.patchMemoryNote(agentId, note.id, { vault: false, updatedAt }))}>取出</Btn>
            ) : (
              <IconBtn label="放进保险箱" disabled={pending} aria-describedby={textId} onClick={() => leave(() => actions.patchMemoryNote(agentId, note.id, { vault: true, updatedAt }))}>
                <Lock size={16} aria-hidden="true" />
              </IconBtn>
            )}
            <IconBtn ref={editButton} label="编辑" disabled={pending} aria-describedby={textId} onClick={open}>
              <Pencil size={16} aria-hidden="true" />
            </IconBtn>
            <DeleteButton icon disabled={pending} describedBy={textId} onDelete={() => leave(() => actions.deleteMemoryNote(agentId, note.id, updatedAt))} />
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

/** With more notes than fit on a screen the room has a search box over them. */
const SEARCH_FROM = 10;

/**
 * One room. `agentId` null is 关于我 (shared by all my Agents); an Agent's id is its own notes. `memory` is
 * `useMemoryRoom`'s answer (the Agent's page reads both its rooms in one request); its room must be there.
 */
export function MemoryRoom({ agentId = null, agentName, title, helper, memory }) {
  const { room } = memory;
  const section = useRef(null);
  const addBox = useRef(null);
  const refocus = useRefocus(room);
  // What is being typed over the notes, by note id, and what was typed over one that is gone: nothing typed is lost to a reading of the room.
  const [drafts, setDrafts] = useState({});
  const [orphans, setOrphans] = useState([]);
  const editing = Object.keys(drafts).length > 0;
  const { hold } = memory;
  useEffect(() => {
    hold(editing);
    return () => hold(false);
  }, [hold, editing]);
  useEffect(() => {
    const gone = Object.keys(drafts).filter((id) => !room.notes.some((n) => n.id === id));
    if (gone.length === 0) return;
    setDrafts((held) => Object.fromEntries(Object.entries(held).filter(([id]) => !gone.includes(id))));
    setOrphans((held) => [...held, ...gone.filter((id) => drafts[id].text.trim() !== "" && drafts[id].text !== drafts[id].from).map((id) => ({ id, text: drafts[id].text.trim() }))]);
  }, [room, drafts]);
  const setDraftOf = (id) => (draft) => setDrafts(({ [id]: _was, ...rest }) => (draft === null ? rest : { ...rest, [id]: draft }));
  const left = room.limit - room.used;
  // The newest first: what was just added stands under the box it was added in, what an Agent just learned at the top.
  const [query, setQuery] = useState("");
  const many = room.notes.length > SEARCH_FROM;
  const q = many ? query.trim().toLowerCase() : "";
  const found = (note) => note.text.toLowerCase().includes(q);
  const open = room.notes.filter((n) => !n.vault && found(n)).reverse();
  const vault = room.notes.filter((n) => n.vault && found(n)).reverse();
  const leaving = (note) =>
    refocus(note ? firstActionOf(section, neighbourOf(note.vault ? vault : open, note), () => addBox.current) : null);
  // Whom each note may be told to, by the name I know them by: only a note in the vault says so, everyone may be told of the others.
  const people = new Map(room.permits.map((p) => [p.person.id, calledOf(p.person)]));
  const toldOf = (note) => (note.vault && Array.isArray(note.toldTo) ? note.toldTo.filter((id) => people.has(id)).map((id) => people.get(id)).join("、") : "");
  const leavingPermit = (permit) => refocus(permit ? firstActionOf(section, neighbourOf(room.permits, permit), () => addBox.current) : null);
  // (A note the search does not find is hidden, never taken off the page: a write of it that is on its way, and why one was refused, are its row's own.)
  const rowsOf = (vaulted) =>
    room.notes
      .filter((n) => Boolean(n.vault) === vaulted)
      .reverse()
      .map((note) => (
        <NoteRow key={note.id} hidden={!found(note)} agentId={agentId} agentName={agentName} note={note} draft={drafts[note.id] ?? null} setDraft={setDraftOf(note.id)} told={toldOf(note)} left={left} memory={memory} leaving={leaving} />
      ));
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
      {orphans.map((o) => <OrphanRow key={o.id} agentId={agentId} text={o.text} memory={memory} onDone={() => setOrphans((held) => held.filter((x) => x !== o))} />)}
      {/* Above the notes, which may be many: what I allowed is found without scrolling through them. */}
      {room.permits.length > 0 && (
        <div className="memory-permits">
          <h4>可以告诉谁</h4>
          <ul className="memory-rows">
            {room.permits.map((p) => <PermitRow key={p.id} permit={p} memory={memory} leaving={leavingPermit} />)}
          </ul>
        </div>
      )}
      {many && <SearchBox value={query} onChange={setQuery} placeholder="搜索记下的内容" />}
      <ul className="memory-rows memory-open">
        {rowsOf(false)}
        {open.length === 0 && !(q && vault.length > 0) && <li className="rows-empty">{q ? "没有找到" : "还没有记下的内容"}</li>}
      </ul>
      <div className="memory-vault">
        <h4>保险箱 · {vault.length} 条</h4>
        {/* What the vault is for, as it really is (ring 1b): a group may still use a note in the group it began in. */}
        <p className="muted">{vaultScope(agentId !== null && agentName ? agentName : null, vault.some((n) => toldOf(n) !== ""))}</p>
        <ul className="memory-rows">{rowsOf(true)}</ul>
      </div>
    </section>
  );
}

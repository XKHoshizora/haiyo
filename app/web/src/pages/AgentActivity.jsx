import React, { useCallback, useEffect, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { dateTimeText } from "../data/errorTexts.js";
import { Btn, LoadingRow } from "../ui/primitives.jsx";
import { ThreadLink } from "./ErrandCard.jsx";
import { MemoryLink } from "./ShownNotes.jsx";

const states = { open: "还在谈", waiting: "等你答复", over: "已结束" };
const changes = { add: "记下了一条笔记", replace: "改了一条笔记", remove: "删了一条笔记", lock: "把笔记放进保险箱", unlock: "把笔记移出保险箱", merge: "合并了笔记", split: "拆分了笔记" };

function activityOf(item, name) {
  const where = item.room === "own" ? "你们的私聊" : item.where || "会话";
  switch (item.kind) {
    case "errand": {
      const direction = item.direction === "incoming" ? `${item.other}来找${name}` : `${name}替你去找了${item.other}`;
      const asked = item.askOwner === "queued" ? "，想问你，通知还没送达" : item.askOwner === "delivered" ? "，想问你，通知已送达" : "";
      // (Of one that is over: whether you were told so. With no points left for its summary there was no report, only that.)
      const told = item.state === "over" ? (item.reported ? "已告诉你" : "还没告诉你") : item.reported ? "已向你汇报" : "还没向你汇报";
      return `${direction} · ${states[item.state]}${asked} · ${told}`;
    }
    case "talk":
      return `${item.room === "friend" ? `和${where}聊天` : `在「${where}」`}，发了 ${item.count} 条，其中主动说了 ${item.unasked} 条`;
    case "group":
      if (item.action === "pulled") return `${item.by}把${name}拉进了「${where}」`;
      if (item.action === "removed") return `${item.by}把${name}移出了「${where}」`;
      return `${item.by}让${name}${item.action === "joined" ? "加入" : "退出"}了「${where}」`;
    case "made":
      return `在「${where}」${item.for ? `为${item.for}` : ""}${item.action === "picture" ? "画了图" : item.file ? `写了文件「${item.file}」` : "写了一个文件"}`;
    case "memory":
      return `在「${where}」${changes[item.operation]}`;
    case "timed":
      return `${item.room === "own" ? "在你们的私聊" : `在「${where}」`}按时做了「${item.what}」${item.count} 次`;
  }
}

/** Only the visible tab holds these pages. A change may outlive its note, so the link opens the same book as
 * the disclosure under a reply. A failed next page keeps both the rows and the cursor: retry must not start over or skip it.
 * The server orders ties too, so append in that order without trying to sort by the less precise displayed time. */
export function AgentActivity({ agent }) {
  const { actions } = useStore();
  const [items, setItems] = useState([]);
  const [next, setNext] = useState();
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const latest = useRef(0);
  const read = useCallback(async (before) => {
    const mine = ++latest.current;
    setLoading(true);
    setFailed(false);
    const result = await actions.loadAgentActivity(agent.id, before);
    if (mine !== latest.current) return;
    if (result.ok && result.value) {
      const page = result.value;
      setItems((old) => (before ? [...old, ...page.items] : page.items));
      setNext(page.next);
    } else setFailed(true);
    setLoading(false);
  }, [actions, agent.id]);
  useEffect(() => {
    read();
    return () => { latest.current++; };
  }, [read]);

  return (
    <>
      <ul className="memory-rows" aria-label="最近做了什么" aria-busy={loading}>
        {items.map((item, index) => (
          <li className="memory-row" key={index}>
            <div className="memory-body">
              <p className="memory-text">
                <time className="muted" dateTime={item.at}>{dateTimeText(item.at)}</time>{" · "}
                {activityOf(item, agent.name)}
                {item.kind === "memory" && <> <MemoryLink kind={item.book} agentId={agent.id}>{item.book === "owner" ? "查看关于我" : "查看记忆宫殿"}</MemoryLink></>}
                {item.threadId && <> <ThreadLink conversationId={item.threadId} /></>}
              </p>
            </div>
          </li>
        ))}
        {loading && <LoadingRow />}
        {!loading && !failed && !items.length && <li className="rows-empty">{agent.name}还没有活动记录</li>}
      </ul>
      {failed && <p role="alert" className="field-msg">活动记录没能加载，请再试一次。</p>}
      {!loading && (next || failed) && <Btn small onClick={() => read(next)}>{failed ? "重试" : "查看更多"}</Btn>}
    </>
  );
}

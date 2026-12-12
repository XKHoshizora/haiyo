import React, { useEffect, useState } from "react";
import { useStore } from "../data/store.jsx";

/**
 * Both screens read one small snapshot. A new message, a tap or returning to the chat replaces the poll, including an answer still
 * on the way for the previous stay. A transient failure keeps the last known stop button. Nothing in the composer depends on this
 * reading: the site alone decides a message's route in the transaction storing it.
 */
export function useDesk(id, listRef, messages) {
  const { actions } = useStore();
  const [snapshot, setSnapshot] = useState(null);
  const [revision, setRevision] = useState(0);
  const [shown, setShown] = useState(null);
  // The list keeps old pages mounted. A timer for every loaded job would still run when the reader scrolls away or
  // opens search. Observe the actual owner bubbles, batching the visible seqs into one read even when a page is added.
  const lines = messages.filter((m) => m.deskJob).map((m) => m.seq).join(",");
  useEffect(() => {
    const list = listRef.current;
    if (!id || !list) return;
    const nodes = [...list.querySelectorAll("[data-desk-seq]")];
    const visible = new Set();
    const publish = () => setShown({ id, seqs: [...visible].slice(0, 100).join(",") });
    if (typeof IntersectionObserver === "undefined") {
      const measure = () => {
        const box = list.getBoundingClientRect();
        visible.clear();
        for (const node of nodes) {
          const rect = node.getBoundingClientRect();
          if (rect.bottom >= box.top && rect.top <= box.bottom) visible.add(node.dataset.deskSeq);
        }
        publish();
      };
      measure();
      list.addEventListener("scroll", measure);
      window.addEventListener("resize", measure);
      return () => {
        list.removeEventListener("scroll", measure);
        window.removeEventListener("resize", measure);
      };
    }
    const observer = new IntersectionObserver((entries) => {
      for (const { target, isIntersecting } of entries) {
        if (isIntersecting) visible.add(target.dataset.deskSeq);
        else visible.delete(target.dataset.deskSeq);
      }
      publish();
    });
    for (const node of nodes) observer.observe(node);
    if (!nodes.length) publish();
    return () => observer.disconnect();
  }, [id, lines, listRef]);
  const seqs = shown?.id === id ? shown.seqs : "";
  useEffect(() => {
    if (!id || !seqs) return;
    let live = true;
    let timer;
    let pending = false;
    async function read() {
      if (!live || pending || document.hidden) return;
      pending = true;
      clearTimeout(timer);
      const result = await actions.readDesk(id, seqs.split(",").map(Number));
      pending = false;
      if (!live) return;
      const view = result.ok && Array.isArray(result.value?.jobs) ? result.value : null;
      if (view) setSnapshot({ id, view, jobs: new Map(view.jobs.map((j) => [j.seq, j])) });
      const busy = view?.jobs.some((j) => ["waiting", "handed", "claimed", "stopping"].includes(j.state));
      if (!view || view.jobs.length) timer = setTimeout(read, busy ? 2_000 : 15_000);
    }
    void read();
    document.addEventListener("visibilitychange", read);
    window.addEventListener("focus", read);
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", read);
      window.removeEventListener("focus", read);
    };
  }, [actions, id, seqs, revision]);
  return snapshot?.id === id ? { ...snapshot, refresh: () => setRevision((r) => r + 1) } : null;
}

export function DeskFact({ desk, name }) {
  if (!desk?.view.enabled) return null;
  const mode = desk.view.mode;
  return <p className="social-note" role="note">{mode === "full" ? `现在 ${name} 不问就能做任何事` : mode === "ask" ? "现在有些操作会先问你" : "还没读到 DeepSeek Harness 的权限设置。"}</p>;
}

/** Jobs are addressed by the request id the line was drawn for. A deliberate 重新发送 is a new owner send. No retry of a run or
 * replay of an ambiguous handout is ever offered here. The message stays where it was, including after a topic divider. */
export function DeskLine({ desk, job, msg, name, onJump }) {
  const { actions, dispatch } = useStore();
  const [busy, setBusy] = useState(false);
  const working = [`${name} 正在电脑上处理`, "停止", "stop"];
  const line = {
    waiting: ["等电脑上线", "撤回", "withdraw"],
    handed: working,
    claimed: working,
    mixed: ["这一轮里还有你在电脑上输入的内容，没有中断"],
    stopping: ["正在停止，已完成的操作不会撤销"],
    stopped: ["已停止，已完成的操作不会撤销"],
    topic: ["没发出：话题已经换了", "重新发送", "send"],
    expired: ["没发出：电脑一直没上线", "重新发送", "send"],
    off: ["没发出：电脑上的连接已关闭", "重新发送", "send"],
    signed_out: ["没发出：发送时的登录已失效", "重新发送", "send"],
    withdrawn: ["没发出：已撤回"],
    failed: [`${name} 没能完成`],
    uncertain: ["不确定电脑有没有做", "查看对话", "look"],
  }[job.state];
  if (!line) return null;
  const [text, label, action] = line;
  const press = async () => {
    if (busy) return;
    if (action === "look") return onJump(desk.id, msg.seq);
    setBusy(true);
    const result = action === "send" ? await actions.sendText(desk.id, msg.text) : await actions.controlDesk(desk.id, action, job.requestId);
    setBusy(false);
    if (!result.ok) dispatch({ type: "toast", text: result.text || "暂时没能完成，请稍后再试。" });
    desk.refresh();
  };
  return (
    <div className="desk-line muted" role="status">
      {text}
      {label && <button type="button" disabled={busy} onClick={press}>{label}</button>}
    </div>
  );
}

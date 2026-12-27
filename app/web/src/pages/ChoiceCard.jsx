import React, { useEffect, useEffectEvent, useState } from "react";
import { Avatar } from "../ui/primitives.jsx";
import { cardWhose } from "../data/errandCopy.js";
import { ownName } from "../data/remarks.js";
import { useStore } from "../data/store.jsx";
import { entity, ownerNameOf, shownNameOf, votersNow } from "../state/selectors.js";
import { ErrandHead } from "./ErrandCard.jsx";
import { useGrowOnOpen } from "../ui/useGrowOnSize.js";

function PollNames({ count, index, version, onNames }) {
  const { state } = useStore();
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState(null);
  const [box] = useGrowOnOpen(open, result);
  const load = useEffectEvent(() => onNames(version));
  useEffect(() => {
    if (!open) return;
    let current = true;
    void load().then(voters => {
      if (current) setResult({ version, voters });
    });
    return () => { current = false; };
  }, [open, index, version]);
  const here = open && result?.version === version;
  const names = (called) => votersNow(state, (here && result.voters) || [], called).filter(v => v.options.includes(index)).map(v => v.name).join("、");
  return (
    // (`data-line`: as in the rows, everybody by their own name.)
    <details className="poll-names" ref={box} data-line={names(ownName) || undefined} onToggle={e => {
      setOpen(e.currentTarget.open);
      if (!e.currentTarget.open) setResult(null);
    }}>
      <summary>查看全部 {count} 人</summary>
      {open && (here ? names() || "没能加载，请收起再试" : "正在加载…")}
    </details>
  );
}

/**
 * One of those an errand may be for, on its button: the picture, the name (the remark given, when there is one), then whose it is and its
 * handle, which tell two of one name apart: whole, never cut. One who can no longer be found (`who` null) is the words it was shown with.
 */
function WhoFor({ who, label }) {
  const { state } = useStore();
  if (!who) return <ErrandHead name={label} line1={label} wrap />;
  const { name, owner, handle } = whoNow(state, who);
  const whose = who.type === "Agent" ? cardWhose({ b: owner }, !owner) : who.type;
  return <ErrandHead agentId={who.id} name={name} line1={name} line2={`${whose} · ${handle}`} wrap />;
}
/** What one of them is called now: the name, an Agent's owner ("": it is mine), the account name. */
const whoNow = (state, who) => ({
  name: shownNameOf(state, { id: who.id, displayName: who.name, remark: who.remark }),
  owner: who.owner ? ownerNameOf(state, { id: who.id, ownerName: who.owner }) : "",
  handle: entity(state, who.id)?.handle ?? who.handle,
});
/** The same in one line, read out on the button and said once it is chosen: the service's words for it (app/service/src/errands/ask.ts `buttonWords`), with the names now. */
function whoWords(state, who) {
  const { name, owner, handle } = whoNow(state, who);
  return `${name}（${who.type !== "Agent" ? who.type : owner ? `${owner}的 Agent` : "我的 Agent"}） ${handle}`;
}

export function ChoiceCard({ card, mine, maker, asked, gone = false, onPick, onNames }) {
  const { state } = useStore();
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  // What a tap here came to on a card of several answers: the row tapped, whether it was to be mine, what was mine then, and the version of
  // the card it was tapped on.
  const [answer, setAnswer] = useState(null);
  const [expired, setExpired] = useState(() => Date.parse(card.closesAt) <= Date.now());
  const selected = card.selected ?? null;
  const options = card.options.map((label, i) => (card.who?.[i] ? whoWords(state, card.who[i]) : label));
  const ended = card.closed || selected !== null || (!card.mode && gone);
  useEffect(() => {
    if (ended || expired) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, Date.parse(card.closesAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [card.closesAt, ended, expired]);

  const choose = async (index) => {
    setPending(true);
    const chosen = card.mode && !card.picks.includes(index);
    const result = card.mode ? await onPick(index, chosen) : await onPick(index);
    if (result?.ok && card.mode) {
      setAnswer({ index, chosen, picks: result.picks, version: card.version });
      setNotice("");
    } else if (result?.ok) setNotice(`已选：${options[index]}`);
    else if (result?.code === "closed") {
      setExpired(true);
      setNotice("刚刚结束了");
    } else if (result?.code === "agent_paused") setNotice(`${maker}已暂停，恢复后再点`);
    else setNotice(card.mode ? { index, chosen } : "没能选上，可以直接打字回复");
    setPending(false);
  };
  if (card.mode) {
    // A lost response can still mean the vote went through. Another person's vote proves nothing.
    const retry = typeof notice === "object";
    if (retry && card.picks.includes(notice.index) === notice.chosen) setNotice("");
    const signup = card.mode === "signup";
    // What I answered here is said as the card has it now: it may have been changed or taken back on another device since. (Several may be
    // mine: all of them are said, or the one before would seem lost.)
    let said = "";
    if (answer) {
      const picks = answer.version === card.version ? answer.picks : card.picks;
      const names = (which) => options.filter((_, i) => which.includes(i)).join("、");
      if (!answer.chosen && !picks.includes(answer.index) && String(picks) === String(answer.picks)) said = `已撤回：${names([answer.index])}`;
      else if (picks.length > 0) said = `${signup ? "已认领" : "已投"}：${names(picks)}`;
    }
    const closed = Boolean(ended || expired);
    const voters = votersNow(state, card.voters);
    const ownNames = votersNow(state, card.voters, ownName);
    const deadline = new Date(card.closesAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
    // (Everybody has voted: the vote ended by itself, before the time it named.)
    const allVoted = card.closed === "all_voted";
    const status = card.closed === "replaced" ? "已被新的投票代替" : allVoted ? "大家都投了，已结束" : closed ? "已结束" : `${deadline} 截止`;
    return (
      // (`data-line`: what 选择文字 shows of the card, ui/cardLines.js — words that may leave my screen, so everybody by their own name, never by my
      // 备注名. Of the last row only how the vote ended: before that it says what a tap does.)
      <div className="choice-card poll-card errand-face" role="group" aria-label={card.question}>
        <div className="errand-who-2">{signup ? "认领" : "投票"} · {maker}发起 · Agent</div>
        <div className="errand-who-1" data-line={`${signup ? "认领" : "投票"}：${card.question}`}>{card.question}</div>
        {card.options.map((label, index) => {
          const by = voters.filter(v => v.options.includes(index));
          const names = by.map(v => v.name).join("、");
          const total = card.counts[index];
          const count = total + (signup ? " 人" : " 票");
          const picked = card.picks?.includes(index) ?? false;
          // (What a row says when it is mine, and what a tap on any other does.)
          const action = !signup ? "" : picked ? "我带" : closed ? "" : "认领";
          return (
            <div className="poll-option" key={index} data-line={`${picked ? "✓ " : ""}${[label, count, total <= 5 && ownNames.filter((v) => v.options.includes(index)).map((v) => v.name).join("、")].filter(Boolean).join(" · ")}`}>
              <button type="button" className="btn poll-button" disabled={closed || pending} aria-pressed={picked}
                aria-label={[label, count, names, action].filter(Boolean).join("，")} onClick={() => choose(index)}>
                <span className="poll-bar" aria-hidden="true" style={{ width: `${100 * total / Math.max(1, card.eligible)}%` }} />
                <span className="poll-label">{picked && <span aria-hidden="true">✓ </span>}{label}</span>
                <span className="poll-count">{count}{action && " · " + action}</span>
                {/* (There before anybody answered: a row that grows with its first face pushes the next options down under a finger.) */}
                {(!closed || by.length > 0) && (
                  <span className="poll-people" aria-hidden="true">
                    {by.length > 0 && (
                      <span className="poll-faces">
                        {by.slice(0, 5).map(v => <Avatar key={v.id} className="poll-face" id={v.id} size={20} name={v.name} />)}
                      </span>
                    )}
                    {total <= 5 && by.length > 0 && <span className="poll-who" title={names}>{names}</span>}
                  </span>
                )}
              </button>
              {total > 5 && <PollNames count={total} index={index} version={card.version} onNames={onNames} />}
            </div>
          );
        })}
        <div className="poll-meta errand-who-2">
          <span data-line="">{card.participants} / {card.eligible} 人参与</span>
          {!closed && <span data-line="">{status}</span>}
        </div>
        <div className="errand-who-2" aria-live="polite" data-line={closed ? "" : undefined}>
          {closed ? notice === "刚刚结束了" && !allVoted ? notice : status : retry ? "没能提交，请再试一次" : notice || said || (signup ? "可选多项，再点一次撤回" : "每人一票，可改选，再点一次撤回")}
        </div>
      </div>
    );
  }
  let hint = mine ? "也可以直接打字回复" : "问的是" + asked;
  if (selected !== null) hint = `已选：${options[selected]}`;
  else if (gone || card.closed === "gone") hint = maker + "已经不在这里了";
  else if (card.closed || expired) hint = "已结束";

  return (
    <div className="choice-card errand-face" role="group" aria-label={card.question}>
      {/* (Whom an errand is for: the question is the reply itself, right above.) */}
      {!card.who && <div className="errand-who-2">{maker}发起 · Agent</div>}
      {!card.who && <div className="errand-who-1" data-line="">{card.question}</div>}
      <div className={card.who ? "choice-who" : "choice-buttons"}>
        {options.map((label, index) => (
          <button
            key={index}
            type="button"
            className={card.who ? "btn poll-button" : "btn"}
            data-line={card.who ? undefined : label}
            aria-label={card.who ? label : undefined}
            aria-pressed={index === selected}
            disabled={!mine || Boolean(ended) || expired || pending}
            onClick={() => choose(index)}
          >
            {card.who && <WhoFor who={card.who[index]} label={label} />}
            {index === selected && <span aria-hidden="true">✓</span>}
            {!card.who && label}
          </button>
        ))}
      </div>
      {/* (Once it is over, what a tap came to before says nothing any more, but that it had just ended.) */}
      <div className="errand-who-2" aria-live="polite" data-line={!card.who && selected !== null ? "" : undefined}>{(ended || expired) && notice !== "刚刚结束了" ? hint : selected !== null ? hint : notice || hint}</div>
    </div>
  );
}

// Replies with a chart, in the message list they stand in (design 2026-12-23): the file's card and the chart under it are the page's own.
// The tables are invented; the charts are what the service's making/chart.ts gives for such tables. Nothing here signs in or connects.
import React from "react";
import { createRoot } from "react-dom/client";
import { StoreProvider, emptyState } from "../src/data/store.jsx";
import { ChartPreview } from "../src/ui/ChartPreview.jsx";
import { FileCard } from "../src/ui/FileCard.jsx";
import { Avatar, Tag } from "../src/ui/primitives.jsx";
import { applyTheme } from "../src/ui/theme.js";
import "../src/styles.css";
import "../src/styles/album.css";
import "../src/styles/chart.css";
import "../src/styles/file-viewer.css";

const state = emptyState({ id: "me", name: "我", avatar: "" });
state.siteModels = [];
state.providers = {};
state.agents.a = { id: "a", name: "朵朵", avatar: "", mine: true, reasoning: "none", model: null };

const days = Array.from({ length: 40 }, (_, i) => new Date(Date.UTC(2026, 9, 1 + i + (i > 24 ? 9 : 0))).toISOString().slice(0, 10));
const weights = days.map((_, i) => (i === 12 || i === 13 ? "" : (62.4 - i * 0.045 + Math.sin(i * 1.7) * 0.35).toFixed(1)));

const TURNS = [
  ["把这几个月的开销画成图", "十月花得最多，5,180 元，主要是换了轮胎。", "开销.xlsx", {
    kind: "bar", names: "日期", labels: ["9月", "10月", "11月"],
    series: [{ title: "支出（元）", unit: "元", values: ["3,420", "5,180", "2,960"], total: "11,560" }],
    note: "按月合计，共 46 行",
  }],
  ["钱都花在哪了？看占比", "房租一项就占了四成多。", "开销.xlsx", {
    kind: "pie", names: "类别", labels: ["房租", "吃饭", "汽车保养", "旅行", "水电煤网", "其余 4 项"], rest: true,
    series: [{ title: "支出（元）", unit: "元", values: ["4,800", "2,610.50", "1,740", "1,200", "640", "569.50"], shares: ["41.5%", "22.6%", "15.1%", "10.4%", "5.5%", "4.9%"], total: "11,560.00" }],
    note: "按「类别」合计，共 46 行",
  }],
  ["体重画成线", "一个多月降了两公斤左右。", "体重.xlsx", { kind: "line", names: "日期", labels: days, at: days, series: [{ title: "体重（kg）", unit: "kg", values: weights }] }],
  ["每个月的收入和支出放一起看", "十一月结余最多。", "收支.xlsx", {
    kind: "bar", names: "月份", labels: ["9月", "10月", "11月"],
    series: [{ title: "收入（元）", unit: "元", values: ["12,000", "12,000", "13,500"], total: "37,500" }, { title: "支出（元）", unit: "元", values: ["3,420", "5,180", "2,960"], total: "11,560" }],
  }],
  ["各店比上个月多卖还是少卖", "两家少卖了。", "各店.xlsx", {
    kind: "bar", names: "门店", labels: ["大阪心斋桥北口第二分店", "Kyoto Station East", "神户", "（空）"],
    series: [{ title: "比上月（万円）", unit: "万円", values: ["128.5", "-46.0", "-12.3", ""] }],
  }],
  ["收入和支出的走势", "支出十月冲高，之后回落。", "走势.xlsx", {
    kind: "line", names: "日期", labels: ["7月", "8月", "9月", "10月", "11月"], at: ["2026-07-01", "2026-08-01", "2026-09-01", "2026-10-01", "2026-11-01"],
    series: [{ title: "收入（元）", unit: "元", values: ["12,000", "12,000", "12,000", "12,000", "13,500"] }, { title: "支出（元）", unit: "元", values: ["2,890", "3,100", "3,420", "5,180", "2,960"] }],
    note: "按月合计，共 73 行",
  }],
];

function Row({ mine = false, text, children }) {
  return (
    <li className={mine ? "msg mine" : "msg theirs"}>
      <Avatar id={mine ? "me" : "a"} size={40} />
      <div className="msg-main">
        {!mine && <div className="msg-meta"><strong>朵朵</strong><Tag>Agent</Tag></div>}
        <div className="bubble">{text}</div>
        {children}
        <div className="msg-foot" />
      </div>
    </li>
  );
}

const query = new URLSearchParams(location.search);
const theme = query.get("theme") === "dark" ? "dark" : "light";
applyTheme(document, theme, theme);
createRoot(document.getElementById("root")).render(
  <StoreProvider initialState={state}>
    <div className="app" data-pane="main">
      <main className="main-col chat">
        <ol className="messages">
          {TURNS.flatMap(([ask, answer, name, chart], i) => [
            <Row key={`ask${i}`} mine text={ask} />,
            <Row key={`answer${i}`} text={answer}>
              <FileCard name={name} size={8200} url="#" mime="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onOpen={() => {}} />
              <ChartPreview chart={chart} name={name} tap={{ onClick() {} }} />
            </Row>,
          ])}
        </ol>
      </main>
    </div>
  </StoreProvider>,
);

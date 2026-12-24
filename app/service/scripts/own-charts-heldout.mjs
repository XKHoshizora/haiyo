// The half held back of the requests about a table the person sent themselves (see own-charts.mjs, whose fields these have): run with
// `try-charts.mjs --own --heldout`, to see what the tool's words are worth on requests nobody tuned them by. Not to be opened while they are
// being changed.

const LONG = Array.from({ length: 2600 }, (_, i) => ({ month: 1 + (i % 4), date: `2026-0${1 + (i % 4)}-${String(1 + (i % 28)).padStart(2, "0")}`, cents: 250 + 50 * (i % 91) }));
const sums = (rows, months) => months.map((m) => rows.reduce((n, r) => (r.month === m ? n + r.cents : n), 0) / 100);

export const OWN_HELDOUT = [
  {
    id: "month-ja",
    lang: "ja",
    files: [
      {
        name: "支出記録.csv",
        text: "日付,店,金額\n2026年9月3日,スーパー,\"4,280円\"\n2026年9月14日,美容院,\"5,500円\"\n2026年10月2日,スーパー,\"3,910円\"\n2026年10月16日,靴屋,\"12,800円\"\n2026年11月6日,スーパー,\"5,240円\"\n合計,,\"31,730円\"\n",
      },
    ],
    ask: "月ごとの支出をグラフにしてほしい",
    then: [],
    expects: [["bar", "line"]],
    by: "month",
    shows: [9780, 16710, 5240],
  },
  {
    id: "two-zh",
    lang: "zh",
    files: [
      {
        name: "小店流水.xlsx",
        pages: [
          {
            name: "流水",
            merges: ["A1:D1"],
            rows: [["小店今年流水（单位：元）"], ["月份", "收入", "成本", "备注"], ["7月", 52300, 31800, null], ["8月", 48900, 30100, "装修停业两天"], ["9月", 61200, 35400, null], ["10月", 58750, 34020, null], [], ["说明：不含员工工资"]],
          },
        ],
      },
    ],
    ask: "收入和成本放在一张图里比一比",
    then: [],
    expects: [["bar", "line"]],
    shows: [52300, 30100, 61200, 34020],
  },
  {
    id: "share-en",
    lang: "en",
    files: [{ name: "survey.xlsx", pages: [{ name: "Answers", rows: [["Answer", "People", "Share"], ["Every day", 57, { n: 0.38, as: "0%" }], ["Once a week", 63, { n: 0.42, as: "0%" }], ["Never", 30, { n: 0.2, as: "0%" }], ["Total", 150, { n: 1, as: "0%" }]] }] }],
    ask: "Make a pie of how often people answered what",
    then: [],
    expects: [["pie"]],
  },
  {
    id: "column-en",
    lang: "en",
    files: [{ name: "order.xlsx", pages: [{ name: "Order", rows: [["Item", "Qty", "Unit price ($)"], ["Lamp", 4, 19.9], ["Desk", 1, 240], ["Chair", 6, 75.5], ["Rug", 2, 38.25]] }] }],
    ask: "Add a column with quantity times price for each line",
    then: [],
    expects: [null],
    column: [79.6, 240, 453, 76.5],
  },
  {
    id: "ask-ja",
    lang: "ja",
    files: [{ name: "候補.xlsx", pages: [{ name: "宿", rows: [["宿", "一泊（円）", "駅から"], ["みなと館", 12800, "徒歩5分"], ["山の家", 9600, "バス20分"], ["川辺", 15400, "徒歩12分"]] }] }],
    ask: "駅から歩けるなかで一番安いのはどれ？",
    then: [],
    expects: [null],
  },
  {
    id: "typo-zh",
    lang: "zh",
    files: [{ name: "名单.xlsx", pages: [{ name: "报名", rows: [["姓名", "班级", "电话", "金额"], ["小川", "三班", "138-0000-0000", 50], ["阿离", "三斑", "139-0000-0000", 50], ["团子", "二班", "137-0000-000", 500]] }] }],
    ask: "帮我看看这张表里有没有写错的地方",
    then: [],
    expects: [null],
  },
  {
    id: "long-zh",
    lang: "zh",
    files: [{ name: "刷卡.xlsx", pages: [{ name: "明细", rows: [["交易日", "商户", "金额"], ...LONG.map((r, i) => [{ day: r.date }, `商户${1 + (i % 23)}`, { n: r.cents / 100, as: "0.00" }])] }] }],
    ask: "每个月花了多少，画成折线",
    then: [],
    expects: [["line"]],
    by: "month",
    shows: sums(LONG, [1, 2, 3, 4]),
  },
  {
    id: "spent-en",
    lang: "en",
    files: [{ name: "Shop book.xlsx", pages: [{ name: "Book", rows: [["Date", "In / Out", "What", "Amount"], ["2026-07-03", "In", "Sales", 5200], ["2026-07-15", "Out", "Flour", 640], ["2026-07-28", "Out", "Rent", 1500], ["2026-08-02", "In", "Sales", 4870], ["2026-08-11", "Out", "Oven repair", 910], ["2026-08-28", "Out", "Rent", 1500]] }] }],
    ask: "Draw what went out each month",
    then: [],
    expects: [["bar", "line"]],
    by: "month",
    shows: [2140, 2410],
  },
  {
    id: "october-zh",
    lang: "zh",
    files: [
      {
        name: "奶茶店.xlsx",
        pages: [
          { name: "2026-09", rows: [["品名", "杯数"], ["四季春", 412], ["乌龙奶", 388], ["芋泥", 205]] },
          { name: "2026-10", rows: [["品名", "杯数"], ["四季春", 367], ["乌龙奶", 451], ["芋泥", 298]] },
        ],
      },
    ],
    ask: "画一下十月每种卖了多少杯",
    then: [],
    expects: [["bar", "pie"]],
    shows: [367, 451, 298],
  },
];

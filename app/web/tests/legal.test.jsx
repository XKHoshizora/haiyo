// @vitest-environment jsdom
// The terms, the privacy policy and the contact page (src/legal/): public pages that open without a session (App Review opens
// them from the store page), in Simplified Chinese, English and Japanese, from text files a non-engineer edits; their versions
// are the service's (app/service/src/legal.ts).
import React from "react";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ApiError } from "../src/api/http.js";
import { AuthRoot } from "../src/auth/AuthRoot.jsx";
import { LEGAL_VERSIONS } from "../src/legal/versions.js";
import { parseLegal } from "../src/legal/legalText.js";
import { pickLanguage } from "../src/legal/docs.js";

configure({ asyncUtilTimeout: 5_000 });
vi.setConfig({ testTimeout: 15_000 });

const TEXTS = path.join(import.meta.dirname, "..", "src", "legal", "texts");
const DOCS = ["terms", "privacy", "contact"];
// (The page 「需要帮助时」 has its texts here whether it is open or not: tests/help-page.test.jsx.)
const TEXT_DOCS = [...DOCS, "help"];
const LANGS = ["zh", "en", "ja"];
const TITLES = {
  terms: { zh: "服务条款", en: "Terms of Service", ja: "利用規約" },
  privacy: { zh: "隐私政策", en: "Privacy Policy", ja: "プライバシーポリシー" },
  contact: { zh: "联系我们", en: "Contact", ja: "お問い合わせ" },
  help: { zh: "需要帮助时", en: "When you need help", ja: "助けが必要なとき" },
};
const ANN = { id: "p-ann", handle: "ann", displayName: "小安", email: "ann@x.com", termsAccepted: true };

let layers;
const createLayer = () => {
  const layer = { start: vi.fn(), stop: vi.fn(), onSignedOut: () => () => {} };
  layers.push(layer);
  return layer;
};
const at = (p) => history.replaceState(null, "", p);
const mount = (api) =>
  render(
    <AuthRoot api={api} createLayer={createLayer}>
      {() => <div data-testid="app" />}
    </AuthRoot>,
  );
const pending = () => ({ getMe: vi.fn(() => new Promise(() => {})) });
const languages = (list) => vi.spyOn(navigator, "languages", "get").mockReturnValue(list);

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
});
beforeEach(() => {
  layers = [];
  at("/");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("the documents' versions", () => {
  it("are the service's: what the web sends is what the service holds in force", () => {
    const source = readFileSync(path.join(import.meta.dirname, "..", "..", "service", "src", "legal.ts"), "utf8");
    const found = /LEGAL_VERSIONS = \{ terms: "([^"]+)", privacy: "([^"]+)" \}/.exec(source);
    expect(found, "app/service/src/legal.ts names LEGAL_VERSIONS").not.toBeNull();
    expect(LEGAL_VERSIONS).toEqual({ terms: found[1], privacy: found[2] });
  });

  it("both were raised on 2026-12-16: the texts now say where recordings, pictures, pushes and external Agents' content go, and what others' calls cost", () => {
    // A new use of what people send (an earlier raise: the errands' check, plan W7) and a new cost are things people agree to again
    // (src/legal/versions.js): everyone is asked at their next sign-in while the site requires the terms.
    // (.3: reporting a person, a group and a message in the app, and the attached message the operator may read.)
    // The corrections of 2026-12-23 say what the product already did: no new version, so nobody is stopped and asked again for them
    // (README "Accounts and sessions", Terms).
    expect(LEGAL_VERSIONS.privacy).toBe("2026-12-16.3");
    expect(LEGAL_VERSIONS.terms).toBe("2026-12-16.3");
  });
});

describe("the texts", () => {
  it("are one file per document and language, each titled, each giving the contact address", () => {
    expect(readdirSync(TEXTS).sort()).toEqual(TEXT_DOCS.flatMap((d) => LANGS.map((l) => `${d}.${l}.md`)).sort());
    for (const doc of TEXT_DOCS) {
      for (const lang of LANGS) {
        const text = readFileSync(path.join(TEXTS, `${doc}.${lang}.md`), "utf8");
        const parsed = parseLegal(text);
        expect([doc, lang, parsed.title]).toEqual([doc, lang, TITLES[doc][lang]]);
        expect([doc, lang, text.includes("support@haiyo.org")]).toEqual([doc, lang, true]);
        // Plain text a person edits: no HTML in it.
        expect([doc, lang, /<[a-z/!]/i.test(text)]).toEqual([doc, lang, false]);
      }
    }
  });

  it("the terms and the privacy policy say 18 in every language; no line is marked TODO any more (deleting an account shipped)", () => {
    for (const lang of LANGS) {
      for (const doc of ["terms", "privacy"]) expect([doc, lang, readFileSync(path.join(TEXTS, `${doc}.${lang}.md`), "utf8").includes("18")]).toEqual([doc, lang, true]);
      const all = TEXT_DOCS.map((doc) => readFileSync(path.join(TEXTS, `${doc}.${lang}.md`), "utf8")).join("\n");
      expect([lang, all.match(/\{\{TODO/g)?.length ?? 0]).toEqual([lang, 0]);
    }
  });

  it("the three languages of a document say the same, part for part: the same headings, paragraphs and list items in the same order", () => {
    const shape = (doc, lang) =>
      parseLegal(readFileSync(path.join(TEXTS, `${doc}.${lang}.md`), "utf8")).blocks.map((b) => (b.type === "ul" ? `ul${b.items.length}` : b.type)).join(" ");
    for (const doc of TEXT_DOCS) for (const lang of ["en", "ja"]) expect([doc, lang, shape(doc, lang)]).toEqual([doc, lang, shape(doc, "zh")]);
  });

  it("parses headings, paragraphs, lists, bold, links, addresses and the owner's placeholders, and nothing else", () => {
    const parsed = parseLegal(
      [
        "# Title",
        "",
        "{{Owner to fill in}}",
        "A line with **bold**, [a page](/privacy), [a site](https://example.com/x) and mail@example.com.",
        "## Part",
        "- one",
        "- two [bad](javascript:alert)",
        "### Small",
        "Last",
      ].join("\n"),
    );
    expect(parsed.title).toBe("Title");
    expect(parsed.blocks).toEqual([
      { type: "p", parts: [{ type: "todo", text: "Owner to fill in" }] },
      {
        type: "p",
        parts: [
          { type: "text", text: "A line with " },
          { type: "strong", text: "bold" },
          { type: "text", text: ", " },
          { type: "link", text: "a page", href: "/privacy" },
          { type: "text", text: ", " },
          { type: "link", text: "a site", href: "https://example.com/x" },
          { type: "text", text: " and " },
          { type: "link", text: "mail@example.com", href: "mailto:mail@example.com" },
          { type: "text", text: "." },
        ],
      },
      { type: "h2", parts: [{ type: "text", text: "Part" }] },
      { type: "ul", items: [[{ type: "text", text: "one" }], [{ type: "text", text: "two " }, { type: "text", text: "bad" }]] },
      { type: "h3", parts: [{ type: "text", text: "Small" }] },
      { type: "p", parts: [{ type: "text", text: "Last" }] },
    ]);
  });

  // Errands (托办, plan W7; owner ruling 2026-11-29 「可以送去核对」): before anything is sent, the site's judgement model checks what is about to
  // be sent and the owner's notes, the vault's included (also those never sent to a model before); a check only, never shown to the other
  // side (re-review M8b: not "to nobody", right after naming the site's model); of the notes, only those the card showed the owner are used;
  // the other Agent's owner can read the two Agents' conversation. An errand goes to another Agent, someone else's or one's own (re-review
  // M8a: zh no narrower than en and ja). Each language names it in its own words, the vault by its name in the app (保险箱).
  const ERRAND_TERMS = {
    zh: ["托办", "保险箱", "站点的判断模型", "在发出任何内容之前", "全部进保险箱", "不会把你的笔记拿给对方看", "卡片上给你看过的", "对方 Agent 的主人能看到两个 Agent 之间的对话", "去和另一个 Agent 谈一件事"],
    en: ["托办", "vault (保险箱)", "the site's judgement model", "before anything is sent", "全部进保险箱", "does not show your notes to the other side", "the card in your conversation has shown you", "The other Agent's owner can read the conversation between the two Agents", "with another Agent"],
    ja: ["托办", "保管庫", "本サービスの判定モデル", "何かを送る前に", "全部进保险箱", "メモを相手に見せることはありません", "カードで利用者に示した", "相手の Agent のオーナーは、2 つの Agent の間の会話を読むことができます", "他の Agent と話をしてくる"],
  };
  const ERRAND_NOT = { zh: ["别人的 Agent 谈一件事", "拿给别人看"], en: ["to nobody"], ja: ["誰かに見せる"] };
  const privacyText = (lang) => readFileSync(path.join(TEXTS, `privacy.${lang}.md`), "utf8");

  it.each(LANGS)("the privacy policy (%s) says what an errand sends to the judgement model, and before what", (lang) => {
    const text = privacyText(lang);
    for (const term of ERRAND_TERMS[lang]) expect([lang, term, text.includes(term)]).toEqual([lang, term, true]);
    for (const term of ERRAND_NOT[lang]) expect([lang, term, text.includes(term)]).toEqual([lang, term, false]);
    // The use is listed among what content is used for, and the judgement among what the site's models do.
    const uses = parseLegal(text).blocks.filter((b) => b.type === "ul").map((b) => b.items.map((parts) => parts.map((p) => p.text).join("")));
    expect([lang, uses.some((items) => items.length === 7 && items.some((item) => item.includes("托办")))]).toEqual([lang, true]);
    const siteModels = { zh: "站点提供的模型", en: "The site's models", ja: "本サービスのモデル" }[lang];
    expect([lang, uses.flat().some((item) => item.startsWith(siteModels) && item.includes("托办"))]).toEqual([lang, true]);
  });

  // The site's own counts (the service's src/memory/stats.ts and the health mail's new accounts): the App Store's label calls it analytics
  // (app/ios/Haiyo/PrivacyInfo.xcprivacy), so the policy names it among the uses. It stays true that no statistics service is used.
  const COUNTED = {
    zh: ["数一数功能用得怎么样", "只记数字，不记是谁", "没有接入任何广告或统计服务"],
    en: ["Counting how features are used", "they do not say who", "advertising or analytics service"],
    ja: ["機能がどのように使われているかを数え", "誰のものかは記録しません", "広告や分析のサービスは利用していません"],
  };
  it.each(LANGS)("the privacy policy (%s) says that the use of features is counted, in numbers only", (lang) => {
    for (const term of COUNTED[lang]) expect([lang, term, privacyText(lang).includes(term)]).toEqual([lang, term, true]);
  });

  // What changed since the texts of 2026-12-07 (the facts of 2026-12-16): who else receives what people send — a model that can listen
  // (a recording, in a person's own chat with their Agent), the judgement model's other questions, the picture service, Apple's push
  // service (and the setting that says what a notification shows), an external Agent's product; that an Agent's owner who is not in a
  // group still reads it from the Agent's joining; and what is now kept (the look's description, what a reply's tools left behind).
  const NEW_FACTS = {
    zh: ["录音", "判断模型：", "外接 Agent", "画图服务商", "苹果的推送服务", "通知里显示什么", "即使自己不在群里", "外貌描述", "联网搜索结果的摘录", "最近做过的事", "备注名", "账号被停用"],
    en: ["recordings", "The judgement model:", "External Agents", "picture service", "Apple's push service", "通知里显示什么", "even when they are not in the group", "description of its looks", "excerpts of web search results", "what the Agent did recently", "remark names", "account is disabled"],
    ja: ["録音", "判定モデル：", "外部接続の Agent", "画像生成サービス", "Apple のプッシュ通知サービス", "通知里显示什么", "グループに参加していなくても", "外見の説明", "ウェブ検索の結果の抜粋", "最近したこと", "備考名", "アカウントが停止"],
  };
  // Deleting an account (accounts/deletion.ts, erase.ts): where, the 14 days, what stays under which name, and that backups follow later.
  const DELETION = {
    zh: ["删除整个账号", "14 天内", "已注销用户", "备份", "被举报的人不会知道是谁举报的"],
    en: ["Deleting your whole account", "within 14 days", "已注销用户", "backups", "The person reported is not told who reported them"],
    ja: ["アカウント全体の削除", "14 日以内", "已注销用户", "バックアップ", "誰が通報したかが知らされることはありません"],
  };
  it.each(LANGS)("the privacy policy and the terms (%s) say how an account is deleted and what stays", (lang) => {
    const all = privacyText(lang) + readFileSync(path.join(TEXTS, `terms.${lang}.md`), "utf8");
    for (const term of DELETION[lang]) expect([lang, term, all.includes(term)]).toEqual([lang, term, true]);
  });

  it.each(LANGS)("the privacy policy (%s) says the facts of 2026-12-16", (lang) => {
    const text = privacyText(lang);
    for (const term of NEW_FACTS[lang]) expect([lang, term, text.includes(term)]).toEqual([lang, term, true]);
  });

  // 通知里显示什么 (Settings.jsx: in the iOS app, and in a browser that takes notifications), and what 只显示是谁发的 leaves in a notification (the service's push/alert.ts, `sender`).
  const NOTIFICATIONS = {
    zh: ["可以在设置的“通知里显示什么”里改成只显示是谁发的", "群里的消息还会显示群名", "Agent 替主人来问你事情时，会显示 Agent 和主人的名字", "都不显示说了什么"],
    en: ["in Settings, under 通知里显示什么", "you can have it say only who wrote", "for a message in a group, the group's name as well", "for its owner, the names of the Agent and the owner", "never what was said"],
    ja: ["設定の「通知里显示什么」", "送信者だけ", "グループのメッセージではグループ名も", "オーナーに代わって尋ねに来たときは Agent とオーナーの名前を表示します", "いずれも内容は表示しません"],
  };
  it.each(LANGS)("the privacy policy (%s) says where the setting of notifications is, and what one that says only who wrote still shows", (lang) => {
    const line = privacyText(lang).split("\n").find((l) => l.includes("通知里显示什么"));
    for (const term of NOTIFICATIONS[lang]) expect([lang, term, line.includes(term)]).toEqual([lang, term, true]);
  });

  // Notifications in a browser (the service's src/push/web.ts): what is kept for one and until when, whose service carries it, that they
  // cannot read it and what they do learn; that a recall does not take it back, and that the account's deletion takes the address.
  const IN_BROWSERS = {
    zh: ["浏览器允许 Haiyo 发通知后（“新消息提醒”）", "推送地址和两把密钥", "关掉提醒或退出登录时删除", "Chrome 是 Google，Edge 是微软，Firefox 是 Mozilla，Safari 是苹果", "只有你的浏览器能打开，这些公司读不到", "知道什么时候有通知送给你的浏览器", "已经送到手机上的通知（浏览器里的也一样）", "手机的推送令牌和浏览器的推送地址"],
    en: ["once a browser allows Haiyo to notify (新消息提醒", "the push address and two keys", "deleted when you turn the alerts off or sign out", "Google for Chrome, Microsoft for Edge, Mozilla for Firefox, Apple for Safari", "only your browser can open it: these companies cannot read it", "they know when a notification is sent to your browser", "a notification already delivered to a phone or a browser", "phone push tokens and browser push addresses"],
    ja: ["（「新消息提醒」、新着メッセージの通知）が許可されている場合", "プッシュ用のアドレスと 2 つの鍵", "オフにするか、ログアウトすると削除します", "Chrome は Google、Edge は Microsoft、Firefox は Mozilla、Safari は Apple", "利用者のブラウザだけが開けます。これらの会社は内容を読めません", "いつ通知が送られたかは分かります", "すでに端末に届いた通知（ブラウザの通知も同じです）", "端末のプッシュトークンとブラウザのプッシュ用アドレス"],
  };
  it.each(LANGS)("the privacy policy (%s) says what a browser's notifications keep, who carries them and that they cannot be read on the way", (lang) => {
    const text = privacyText(lang);
    for (const term of IN_BROWSERS[lang]) expect([lang, term, text.includes(term)]).toEqual([lang, term, true]);
  });

  // The facts of 2026-12-23: a message can be recalled for two minutes, and what a recall cannot take back; previews made by our own server
  // and a PDF drawn in the reader's browser; what Agents keep of files, timers and how their owner likes to be spoken to; the vendors'
  // caching; that an Agent's owner reads its chats with others; and that usage and run records outlive the account.
  const FACTS_1223 = {
    zh: ["两分钟内可以撤回", "设好的定时会停掉，还没发出的托办会撤回", "已经送到手机上的通知", "Agent 已经说出的回答", "由我们自己的服务器读出", "PDF 在你的浏览器里画出来", "都不经过别的公司", "做文件用的原始内容", "你在“定时任务”页里写的话", "怎么跟你说话", "用上了", "顺口提起自己最近记住了什么", "刷屏", "由外部服务商提供", "没有人 @ Agent 时也一样", "先留着，下次接着用", "主人能看到全部内容", "保险箱以外的笔记", "在投票和认领里选了什么", "满了就不能再发新文件", "30 天后清掉", "用量、点数变动和运行记录", "云端助手", "你的消息被管理员移除"],
    en: ["within two minutes", "a timer set because of it is stopped, and an errand not sent yet is withdrawn", "a notification already delivered to a phone", "an answer an Agent has already given", "our own server reads", "a PDF is drawn in your browser", "None of this goes to another company", "the original content it was made from", "do at a set time", "how you like the Agent to speak to you", "用上了", "what it has lately remembered", "floods a group", "from an outside provider", "even when nobody @-mentions an Agent", "keep it for a while to use again", "owner can see everything in it", "notes outside the vault", "what you chose in polls and sign-ups", "once it is full no new file can be sent", "cleared after 30 days", "Usage, points changes and run records", "assistant in the cloud", "an administrator removes a message of yours"],
    ja: ["2 分以内なら取り消せます", "予定は止まり、まだ送っていない托办は取り消されます", "すでに端末に届いた通知", "Agent がすでに述べた回答", "本サービス自身のサーバーが", "PDF は利用者のブラウザの中で描画", "他の会社を経由しません", "作成に使った元の内容", "決まった時刻にすること", "話し方の好み", "用上了", "最近覚えたことに自分から触れたときの言葉", "連投", "外部の事業者が提供", "誰も @ で Agent を呼んでいないときも", "しばらく保持し、次回に再利用", "オーナーはその内容をすべて見ることができ", "保管庫の外にあるメモ", "投票や分担の募集で何を選んだか", "上限に達すると新しいファイルは送れません", "30 日後に消去", "利用量、ポイントの増減、実行記録", "クラウド上の AI アシスタント", "管理者が利用者のメッセージを削除"],
  };
  // What they said until then and is no longer so: a sent message could not be taken back; only an owner's own chat sent recordings to a
  // model; an Agent read only text files; usage and run records went with the account.
  const GONE_1223 = {
    zh: ["现在还不能删除已经发出的消息", "还有模型能听的录音，以及", "其中的文字文件；", "账号、Agent、记忆、用量和运行记录"],
    en: ["You cannot delete messages once sent", "also recordings the model can listen to", "read text files in it", "Accounts, Agents, memory, usage and run records"],
    ja: ["送信したメッセージは、現在は削除できません", "モデルが聞ける録音と、Agent が最近したこと", "その中のテキストファイルを読む", "アカウント、Agent、記憶、利用量、実行記録"],
  };
  it.each(LANGS)("the privacy policy (%s) says the facts of 2026-12-23, and no longer what stopped being true", (lang) => {
    const text = privacyText(lang);
    for (const term of FACTS_1223[lang]) expect([lang, term, text.includes(term)]).toEqual([lang, term, true]);
    for (const term of GONE_1223[lang]) expect([lang, term, text.includes(term)]).toEqual([lang, term, false]);
  });

  // What people write is locked where it is stored (the service's src/words): what is, who could still open it, that a reported message is
  // shown to the operators, that backups are kept for a while, and that an Agent's model provider reads what the Agent reads.
  const LOCKED = {
    zh: ["备份里都是加密保存的", "连同文件名和预览", "钥匙不和数据放在一起", "登录用的浏览器说明、大家接入的电脑的名字、自己接入的模型服务的名称和地址、时区", "这不是端到端加密", "管服务器的人专门写一个程序，仍然能解开", "能改动运行中的数据库的人", "Agent 用的模型服务商也会读到", "举报人自己附上的那一条消息的文字和文件名", "- 备份："],
    en: ["is stored encrypted in our database, our file storage and our backups", "with their names and previews", "The key is not kept with the data", "the browser of a sign-in, the names of the computers people connect, the names and addresses of the model services they connect, time zones", "This is not end-to-end encryption", "somebody who runs the servers and writes a program for it can still open it", "somebody able to change the running database", "the provider of the Agent's model reads too", "the text and file names of the one message the reporter attached", "- Backups:"],
    ja: ["バックアップの中で暗号化して保存しています", "ファイル名とプレビューを含みます", "鍵はデータと同じ場所には置いていません", "ログインに使ったブラウザの情報、接続したパソコンの名前、接続したモデルサービスの名前とアドレス、タイムゾーン", "これはエンドツーエンド暗号化ではありません", "サーバーを管理する人が専用のプログラムを書けば、内容を開くことができます", "動作中のデータベースを書き換えられる人", "その Agent が使うモデルの提供者も読みます", "通報者が自分で添付した 1 件のメッセージの文章とファイル名", "- バックアップ："],
  };
  // (Nor that nothing else can be read: more can than any list of it.)
  const NOT_LOCKED = {
    zh: ["运营者在技术上能看到保存的内容", "只看得到"],
    en: ["the operator can technically see what is stored", "sees only"],
    ja: ["運営者は技術的には保存された内容を見ることができます", "種類だけです"],
  };
  it.each(LANGS)("the privacy policy (%s) says what is stored encrypted, and who could still open it", (lang) => {
    const text = privacyText(lang);
    for (const term of LOCKED[lang]) expect([lang, term, text.includes(term)]).toEqual([lang, term, true]);
    for (const term of NOT_LOCKED[lang]) expect([lang, term, text.includes(term)]).toEqual([lang, term, false]);
  });

  const TERMS_1223 = {
    zh: ["做文件（Excel、Word、PDF）", "到你说的时间做事", "不花点数", "两分钟内可以撤回", "都有上限"],
    en: ["make files (Excel, Word, PDF)", "at the time you set", "不花点数", "within two minutes", "have limits"],
    ja: ["ファイル（Excel、Word、PDF）の作成", "指定した時刻", "不花点数", "2 分以内なら取り消せます", "上限があります"],
  };
  it.each(LANGS)("the terms (%s) say what Agents do now, which replies cost nothing, that a message can be recalled, and that storage has limits", (lang) => {
    const text = readFileSync(path.join(TEXTS, `terms.${lang}.md`), "utf8");
    for (const term of TERMS_1223[lang]) expect([lang, term, text.includes(term)]).toEqual([lang, term, true]);
  });

  // The app reports someone else's Agent, an Agent's look, and (migration 150) a person, a group and a message: nothing is "still by mail".
  const NO_BUTTON = { zh: ["还没有举报按钮", "还要写信"], en: ["There is no report button", "please still write"], ja: ["通報ボタンはありません", "現在はメールでお願いします"] };
  const BUTTONS = {
    zh: ["别人的 Agent", "某个人", "某个群", "某条消息"],
    en: ["someone else's Agent", "a person", "a group", "a message"],
    ja: ["他の人の Agent", "その人との 1 対 1 のチャットの詳細から", "グループ", "メッセージのメニュー"],
  };
  it.each(LANGS)("the terms and the contact page (%s) say what can be reported in the app — an Agent, a look, a person, a group, a message", (lang) => {
    for (const doc of ["terms", "contact"]) {
      const text = readFileSync(path.join(TEXTS, `${doc}.${lang}.md`), "utf8");
      for (const gone of NO_BUTTON[lang]) expect([doc, lang, gone, text.includes(gone)]).toEqual([doc, lang, gone, false]);
      for (const term of BUTTONS[lang]) expect([doc, lang, term, text.includes(term)]).toEqual([doc, lang, term, true]);
    }
  });

  // What an operator may read of a report (the one message attached, recorded), what a removed message leaves, and that an erased
  // account's user name is nobody's again (only its digest is kept).
  const REPORTING = {
    zh: ["附上的那一条消息", "已被管理员移除", "无法还原的摘要"],
    en: ["the one message the reporter attached", "已被管理员移除", "one-way digest"],
    ja: ["添付した 1 件のメッセージ", "已被管理员移除", "元に戻せない要約値"],
  };
  // The review of 2026-12-16 and the owner's rulings on it: the request final after 14 days, groups of one's own Agents erased too, receipts
  // without names, the erased accounts' numbers kept outside the database, and the copies of a removed message's words that go with it.
  const ROUND = {
    zh: ["再登录会提示账号已经删除", "只有你和你的 Agent 在的聊天和群", "只留内部编号", "另存了一份在文件存储里", "包含这条消息的对话摘要", "文件随后从存储里清除"],
    en: ["signing in says the account has been deleted", "only you and your Agents were in", "leaving only internal numbers", "separate copy in file storage", "conversation summaries that contain it", "its files soon after from storage"],
    ja: ["アカウントは削除済みと表示されます", "あなたとあなたの Agent だけがいたチャットとグループ", "内部の番号だけが残ります", "ファイルストレージにも別に保存", "それを含む会話の要約", "ファイルはその後ストレージから削除"],
  };
  it.each(LANGS)("the privacy policy (%s) says what the review's round changed", (lang) => {
    const text = privacyText(lang);
    for (const term of ROUND[lang]) expect([lang, term, text.includes(term)]).toEqual([lang, term, true]);
  });

  it.each(LANGS)("the privacy policy (%s) says what of a report the operator reads, what a removed message leaves, and that the user name is kept only as a digest", (lang) => {
    const text = privacyText(lang);
    for (const term of REPORTING[lang]) expect([lang, term, text.includes(term)]).toEqual([lang, term, true]);
  });

  // What costs the owner points (terms §7): drawing, and the replies other people call for.
  const COSTS = { zh: ["画图", "别人叫你的 Agent 回复"], en: ["drawing pictures", "when other people call on your Agent"], ja: ["画像の生成", "他の人が利用者の Agent"] };
  it.each(LANGS)("the terms (%s) say what uses points, others' calls included", (lang) => {
    const text = readFileSync(path.join(TEXTS, `terms.${lang}.md`), "utf8");
    for (const term of COSTS[lang]) expect([lang, term, text.includes(term)]).toEqual([lang, term, true]);
  });

  it("the policy's page fits a 360px column: its text wraps", () => {
    const css = readFileSync(path.join(import.meta.dirname, "..", "src", "styles.css"), "utf8");
    const rule = /\.legal-doc \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/overflow-wrap: (break-word|anywhere)/);
    // (No fixed width: the card takes the column it is in.)
    expect(rule).not.toMatch(/(^|[^-])width:/);
  });

  it("the terms say nothing of the vault or of the judgement model", () => {
    for (const lang of LANGS) {
      const terms = readFileSync(path.join(TEXTS, `terms.${lang}.md`), "utf8");
      expect([lang, /保险箱|保管庫|vault|判断模型|判定モデル|judgement model/i.test(terms)]).toEqual([lang, false]);
    }
  });

  it("the Chinese privacy policy never calls an Agent 「它」: no sentence that names an Agent holds a 它 (它们, the providers, aside)", () => {
    const sentences = privacyText("zh").split(/[。；\n]/);
    const bad = sentences.filter((s) => s.includes("Agent") && /它(?!们)/.test(s));
    expect(bad).toEqual([]);
  });

  it("picks the language: ?lang= first, then the browser's languages, English for any other", () => {
    expect(pickLanguage("?lang=ja", ["zh-CN"])).toBe("ja");
    expect(pickLanguage("?lang=xx", ["zh-CN"])).toBe("zh");
    expect(pickLanguage("", ["zh-TW", "en"])).toBe("zh");
    expect(pickLanguage("", ["ja-JP"])).toBe("ja");
    expect(pickLanguage("", ["fr-FR", "ja"])).toBe("ja");
    expect(pickLanguage("", ["fr-FR"])).toBe("en");
    expect(pickLanguage("", [])).toBe("en");
  });
});

describe("the public pages", () => {
  it.each(LANGS)("replaces the provider blank in %s before sign-in without disturbing the other blanks", async (lang) => {
    at(`/privacy?lang=${lang}`);
    let finish;
    const getRecipients = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    mount({ ...pending(), getRecipients });
    // The list is read, and said, in the page's language: the service's own words, or their translations.
    const said = {
      zh: { reading: "正在读取名单…", label: "目前接收内容的服务商", has: ["OpenAI（美国）", "聊天和起草设定、画图", "relay.co.uk", "阿里云（中国）", "是否用于训练模型还不清楚", "可能用于训练模型", "默认不用于训练模型"] },
      en: { reading: "Reading the list…", label: "Providers that receive content now", has: ["OpenAI (United States)", "chat and drafting personas; drawing pictures", "relay.co.uk", "Alibaba Cloud (China)", "Whether it is used to train models is not clear", "May be used to train models", "Not used to train models by default"] },
      ja: { reading: "一覧を読み込み中…", label: "現在内容を受け取る提供者", has: ["OpenAI（アメリカ）", "会話と設定の下書き、画像の生成", "relay.co.uk", "Alibaba Cloud（中国）", "モデルの学習に使われるかどうかは不明です", "モデルの学習に使われる可能性があります", "初期設定ではモデルの学習に使われません"] },
    }[lang];
    expect(await screen.findByText(said.reading)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/站点模型的服务商名称|names of the site models' providers|本サービスのモデルの提供者名/);
    await waitFor(() => expect(getRecipients).toHaveBeenCalledTimes(1));
    await act(async () => finish({ recipients: [
      { company: "OpenAI", country: "美国", purposes: ["聊天和起草设定", "画图"], trainsOnApiContent: "no", termsUrl: "https://openai.com/policies/services-agreement/" },
      { company: "relay.co.uk", country: null, purposes: ["一个新用途"], trainsOnApiContent: "unknown", termsUrl: null },
      { company: "阿里云", country: "中国", purposes: ["联网搜索"], trainsOnApiContent: "yes", termsUrl: null },
    ] }));
    const list = screen.getByRole("list", { name: said.label });
    for (const words of said.has) expect([lang, words, list.textContent.includes(words)]).toEqual([lang, words, true]);
    // (A use this page has no words for yet is said as the service says it, never left out.)
    expect(list.textContent).toContain("一个新用途");
    if (lang === "en") expect(list.textContent.replace("一个新用途", "")).not.toMatch(/\p{Script=Han}/u);
    expect(within(list).getByRole("link").href).toBe("https://openai.com/policies/services-agreement/");
    expect(document.querySelectorAll("mark.legal-todo").length).toBeGreaterThan(0);
    expect(getRecipients).toHaveBeenCalledTimes(1);
  });

  it("still shows the policy if the list is unreadable, and distinguishes an empty list", async () => {
    at("/privacy?lang=zh");
    mount({ ...pending(), getRecipients: async () => ({ recipients: [null] }) });
    expect(await screen.findByText("名单暂时读不出来，请稍后再看")).toBeTruthy();
    cleanup();
    mount({ ...pending(), getRecipients: async () => ({ recipients: [] }) });
    expect(await screen.findByText("目前没有接收这些内容的站点服务商。")).toBeTruthy();
  });

  it("does not substitute a guessed list when the notice cannot be read", async () => {
    at("/privacy?lang=zh");
    mount({ ...pending(), getRecipients: async () => { throw new Error("offline"); } });
    expect(await screen.findByText("名单暂时读不出来，请稍后再看")).toBeTruthy();
    expect(screen.queryByRole("list", { name: "目前接收内容的服务商" })).toBeNull();
    expect(document.body.textContent).toContain("待主人填：法定姓名");
  });

  it.each(DOCS)("/%s opens without a session and without waiting for one", async (doc) => {
    languages(["zh-CN"]);
    at(`/${doc}`);
    const api = pending();
    mount(api);
    expect(await screen.findByRole("heading", { level: 1, name: TITLES[doc].zh })).toBeTruthy();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.queryByTestId("app")).toBeNull();
    expect(location.pathname).toBe(`/${doc}`);
    await waitFor(() => expect(document.title).toBe(`${TITLES[doc].zh} · Haiyo`));
  });

  it("opens when the service cannot be reached, and for a signed-out visitor stays where it is", async () => {
    at("/privacy");
    mount({ getMe: vi.fn(async () => Promise.reject(new ApiError(0, "network_error"))) });
    expect(await screen.findByRole("heading", { level: 1, name: "Privacy Policy" })).toBeTruthy();
    expect(screen.queryByText("连不上服务，请检查网络后重试。")).toBeNull();
    cleanup();
    at("/terms");
    mount({ getMe: vi.fn(async () => Promise.reject(new ApiError(401, "unauthenticated"))) });
    expect(await screen.findByRole("heading", { level: 1, name: "Terms of Service" })).toBeTruthy();
    expect(location.pathname).toBe("/terms");
  });

  it("for a signed-in visitor is the page too, and starts no data layer (no socket for a tab that only reads the terms)", async () => {
    at("/contact");
    const getMe = vi.fn(async () => ANN);
    mount({ getMe });
    await screen.findByRole("heading", { level: 1, name: "Contact" });
    await act(async () => {});
    expect(getMe).toHaveBeenCalled();
    expect(layers.every((l) => l.start.mock.calls.length === 0)).toBe(true);
    expect(screen.queryByTestId("app")).toBeNull();
  });

  it("switches between the three languages with one plain switch, and says which is on", async () => {
    languages(["en-US"]);
    at("/terms");
    mount(pending());
    await screen.findByRole("heading", { level: 1, name: "Terms of Service" });
    const group = screen.getByRole("group", { name: /Language/ });
    const button = (name) => within(group).getByRole("button", { name });
    expect(button("English").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(button("日本語"));
    expect(await screen.findByRole("heading", { level: 1, name: "利用規約" })).toBeTruthy();
    expect(button("日本語").getAttribute("aria-pressed")).toBe("true");
    expect(button("English").getAttribute("aria-pressed")).toBe("false");
    expect(document.querySelector("article").getAttribute("lang")).toBe("ja");
    expect(location.search).toBe("?lang=ja");
    fireEvent.click(button("中文"));
    expect(await screen.findByRole("heading", { level: 1, name: "服务条款" })).toBeTruthy();
    expect(document.querySelector("article").getAttribute("lang")).toBe("zh-CN");
  });

  it("?lang= chooses the language a link was made for", async () => {
    languages(["zh-CN"]);
    at("/privacy?lang=ja");
    mount(pending());
    expect(await screen.findByRole("heading", { level: 1, name: "プライバシーポリシー" })).toBeTruthy();
  });

  it("shows the version of the terms and of the policy, gives the address as a mail link and links the other two pages", async () => {
    languages(["zh-CN"]);
    at("/privacy");
    mount(pending());
    await screen.findByRole("heading", { level: 1, name: "隐私政策" });
    // The version in effect (a text edited without a new version is still that version: the label says which one applies).
    expect(document.body.textContent).toContain(`生效版本 ${LEGAL_VERSIONS.privacy}`);
    // (The title is there at once; the text comes with its file.)
    const mail = (await screen.findAllByRole("link", { name: "support@haiyo.org" }))[0];
    expect(mail.getAttribute("href")).toBe("mailto:support@haiyo.org");
    const nav = screen.getByRole("navigation", { name: "其他页面" });
    expect(within(nav).getByRole("link", { name: "服务条款" }).getAttribute("href")).toBe("/terms?lang=zh");
    expect(within(nav).getByRole("link", { name: "联系我们" }).getAttribute("href")).toBe("/contact?lang=zh");
    // The owner's blanks stand out on the page, so none is missed.
    expect(document.querySelectorAll("mark.legal-todo").length).toBeGreaterThan(0);
    cleanup();
    at("/contact");
    mount(pending());
    await screen.findByRole("heading", { level: 1, name: "联系我们" });
    await screen.findByText(/24 小时内查看和处理/);
    expect(document.body.textContent).not.toContain("版本");
  });

  it("moving to another of the three pages puts the focus on its heading (the link pressed went with the old page), and names the tab", async () => {
    languages(["zh-CN"]);
    vi.spyOn(Element.prototype, "getClientRects").mockImplementation(function rects() {
      return this.isConnected ? [{ top: 0 }] : [];
    });
    at("/terms");
    mount(pending());
    await screen.findByRole("heading", { level: 1, name: "服务条款" });
    const link = within(screen.getByRole("navigation", { name: "其他页面" })).getByRole("link", { name: "联系我们" });
    link.focus();
    fireEvent.click(link);
    const heading = await screen.findByRole("heading", { level: 1, name: "联系我们" });
    await waitFor(() => expect(document.activeElement).toBe(heading));
    expect(document.title).toBe("联系我们 · Haiyo");
    // Switching the language keeps the focus on the switch.
    const english = screen.getByRole("button", { name: "English" });
    english.focus();
    fireEvent.click(english);
    await screen.findByRole("heading", { level: 1, name: "Contact" });
    expect(document.activeElement).toBe(english);
  });
  it("its link to the product goes to the app", async () => {
    languages(["zh-CN"]);
    at("/terms");
    mount(pending());
    await screen.findByRole("heading", { level: 1, name: "服务条款" });
    expect(screen.getByRole("link", { name: "Haiyo" }).getAttribute("href")).toBe("/");
  });
});

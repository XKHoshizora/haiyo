// The terms (/terms), the privacy policy (/privacy), the contact page (/contact) and, once it is open (app/shared/help-page.mjs),
// 「需要帮助时」 (/helplines): public pages, shown with or without a session (App Review opens them from the store page; the app's screens link them in a new tab). Their own chunk; each text is
// a file of ./texts/ loaded when it is shown. The app has no language setting, so these pages carry their own switch between
// the three languages they are written in (docs.js `pickLanguage` chooses the first).
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { PRODUCT_NAME, titled } from "../brand.js";
import { navigate } from "../auth/router.js";
import { BrandMark, TextLink } from "../ui/primitives.jsx";
import { focusOn, lost } from "../ui/focusRules.js";
import { LEGAL_DOCS, LEGAL_LANGS, LEGAL_LINK_NAMES, LEGAL_PATHS, pickLanguage } from "./docs.js";
import { HelpLines } from "./HelpLines.jsx";
import { parseLegal } from "./legalText.js";
import { LEGAL_VERSIONS } from "./versions.js";
import WORDS from "../../../shared/recipient-words.json";

const TEXTS = import.meta.glob("./texts/*.md", { query: "?raw", import: "default" });

/** What the page itself says around the text, in each language. */
const CHROME = {
  zh: { names: LEGAL_LINK_NAMES, version: "生效版本", others: "其他页面", loading: "正在加载…", failed: "没能读取这一页，请刷新再试。" },
  en: { names: { terms: "Terms of Service", privacy: "Privacy Policy", contact: "Contact", help: "When you need help" }, version: "Version in effect", others: "Other pages", loading: "Loading…", failed: "This page could not be read. Please reload." },
  ja: { names: { terms: "利用規約", privacy: "プライバシーポリシー", contact: "お問い合わせ", help: "助けが必要なとき" }, version: "適用バージョン", others: "ほかのページ", loading: "読み込み中…", failed: "このページを読み込めませんでした。再読み込みしてください。" },
};
const LANG_NAMES = { zh: "中文", en: "English", ja: "日本語" };
const HTML_LANG = { zh: "zh-CN", en: "en", ja: "ja" };

/** A left click on a link of this site moves within the page (no reload); anything else is the browser's. */
function inSite(event, to) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  navigate(to);
}

function Parts({ parts }) {
  return parts.map((part, i) => {
    if (part.type === "strong") return <strong key={i}>{part.text}</strong>;
    if (part.type === "todo") return <mark key={i} className="legal-todo">{part.text}</mark>;
    if (part.type !== "link") return <React.Fragment key={i}>{part.text}</React.Fragment>;
    if (part.href.startsWith("/")) {
      return (
        <a key={i} className="legal-link" href={part.href} onClick={(e) => inSite(e, part.href)}>
          {part.text}
        </a>
      );
    }
    const outside = part.href.startsWith("https:");
    return (
      <a key={i} className="legal-link" href={part.href} {...(outside ? { target: "_blank", rel: "noopener noreferrer" } : {})}>
        {part.text}
      </a>
    );
  });
}

/** The list of who receives people's words, in the page's language: the service answers in Chinese, and app/shared/recipient-words.json has the rest. */
const LIST = {
  zh: {
    reading: "正在读取名单…", failed: "名单暂时读不出来，请稍后再看", none: "目前没有接收这些内容的站点服务商。",
    lead: "按打开本页时的站点设置，下面这些服务商可能收到你的内容。", label: "目前接收内容的服务商", terms: "服务条款", termsOf: (c) => `${c} 的服务条款`,
    training: { yes: "可能用于训练模型", no: "默认不用于训练模型", unknown: "是否用于训练模型还不清楚" },
    row: (company, country, purposes) => [`${company}${country ? `（${country}）` : ""}`, ` · ${purposes.join("、")}。`, "。"],
  },
  en: {
    reading: "Reading the list…", failed: "The list cannot be read right now. Please look again later.", none: "No site provider receives this content at the moment.",
    lead: "With the site's settings as you open this page, these providers may receive your content.", label: "Providers that receive content now", terms: "Terms", termsOf: (c) => `${c}: terms`,
    training: { yes: "May be used to train models", no: "Not used to train models by default", unknown: "Whether it is used to train models is not clear" },
    row: (company, country, purposes) => [`${company}${country ? ` (${country})` : ""}`, ` · ${purposes.join("; ")}. `, ". "],
  },
  ja: {
    reading: "一覧を読み込み中…", failed: "一覧を読み込めませんでした。しばらくしてからもう一度ご覧ください。", none: "現在、これらの内容を受け取る提供者はありません。",
    lead: "このページを開いた時点の本サービスの設定では、次の提供者が利用者の内容を受け取ることがあります。", label: "現在内容を受け取る提供者", terms: "利用規約", termsOf: (c) => `${c} の利用規約`,
    training: { yes: "モデルの学習に使われる可能性があります", no: "初期設定ではモデルの学習に使われません", unknown: "モデルの学習に使われるかどうかは不明です" },
    row: (company, country, purposes) => [`${company}${country ? `（${country}）` : ""}`, ` · ${purposes.join("、")}。`, "。"],
  },
};
/** `text`, a word of the list's, in `lang`; one the page does not know yet (a newer service) as it came. */
const inWords = (kind, text, lang) => (lang === "zh" ? text : WORDS[kind][text]?.[lang] ?? text);

// A partial response must not take down the policy or silently omit a company.
const readable = (row) => typeof row?.company === "string" && row.company.length > 0 &&
  (row.country == null || typeof row.country === "string") &&
  Array.isArray(row.purposes) && row.purposes.length > 0 && row.purposes.every((p) => typeof p === "string") &&
  Object.hasOwn(LIST.zh.training, row.trainsOnApiContent) && (row.termsUrl == null || typeof row.termsUrl === "string");

function Recipients({ api, lang }) {
  const say = LIST[lang];
  const [rows, setRows] = useState(null);
  useEffect(() => {
    let alive = true;
    async function read() {
      try {
        const { recipients } = await api.getRecipients();
        if (alive) setRows(Array.isArray(recipients) && recipients.every(readable) ? recipients : false);
      } catch {
        if (alive) setRows(false);
      }
    }
    void read();
    return () => { alive = false; };
  }, [api]);

  if (rows === null) return <p role="status">{say.reading}</p>;
  if (!rows) return <p role="status">{say.failed}</p>;
  if (!rows.length) return <p>{say.none}</p>;
  return (
    <section>
      <p>{say.lead}</p>
      <ul aria-label={say.label}>
        {rows.map((row) => {
          const company = inWords("companies", row.company, lang);
          const [who, what, stop] = say.row(company, row.country && inWords("countries", row.country, lang), row.purposes.map((p) => inWords("purposes", p, lang)));
          return (
            <li key={row.company}>
              <strong>{who}</strong>
              {`${what}${say.training[row.trainsOnApiContent]}${stop}`}
              {row.termsUrl?.startsWith("https://") && (
                <a className="legal-link" href={row.termsUrl} target="_blank" rel="noopener noreferrer" aria-label={say.termsOf(company)}>{say.terms}</a>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function Block({ block, api, lang }) {
  switch (block.type) {
    case "recipients":
      return <Recipients api={api} lang={lang} />;
    case "helplines":
      return <HelpLines lang={lang} />;
    case "h2":
      return <h2><Parts parts={block.parts} /></h2>;
    case "h3":
      return <h3><Parts parts={block.parts} /></h3>;
    case "ul":
      return (
        <ul>
          {block.items.map((parts, i) => (
            <li key={i}><Parts parts={parts} /></li>
          ))}
        </ul>
      );
    default:
      return <p><Parts parts={block.parts} /></p>;
  }
}

/** `doc`: one of `LEGAL_DOCS`. */
export default function LegalPage({ doc, api }) {
  const [lang, setLang] = useState(() => pickLanguage(globalThis.location?.search, globalThis.navigator?.languages ?? [globalThis.navigator?.language]));
  const key = `${doc}.${lang}`;
  const [loaded, setLoaded] = useState({ key: null, text: null, failed: false });
  useEffect(() => {
    let alive = true;
    const load = TEXTS[`./texts/${key}.md`];
    (load ? load() : Promise.reject(new Error(`no text ${key}`))).then(
      (text) => alive && setLoaded({ key, text, failed: false }),
      () => alive && setLoaded({ key, text: null, failed: true }),
    );
    return () => {
      alive = false;
    };
  }, [key]);

  const chrome = CHROME[lang];
  const parsed = loaded.key === key && loaded.text !== null ? parseLegal(loaded.text) : null;
  const title = parsed?.title || chrome.names[doc];
  // The tab's title, made as every page's is (brand.js `titled`; the signed-in pages' state/pageTitle.js, the account screens').
  useEffect(() => {
    document.title = titled(title);
  }, [title]);
  // Another of the public pages, opened from this one: the link pressed went with the old page, so the focus goes to the new
  // page's heading, which names it (the rule of ui/routeFocus.js, by its helpers in ui/focusRules.js). The first page of a
  // visit, and a focus still on something shown (the language switch), are left alone.
  const heading = useRef(null);
  const shownDoc = useRef(doc);
  useLayoutEffect(() => {
    if (shownDoc.current === doc) return;
    shownDoc.current = doc;
    if (lost()) focusOn(heading.current);
  }, [doc]);

  const choose = (next) => {
    setLang(next);
    // The address says the language, so a link copied from here opens in it.
    globalThis.history.replaceState(globalThis.history.state, "", `${globalThis.location.pathname}?lang=${next}`);
  };

  return (
    <main className="legal-page">
      <header className="legal-top">
        <a className="legal-brand" href="/" onClick={(e) => inSite(e, "/")}>
          <span aria-hidden="true">
            <BrandMark size={28} />
          </span>
          <span>{PRODUCT_NAME}</span>
        </a>
        <div className="legal-lang" role="group" aria-label="语言 · Language · 言語">
          {LEGAL_LANGS.map((l) => (
            <button key={l} type="button" lang={HTML_LANG[l]} aria-pressed={l === lang} onClick={() => choose(l)}>
              {LANG_NAMES[l]}
            </button>
          ))}
        </div>
      </header>
      <article className="legal-doc" lang={HTML_LANG[lang]}>
        <h1 ref={heading}>{title}</h1>
        {LEGAL_VERSIONS[doc] && <p className="legal-version">{`${chrome.version} ${LEGAL_VERSIONS[doc]}`}</p>}
        {parsed ? (
          parsed.blocks.map((block, i) => <Block key={i} block={block} api={api} lang={lang} />)
        ) : loaded.key === key && loaded.failed ? (
          <p role="alert">{chrome.failed}</p>
        ) : (
          <p className="muted" role="status">{chrome.loading}</p>
        )}
      </article>
      <nav className="legal-nav" aria-label={chrome.others} lang={HTML_LANG[lang]}>
        {LEGAL_DOCS.filter((d) => d !== doc).map((d) => {
          const to = `${LEGAL_PATHS[d]}?lang=${lang}`;
          return (
            <TextLink key={d} href={to} onClick={(e) => inSite(e, to)}>
              {chrome.names[d]}
            </TextLink>
          );
        })}
      </nav>
    </main>
  );
}

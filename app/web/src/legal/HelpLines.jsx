// The numbers of the page 「需要帮助时」 (docs/design/2026-12-23-someone-in-distress.md): one region's, from app/shared/help-lines.json. The
// region is the device's own time zone's, never the server's; 「换个地区」 changes it by hand, and this device alone remembers that.
import React, { useId, useState } from "react";
import { Select } from "../ui/Select.jsx";
import HELP from "../../../shared/help-lines.json";

/** Where the choice made by hand is kept: a region's id, or `OTHER`. */
export const HELP_REGION_KEY = "agent-family:help-region";
const OTHER = "other";

const byId = (id) => HELP.regions.find((r) => r.id === id) ?? null;

/** The region of a time zone (`zones`: a name, or everything below one that ends in /); null for one that says no region of ours. */
export const regionOf = (zone) => HELP.regions.find((r) => r.zones.some((z) => (z.endsWith("/") ? zone?.startsWith(z) : z === zone)))?.id ?? null;

/** What the page opens with: the choice kept on this device, else its time zone's region, else none. */
function firstRegion() {
  let kept = null;
  try {
    kept = globalThis.localStorage.getItem(HELP_REGION_KEY);
  } catch {
    // (No storage here: the time zone decides each time.)
  }
  return kept === OTHER || byId(kept) ? kept : regionOf(Intl.DateTimeFormat().resolvedOptions().timeZone);
}

const SAY = {
  zh: { change: "换个地区", choose: "选个地区", pick: "请选择", other: "别的地区", danger: "现在就有危险，马上打", text: "发短信到", source: "官方网页", checked: (d) => `${d} 核对`, none: "还不知道你在哪个地区。可以在上面选，也可以到这里找当地的号码：", elsewhere: "没有你的地区，或者想换一个，可以到这里找：" },
  en: { change: "Change region", choose: "Your region", pick: "Choose one", other: "Somewhere else", danger: "In danger right now? Call", text: "Text", source: "Official page", checked: (d) => `checked ${d}`, none: "We do not know which region you are in. Choose one above, or find a local number here: ", elsewhere: "Not your region, or looking for another line? Find one here: " },
  ja: { change: "地域を変える", choose: "地域を選ぶ", pick: "選んでください", other: "その他の地域", danger: "いま危険があるときは、すぐに電話を：", text: "SMS：", source: "公式ページ", checked: (d) => `${d} 確認`, none: "お住まいの地域がわかりませんでした。上で選ぶか、こちらで現地の番号を探せます：", elsewhere: "お住まいの地域がない、別の窓口を探したいときは、こちらへ：" },
};

const Outside = ({ href, children }) => <a className="legal-link" href={href} target="_blank" rel="noopener noreferrer">{children}</a>;

/** One number to press: a call, or a text message. Only its digits go into the link, as every phone reads them. */
function PhoneNumber({ number, lang }) {
  const shown = number.call ?? number.text;
  return (
    <span className="help-number">
      <a href={`${number.call ? "tel" : "sms"}:${shown.replace(/\D/g, "")}`}>{number.call ? shown : `${SAY[lang].text} ${shown}`}</a>
      {number.for && <span>{number.for[lang]}</span>}
    </span>
  );
}

function Sources({ of, lang }) {
  const say = SAY[lang];
  return (
    <p className="help-source">
      {of.sources.map((url, i) => (
        <React.Fragment key={url}><Outside href={url}>{of.sources.length > 1 ? `${say.source} ${i + 1}` : say.source}</Outside>{" · "}</React.Fragment>
      ))}
      {say.checked(of.checked)}
    </p>
  );
}

export function HelpLines({ lang }) {
  const say = SAY[lang];
  const label = useId();
  const [chosen, setChosen] = useState(firstRegion);
  const region = byId(chosen);
  const asked = chosen === null ? say.choose : say.change;
  const change = (next) => {
    setChosen(next);
    try {
      globalThis.localStorage.setItem(HELP_REGION_KEY, next);
    } catch {
      // (No storage here: it holds for this visit.)
    }
  };
  return (
    <section className="help-lines">
      <div className="help-region">
        <span id={label}>{asked}</span>
        <Select
          labelledBy={label}
          listLabel={asked}
          placeholder={say.pick}
          value={chosen}
          options={[...HELP.regions.map((r) => ({ value: r.id, label: r.name[lang] })), { value: OTHER, label: say.other }]}
          onChange={change}
        />
      </div>
      {region && (
        <>
          {region.lines.map((line) => (
            <div key={line.name} className="help-line">
              <h2 lang={line.lang}>{line.name}</h2>
              {line.numbers.map((n) => <PhoneNumber key={n.call ?? `text ${n.text}`} number={n} lang={lang} />)}
              <p>{line.facts[lang]}</p>
              <Sources of={line} lang={lang} />
            </div>
          ))}
          <div className="help-line">
            <p>{say.danger}</p>
            {region.danger.numbers.map((n) => <PhoneNumber key={n.call} number={n} lang={lang} />)}
            <Sources of={region.danger} lang={lang} />
          </div>
        </>
      )}
      <p>{chosen === null ? say.none : say.elsewhere}<Outside href={HELP.elsewhere.url}>findahelpline.com</Outside></p>
    </section>
  );
}

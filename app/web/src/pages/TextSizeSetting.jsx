import React, { useId, useRef } from "react";
import { useTextSize } from "../ui/textSize.js";

/** 字号: what each step is called (ui/textSize.js TEXT_SIZES, in its order). */
export const TEXT_SIZE_QUESTION = "字号";
export const TEXT_SIZE_OPTIONS = [
  ["small", "小"],
  ["standard", "标准"],
  ["large", "大"],
  ["larger", "特大"],
  ["largest", "超大"],
];

/** Two lines as a chat shows them: theirs, then mine. */
const SAMPLE = [
  ["theirs", "今天下班一起吃饭吗？"],
  ["mine", "好呀，六点半老地方见。"],
];

/**
 * 字号 in the settings list, under 外观 and like it: applied at once and kept by this browser (ui/textSize.js). The whole page changes as it is
 * chosen; the two lines under the steps are a chat's own bubbles, so that the words one reads most are in sight while choosing. All above it
 * in the list grows as well, so the list is moved by that much (Safari would not), and a little more where the bubbles ended up under its edge.
 */
export function TextSizeSetting() {
  const id = useId();
  const { choice, set } = useTextSize();
  const setting = useRef(null);
  const choose = (value) => {
    const list = setting.current.closest(".rows");
    const top = setting.current.getBoundingClientRect().top;
    set(value);
    if (!list) return;
    const now = setting.current.getBoundingClientRect();
    const edges = list.getBoundingClientRect();
    const under = Math.max(0, top + now.height - edges.bottom);
    list.scrollTop += now.top - top + Math.min(under, Math.max(0, top - edges.top));
  };
  return (
    <>
      <li className="rows-label" id={`${id}-q`}>{TEXT_SIZE_QUESTION}</li>
      <li className="rows-setting" ref={setting}>
        <fieldset className="checks level-boxes" role="radiogroup" aria-labelledby={`${id}-q`}>
          {TEXT_SIZE_OPTIONS.map(([value, label]) => (
            <label key={value}>
              <input type="radio" name={`${id}-size`} value={value} checked={choice === value} onChange={() => choose(value)} />
              <span>{label}</span>
            </label>
          ))}
        </fieldset>
        <div className="text-size-sample" role="group" aria-label="示例">
          {SAMPLE.map(([side, words]) => (
            <div key={side} className={`msg ${side}`}>
              <div className="msg-main">
                <div className="bubble">{words}</div>
              </div>
            </div>
          ))}
        </div>
      </li>
    </>
  );
}

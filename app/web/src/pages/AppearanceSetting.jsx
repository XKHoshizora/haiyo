import React, { useId } from "react";
import { useTheme } from "../ui/theme.js";

/** 外观: what each answer is called (ui/theme.js THEME_CHOICES, in its order). */
export const APPEARANCE_QUESTION = "外观";
export const APPEARANCE_OPTIONS = [
  ["system", "跟随系统"],
  ["light", "浅色"],
  ["dark", "深色"],
];

/**
 * 外观 in the settings list: three answers, applied at once and kept by this browser (ui/theme.js; not the account's — nothing is
 * sent, nothing toasted). Drawn as 通知's question is: its label a heading row of the list, its answers each a row of their own.
 */
export function AppearanceSetting() {
  const id = useId();
  const { choice, set } = useTheme();
  return (
    <>
      <li className="rows-label" id={`${id}-q`}>{APPEARANCE_QUESTION}</li>
      <li className="rows-setting">
        <fieldset className="checks appearance" role="radiogroup" aria-labelledby={`${id}-q`}>
          {APPEARANCE_OPTIONS.map(([value, label]) => (
            <label key={value}>
              <input type="radio" name={`${id}-theme`} value={value} checked={choice === value} onChange={() => set(value)} />
              <span>{label}</span>
            </label>
          ))}
        </fieldset>
      </li>
    </>
  );
}

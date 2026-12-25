import { PRODUCT_NAME } from "../../brand.ts";
import type { ToolSpec } from "../../models/gateway.ts";

/**
 * The guide (README "Agents and runs", Tools in a reply): how things are done in the app, for a reply to a person who asks. Asked of
 * its own knowledge, a model makes the way up (a phone number to find a friend by, a page that is not there) or says it cannot know. The
 * text is guide-text.ts's: it is in no prompt, only looked up. Offered with the clock in every reply to a person, never in an errand and
 * never in a turn between Agents. (This file imports nothing that runs, so replay.ts can read the name.)
 */
export const APP_GUIDE = "app_guide";

/** Once is enough: it takes no argument and says the same again. */
export const GUIDE_PER_REPLY = 1;

export const guideSpec: ToolSpec = {
  name: APP_GUIDE,
  description:
    `看 ${PRODUCT_NAME} 的使用说明。有人问在 ${PRODUCT_NAME} 里某件事怎么做、在哪里、有没有某个功能，或者你在这里能做什么、看得到什么时，先看它再回答，不要凭印象说。` +
    "回答时只说问到的那一点，用你自己的话，页面和按钮的名字照原样写。说明里没有的，就说不确定。和这个应用无关的事不用看。不需要参数。",
  parameters: { type: "object", properties: {}, additionalProperties: false },
};

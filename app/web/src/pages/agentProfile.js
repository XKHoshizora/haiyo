// An Agent's profile limits, as the service checks them (agents/routes.ts), in ONE place: the Agent form (创建 / 编辑), the connect card's
// profile (ConnectAgent.jsx) and a persona proposal's card (AgentChatBits.jsx) all ask here — never a copy of the numbers of their own
// (W1). Counted in characters as people count them (code points).

/** 人格文档, at most. */
export const PERSONA_MAX = 20000;
/** 简介, at most. */
export const INTRO_MAX = 40;
/** 擅长领域, at most. */
export const FIELD_MAX = 20;

/** A text's length as people count it. */
export const chars = (text) => [...text].length;

/**
 * What is wrong with each of these profile fields given (already trimmed: `intro`, `field`, `persona`), in the words every form says it;
 * "" for a field that is fine or not given.
 */
export function profileProblems({ intro = "", field = "", persona = "" } = {}) {
  return {
    intro: chars(intro) > INTRO_MAX ? `简介不超过 ${INTRO_MAX} 个字` : "",
    field: chars(field) > FIELD_MAX ? `擅长领域不超过 ${FIELD_MAX} 个字` : "",
    persona: chars(persona) > PERSONA_MAX ? `人格文档不超过 ${PERSONA_MAX} 个字` : "",
  };
}

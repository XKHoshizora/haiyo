/** Whether the person has this page before them: the tab is the one shown and its window the one in use. */
export const pageInFront = () => document.visibilityState === "visible" && document.hasFocus();

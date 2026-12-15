/** A leaf, as send-file-words.ts is: a history reader must not load the drawing tool, which itself reads context.ts. */
export const GENERATE_IMAGE = "generate_image";
/** The longest description sent to the vendor, in characters. A stored description is held to the same bound, never cut. */
export const PROMPT_MAX = 1000;
/** What the drawing tool alone can vouch for, after the vault check and a picture made (runtime/port.ts `ToolOutcome`). */
export interface DrawingInput {
  prompt: string;
  images?: string[];
  as_look?: boolean;
}

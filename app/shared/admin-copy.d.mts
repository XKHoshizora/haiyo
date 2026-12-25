export const REASONS: readonly { value: string; label: string }[];
export const TRIAL_LINES: Readonly<Record<"key_refused" | "unpaid" | "unreachable" | "address_refused" | "nothing_answers" | "model_refused" | "no_key" | "trial_gone" | "key_needed_again", string>>;
export const SPEND_PARTS: readonly { key: "models" | "searches" | "pictures" | "judgements"; label: string; about: boolean }[];
export const NUMBERS: Readonly<Record<"freeDaily" | "othersDaily" | "memoryDaily" | "searchPrice" | "picturePrice", { label: string; hint: string }>>;
export const ACTION_LABELS: Readonly<Record<string, string>>;
export function takeBackLimit(limit: { most: string; held: string }): string;

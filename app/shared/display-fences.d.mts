type Range = { start: number; length: number };
export function displayPreview<T extends Range>(text: string, mentions?: readonly T[]): { text: string; mentions: readonly T[] };

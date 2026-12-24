type Range = readonly [number, number];
export const ADDRESS_PATTERN: RegExp;
export function addressRanges(text: string, taken?: readonly Range[]): Range[];
export function inAddress(text: string, start: number, length: number, ranges: readonly Range[]): boolean;

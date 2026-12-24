export function closedAt(raw: string): number;
export function hrefOf(raw: string): string | null;
export function writtenAddresses(text: string): Array<{ at: number; length: number; href: string }>;
export function mailOf(href: unknown): string | null;
export function writtenLinks(text: string): Array<{ at: number; length: number; href: string }>;

// Types of update-model-catalog.mjs, for the tests that import its pure functions.
import type { CatalogEntry, CatalogProvider } from "../src/providers/catalog-reduction.ts";
export { ABILITIES, API_URL, DNS_NAME, GUARD, LEVELS, MODELS_URL, guardCatalog, guardProviders, levelsOf, reduceCatalog, reduceProviders } from "../src/providers/catalog-reduction.ts";
export type { CatalogEntry, CatalogProvider };
export function diffCatalog(prev: ReadonlyArray<CatalogEntry>, next: ReadonlyArray<CatalogEntry>): { added: string[]; removed: string[]; changed: string[] };
export function catalogSummary(prev: ReadonlyArray<CatalogEntry>, next: ReadonlyArray<CatalogEntry>): string;
export function formatCatalog(entries: ReadonlyArray<CatalogEntry | CatalogProvider>): string;
export function catalogReadme(facts: { fetched: string; count: number; providers?: number }): string;
